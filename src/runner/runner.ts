/**
 * Claude runner: a tiny service that runs `claude` as ITS OWN Unix user, on
 * behalf of the Discord bot. One instance per user (tom, work), each started
 * by systemd (deploy/claude-runner-*.service) with that user's sandbox.
 *
 * The bot (user `claudebot`) connects over a Unix socket that only it can
 * reach, sends one JSON request line, and gets JSON-line frames back:
 *   {"t":"attachments","paths":[...]}   files saved for this run
 *   {"t":"out","d":"..."}               claude stdout chunk
 *   {"t":"err","d":"..."}               claude stderr chunk
 *   {"t":"exit","code":0,"signal":null} claude exited
 *   {"t":"error","message":"..."}       request refused / failed
 * Closing the connection kills the run.
 *
 * Env:
 *   RUNNER_SOCKET  socket path (its directory must be 0750, group = claudebot's access group)
 *   RUNNER_BASE    channel folders live in RUNNER_BASE/<channel>
 *   CLAUDE_BIN     claude binary to run
 *   RUNNER_STRICT  "1" = only accept strict-mode runs (read-only allowlist + Discord approval)
 */
import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { STRICT_ALLOWED_TOOLS, PERMISSION_PROMPT_TOOL } from "../utils/channel-policy.js";

export interface RunRequest {
  channel: string;
  args: string[];
  prompt: string;
  messageId?: string;
  attachments?: { name: string; url: string }[];
}

const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ATTACHMENT_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
const RUN_BACKSTOP_MS = 15 * 60 * 1000;
const ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Returns an error message if the request isn't acceptable, else null. */
export function validateRequest(req: any, strict: boolean): string | null {
  if (!req || typeof req !== "object") return "Bad request";
  if (typeof req.channel !== "string" || !CHANNEL_RE.test(req.channel)) return "Bad channel name";
  if (!Array.isArray(req.args) || !req.args.every((a: unknown) => typeof a === "string")) return "Bad args";
  if (typeof req.prompt !== "string") return "Bad prompt";
  if (req.args.includes("-p") || req.args.includes("--print")) return "Prompt must be sent separately";
  if (req.messageId !== undefined && !/^[0-9]{1,25}$/.test(String(req.messageId))) return "Bad message id";
  if (req.attachments !== undefined && !Array.isArray(req.attachments)) return "Bad attachments";

  if (strict) {
    const a: string[] = req.args;
    const valueOf = (flag: string) => { const i = a.indexOf(flag); return i >= 0 ? a[i + 1] : undefined; };
    const forbidden = a.some(x => /dangerously|bypass|--permission-prompts|--add-dir|--settings|--plugin-dir|--append-system-prompt/i.test(x));
    if (forbidden) return "Refused: flag not allowed in strict runner";
    if (a.filter(x => x === "--allowedTools" || x === "--allowed-tools").length !== 1) return "Refused: need exactly one --allowedTools";
    if (valueOf("--permission-mode") !== "manual") return "Refused: strict runs must use --permission-mode manual";
    if (valueOf("--permission-prompt-tool") !== PERMISSION_PROMPT_TOOL) return "Refused: strict runs must use Discord approval";
    if (valueOf("--allowedTools") !== STRICT_ALLOWED_TOOLS.join(",")) return "Refused: allowedTools must be the strict read-only list";
    if (a.includes("--disallowedTools") || a.includes("--tools")) return "Refused: tool flags not allowed";
  }
  return null;
}

function sanitizeFilename(name: string): string {
  const base = name.replace(/[\/\\\0]/g, "_").replace(/^\.+/, "_").trim();
  return base.length > 0 ? base.slice(0, 200) : "file";
}

/**
 * Pick a name not already used by another attachment on the same message.
 * Discord clients often send several files with the same name (pasted
 * screenshots are all "image.png"), which used to overwrite each other.
 * "image.png" -> "image.png", "image-2.png", "image-3.png".
 */
