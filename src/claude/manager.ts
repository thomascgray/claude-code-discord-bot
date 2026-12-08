import { spawn } from "child_process";
import * as path from "path";
import * as fs from "fs";
import { RunOutput } from "./output.js";
import type { SDKMessage } from "../types/index.js";
import { buildClaudeCommand, type DiscordContext } from "../utils/shell.js";
import { DatabaseManager } from "../db/database.js";

export class ClaudeManager {
  private db: DatabaseManager;
  private channelNames = new Map<string, string>();
  private channelProcesses = new Map<
    string,
    {
      process: any;
      sessionId?: string;
      output: RunOutput;
    }
  >();

  constructor(private baseFolder: string) {
    this.db = new DatabaseManager();
    // Clean up old sessions on startup
    this.db.cleanupOldSessions();
  }

  getWorkingDir(channelName: string): string {
    return path.join(this.baseFolder, channelName);
  }

  hasActiveProcess(channelId: string): boolean {
    return this.channelProcesses.has(channelId);
  }

  killActiveProcess(channelId: string): void {
    const activeProcess = this.channelProcesses.get(channelId);
    if (activeProcess?.process) {
      console.log(`Killing active process for channel ${channelId}`);
      activeProcess.process.kill("SIGTERM");
    }
  }

  clearSession(channelId: string): void {
    const active = this.channelProcesses.get(channelId);
    if (active) {
      active.output.fail("Stopped (session cleared).");
    }
    this.killActiveProcess(channelId);
    this.db.clearSession(channelId);
    this.channelNames.delete(channelId);
    this.channelProcesses.delete(channelId);
  }

  reserveChannel(
    channelId: string,
    sessionId: string | undefined,
    output: RunOutput
  ): void {
    // Kill any existing process (safety measure)
    const existingProcess = this.channelProcesses.get(channelId);
    if (existingProcess?.process) {
      console.log(
        `Killing existing process for channel ${channelId} before starting new one`
      );
      existingProcess.process.kill("SIGTERM");
    }

    // Reserve the channel by adding a placeholder entry (prevents race conditions)
    this.channelProcesses.set(channelId, {
      process: null, // Will be set when process actually starts
      sessionId,
      output,
    });
  }

  /** Drop the channel lock without touching the saved session. */
  releaseChannel(channelId: string): void {
    this.killActiveProcess(channelId);
    this.channelProcesses.delete(channelId);
  }

  getSessionId(channelId: string): string | undefined {
    return this.db.getSession(channelId);
  }

  async runClaudeCode(
    channelId: string,
    channelName: string,
    prompt: string,
    sessionId: string | undefined,
    output: RunOutput,
    discordContext?: DiscordContext,
    model?: string
  ): Promise<void> {
    this.channelNames.set(channelId, channelName);
    const workingDir = path.join(this.baseFolder, channelName);
    console.log(`Running Claude Code in: ${workingDir}`);

    if (!fs.existsSync(workingDir)) {
      throw new Error(`Working directory does not exist: ${workingDir}`);
    }

    const commandString = buildClaudeCommand(workingDir, prompt, sessionId, discordContext, model);
    console.log(`Running command: ${commandString}`);

    const claude = spawn("/bin/bash", ["-c", commandString], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        SHELL: "/bin/bash",
      },
    });

    console.log(`Claude process spawned with PID: ${claude.pid}`);

    const channelProcess = this.channelProcesses.get(channelId);
    if (channelProcess) {
      channelProcess.process = claude;
    }

    // Close stdin to signal we're not sending input
    claude.stdin.end();
    output.start();

    const saveSession = (id: string | undefined) => {
      if (!id) return;
      this.db.setSession(channelId, id, this.channelNames.get(channelId) || channelName);
    };

    // Only clear the channel lock if it still belongs to this process.
    const release = () => {
      if (this.channelProcesses.get(channelId)?.process === claude) {
        this.channelProcesses.delete(channelId);
      }
    };

    let buffer = "";
    let gotResult = false;

    const timeout = setTimeout(() => {
      console.log("Claude process timed out, killing it");
      output.fail("Timed out after 5 minutes. For long jobs, ask me to run them in the background.");
      claude.kill("SIGTERM");
    }, 5 * 60 * 1000);

    claude.stdout.on("data", (data) => {
      const rawData = data.toString();

      try {
        fs.appendFileSync(path.join(process.cwd(), 'log.txt'),
          `[${new Date().toISOString()}] Channel: ${channelId}\n${rawData}\n---\n`);
      } catch (error) {
        console.error("Error writing to log.txt:", error);
      }

      buffer += rawData;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line.trim()) continue;
        let parsed: SDKMessage;
        try {
          parsed = JSON.parse(line);
        } catch (error) {
          console.error("Error parsing JSON:", error, "Line:", line);
          continue;
        }

        try {
          if (parsed.type === "assistant" && parsed.message?.content) {
            output.handleAssistant(parsed);
            saveSession(parsed.session_id);
          } else if (parsed.type === "user" && parsed.message?.content) {
            output.handleToolResults(parsed);
          } else if (parsed.type === "result") {
            gotResult = true;
            clearTimeout(timeout);
            saveSession(parsed.session_id);
            output.finish(parsed).finally(() => {
              claude.kill("SIGTERM");
              release();
            });
          } else if (parsed.type === "system") {
            if (parsed.subtype === "init") {
              output.handleInit(parsed);
            }
            saveSession(parsed.session_id);
          }
        } catch (error) {
          console.error("Error handling Claude message:", error);
        }
      }
    });

    claude.stderr.on("data", (data) => {
      const stderrOutput = data.toString();
      console.error("Claude stderr:", stderrOutput);
      output.handleStderr(stderrOutput);
    });

    claude.on("close", (code, signal) => {
      console.log(`Claude process exited with code ${code} (signal ${signal})`);
      clearTimeout(timeout);
      if (!gotResult) {
        output.fail(
          code !== null && code !== 0
            ? `Claude Code exited with code ${code}.`
            : "Claude Code stopped without replying."
        );
      }
      release();
    });

    claude.on("error", (error) => {
      console.error("Claude process error:", error);
      clearTimeout(timeout);
      output.fail(`Couldn't run Claude Code: ${error.message}`);
      release();
    });
  }

  // Clean up resources
  destroy(): void {
    // Close all active processes
    for (const [channelId] of this.channelProcesses) {
      this.killActiveProcess(channelId);
    }
    
    // Close database connection
    this.db.close();
  }
}
