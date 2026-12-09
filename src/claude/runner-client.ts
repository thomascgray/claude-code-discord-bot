import * as net from "node:net";
import { EventEmitter } from "node:events";
import type { RunRequest } from "../runner/runner.js";

/**
 * Talks to a claude runner (src/runner/runner.ts) over its Unix socket and
 * looks enough like a ChildProcess for ClaudeManager: stdout/stderr emit
 * "data", and the object emits "close" (code, signal), "error" and
 * "attachments" (paths). kill() closes the connection, which makes the
 * runner kill claude.
 */
export class RunnerProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = { end() {} };
  readonly pid = undefined;
  private conn: net.Socket;
  private finished = false;

  constructor(socketPath: string, request: RunRequest) {
    super();
    let buf = "";
    this.conn = net.createConnection(socketPath, () => {
      this.conn.write(JSON.stringify(request) + "\n");
    });
    this.conn.on("data", (chunk) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.handleFrame(line);
      }
    });
    this.conn.on("error", (e) => this.finish(() => this.emit("error", new Error(`Runner unavailable (${socketPath}): ${e.message}`))));
    this.conn.on("close", () => this.finish(() => this.emit("close", null, "SIGTERM")));
  }

  private handleFrame(line: string): void {
    let f: any;
    try { f = JSON.parse(line); } catch { return; }
    if (f.t === "out") this.stdout.emit("data", Buffer.from(f.d));
    else if (f.t === "err") this.stderr.emit("data", Buffer.from(f.d));
    else if (f.t === "attachments") this.emit("attachments", f.paths as string[]);
    else if (f.t === "exit") this.finish(() => this.emit("close", f.code ?? null, f.signal ?? null));
    else if (f.t === "error") this.finish(() => this.emit("error", new Error(String(f.message))));
  }

  private finish(fn: () => void): void {
    if (this.finished) return;
    this.finished = true;
    fn();
  }

  kill(_signal?: string): boolean {
    this.conn.destroy();
    return true;
  }
}