export function uniqueFilename(name: string, used: Set<string>): string {
  let candidate = name;
  if (used.has(candidate)) {
    const ext = path.extname(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    let n = 2;
    do {
      candidate = `${stem}-${n++}${ext}`;
    } while (used.has(candidate));
  }
  used.add(candidate);
  return candidate;
}

async function downloadAttachments(cwd: string, messageId: string, items: { name: string; url: string }[]): Promise<string[]> {
  const out: string[] = [];
  const dir = path.join(cwd, ".attachments", messageId);
  const used = new Set<string>();
  for (const item of items.slice(0, 10)) {
    try {
      const url = new URL(String(item.url));
      if (url.protocol !== "https:" || !ATTACHMENT_HOSTS.has(url.hostname)) continue;
      const res = await fetch(url, { redirect: "error" });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_ATTACHMENT_BYTES) continue;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const name = uniqueFilename(sanitizeFilename(String(item.name || "file")), used);
      fs.writeFileSync(path.join(dir, name), buf, { mode: 0o600 });
      out.push(path.join(".attachments", messageId, name));
    } catch (error) {
      console.error("runner: attachment failed:", error instanceof Error ? error.message : error);
    }
  }
  return out;
}

function cleanupOldAttachments(base: string): void {
  if (!fs.existsSync(base)) return;
  const now = Date.now();
  for (const channel of fs.readdirSync(base)) {
    const dir = path.join(base, channel, ".attachments");
    if (!fs.existsSync(dir)) continue;
    for (const m of fs.readdirSync(dir)) {
      const p = path.join(dir, m);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory() && now - st.mtimeMs > ATTACHMENT_MAX_AGE_MS) fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function startRunner(opts: { socket: string; base: string; claudeBin: string; strict: boolean }): net.Server {
  const { socket, base, claudeBin, strict } = opts;

  const server = net.createServer((conn) => {
    let buf = "";
    let child: ChildProcess | null = null;
    let started = false;
    let closed = false;
    const send = (frame: object) => { if (!closed) conn.write(JSON.stringify(frame) + "\n"); };
    const fail = (message: string) => { send({ t: "error", message }); conn.end(); };

    const kill = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const c = child;
      setTimeout(() => { if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL"); }, 5000).unref();
    };
    conn.on("close", () => { closed = true; kill(); });
    conn.on("error", () => { closed = true; kill(); });

    conn.on("data", async (chunk) => {
      if (started) return; // one request per connection; ignore anything else
      buf += chunk.toString();
      if (buf.length > MAX_REQUEST_BYTES) return fail("Request too large");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      started = true;

      let req: RunRequest;
      try { req = JSON.parse(buf.slice(0, nl)); } catch { return fail("Bad JSON"); }
      const problem = validateRequest(req, strict);
      if (problem) { console.error(`runner: refused request: ${problem}`); return fail(problem); }

      const cwd = path.join(base, req.channel);
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return fail(`No folder for #${req.channel} on this runner`);

      let prompt = req.prompt;
      if (req.attachments?.length && req.messageId) {
        const paths = await downloadAttachments(cwd, String(req.messageId), req.attachments);
        if (paths.length) {
          send({ t: "attachments", paths });
          prompt = `${prompt}\n\nFiles attached to this Discord message (paths relative to working dir):\n${paths.map(p => `- ${p}`).join("\n")}`.trim();
        }
      }
      if (closed) return;

      console.log(`runner: starting claude for #${req.channel}`);
      child = spawn(claudeBin, [...req.args, "-p", prompt], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, SHELL: "/bin/bash" },
      });
      const backstop = setTimeout(kill, RUN_BACKSTOP_MS);
      child.stdout!.on("data", (d) => send({ t: "out", d: d.toString() }));
      child.stderr!.on("data", (d) => send({ t: "err", d: d.toString() }));
      child.on("error", (e) => { clearTimeout(backstop); fail(`Couldn't start claude: ${e.message}`); });
      child.on("close", (code, signal) => {
        clearTimeout(backstop);
        console.log(`runner: claude for #${req.channel} exited (${code ?? signal})`);
        send({ t: "exit", code, signal });
        conn.end();
      });
    });
  });

  try { fs.unlinkSync(socket); } catch {}
  const oldUmask = process.umask(0o117); // socket created 0660
  server.listen(socket, () => {
    process.umask(oldUmask);
    fs.chmodSync(socket, 0o660);
    console.log(`runner: listening on ${socket} (base ${base}, strict=${strict})`);
  });

  cleanupOldAttachments(base);
  setInterval(() => cleanupOldAttachments(base), 6 * 60 * 60 * 1000).unref();
  return server;
}

if (import.meta.main) {
  const socket = process.env.RUNNER_SOCKET;
  const base = process.env.RUNNER_BASE;
  const claudeBin = process.env.CLAUDE_BIN;
  if (!socket || !base || !claudeBin) {
    console.error("RUNNER_SOCKET, RUNNER_BASE and CLAUDE_BIN are required");
    process.exit(1);
  }
  const server = startRunner({ socket, base, claudeBin, strict: process.env.RUNNER_STRICT === "1" });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
