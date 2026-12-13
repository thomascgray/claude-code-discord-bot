import * as path from "path";
import * as fs from "fs";
import { RunOutput } from "./output.js";
import type { SDKMessage } from "../types/index.js";
import { buildClaudeArgs, type DiscordContext } from "../utils/shell.js";
import { DatabaseManager } from "../db/database.js";
import { isStrictChannel, runnerFor, type RunnerName } from "../utils/channel-policy.js";
import { RunnerProcess } from "./runner-client.js";
import type { RunRequest } from "../runner/runner.js";

/** Starts a claude run on a runner; swappable for tests. */
export type StartRun = (runner: RunnerName, request: RunRequest) => RunnerProcess;

export interface RunnerConfig {
  /** Socket per runner, e.g. { home: "/run/claude-runner-tom/runner.sock", work: ... } */
  sockets: Record<RunnerName, string>;
  /** Folder each runner keeps channel folders in (display only; the runner decides). */
  bases: Record<RunnerName, string>;
}

export function defaultRunnerConfig(homeBase: string): RunnerConfig {
  return {
    sockets: {
      home: process.env.RUNNER_SOCKET_HOME || "/run/claude-runner-tom/runner.sock",
      work: process.env.RUNNER_SOCKET_WORK || "/run/claude-runner-work/runner.sock",
    },
    bases: {
      home: homeBase,
      work: process.env.WORK_BASE_FOLDER || "/home/work/discord-claude-integration",
    },
  };
}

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

  private runners: RunnerConfig;
  private startRun: StartRun;

  constructor(private baseFolder: string, runners?: RunnerConfig, startRun?: StartRun) {
    this.runners = runners ?? defaultRunnerConfig(baseFolder);
    this.startRun = startRun ?? ((runner, request) => new RunnerProcess(this.runners.sockets[runner], request));
    this.db = new DatabaseManager();
    // Clean up old sessions on startup
    this.db.cleanupOldSessions();
  }

  /** Where scheduled jobs record their last run (same sqlite file as sessions). */
  get scheduleStore(): DatabaseManager {
    return this.db;
  }

  getWorkingDir(channelName: string): string {
    return path.join(this.runners.bases[runnerFor(channelName)], channelName);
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
    model?: string,
    attachments?: { name: string; url: string }[]
  ): Promise<void> {
    this.channelNames.set(channelId, channelName);
    const runner = runnerFor(channelName);
    const strict = isStrictChannel(channelName);
    // Always pass the real channel name: it decides the permission policy.
    const context: DiscordContext | undefined = discordContext
      ? { ...discordContext, channelId, channelName }
      : strict ? { channelId, channelName, userId: "" } : undefined;
    const args = buildClaudeArgs(sessionId, context, model);
    // The prompt (work text) isn't logged for strict channels.
    console.log(`Running Claude for #${channelName} on the ${runner} runner` + (strict ? "" : `: ${JSON.stringify(args)}`));

    const claude = this.startRun(runner, {
      channel: channelName,
      args,
      prompt,
      messageId: attachments?.length ? discordContext?.messageId : undefined,
      attachments,
    });
    claude.on("attachments", (paths: string[]) => {
      output.addInfo(`📎 ${paths.map((p) => `\`${p}\``).join(", ")}`);
    });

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

    claude.stdout.on("data", (data: Buffer) => {
      const rawData = data.toString();

      // Strict channels (work data) are never written to the raw log.
      if (!strict) {
        try {
          fs.appendFileSync(path.join(process.cwd(), 'log.txt'),
            `[${new Date().toISOString()}] Channel: ${channelId}\n${rawData}\n---\n`);
        } catch (error) {
          console.error("Error writing to log.txt:", error);
        }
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

    claude.stderr.on("data", (data: Buffer) => {
      const stderrOutput = data.toString();
      console.error("Claude stderr:", stderrOutput);
      output.handleStderr(stderrOutput);
    });

    claude.on("close", (code: number | null, signal: string | null) => {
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

    claude.on("error", (error: Error) => {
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
