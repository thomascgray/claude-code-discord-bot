import {
  DISCORD_MAX,
  firstLine,
  formatToolCall,
  splitForDiscord,
  subtext,
  truncate,
} from "../utils/format.js";
import { clearRemark, setRemark } from "../mcp/remarks.js";

/**
 * Renders one Claude Code run to Discord with as little noise as possible:
 *
 *   1. A 👀 reaction on Tom's message while it's working.
 *   2. (Only if there's any) one status message with a thread holding the
 *      "working" log: thinking, tool calls, intermediate remarks.
 *   3. One final message with the actual answer.
 *
 * All Discord calls go through a single promise chain so they happen in order,
 * and log updates are throttled (the thread messages are edited, not re-sent).
 */

const LOG_CHUNK_MAX = 1800; // per thread message, leaves headroom under 2000
const RESULT_RESERVE = 130; // room kept for a tool's ❌ error line
const FLUSH_DELAY_MS = 1500;
const WORKING = "👀";

interface LogEntry {
  text: string;
  chunk: number;
  /** Set on 💬 entries: the remark's text, so it can be hidden if an approval already showed it. */
  remark?: string;
}

export interface RunOutputOptions {
  /** Channel the status message and final answer are posted to. */
  channel: any;
  /** Tom's message (for reactions). Absent for slash commands. */
  userMessage?: any;
  /** An existing message to use as the status message (e.g. a slash-command reply). */
  statusMessage?: any;
  /** Name for the log thread (usually the start of the prompt). */
  threadName: string;
  /** Model alias requested, if any (the init event reports the real one). */
  model?: string;
  isNewSession: boolean;
  /** Used to show paths relative to the channel folder. */
  workingDir?: string;
  /**
   * Show the log inside the status message (latest lines, edited in place)
   * instead of a log thread. Needed when running inside a thread, because
   * Discord can't nest threads.
   */
  inlineLog?: boolean;
}

const INLINE_LOG_MAX = 1700;

export class RunOutput {
  private chain: Promise<void> = Promise.resolve();
  private entries: LogEntry[] = [];
  private headerLines: string[] = [];
  private currentChunk = 0;
  private currentChunkLen = 0;
  private chunkMessages: any[] = [];
  private renderedChunks: string[] = [];
  private toolEntries = new Map<string, number>();
  private pendingText: string | null = null;
  private status: any = null;
  private thread: any = null;
  private threadFailed = false;
  private lastStatusText = "";
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private steps = 0;
  private model: string | undefined;
  private startedAt = Date.now();
  private stderrTail = "";
  private done = false;
  /** Remarks already shown in an approval request; their 💬 log lines are hidden. */
  private shownInApproval = new Set<string>();

  constructor(private opts: RunOutputOptions) {
    this.model = opts.model;
    this.status = opts.statusMessage ?? null;
    this.headerLines.push(opts.isNewSession ? "🆕 New session" : "🔄 Continuing session");
  }

  // ---------------------------------------------------------------------------
  // Events from the Claude process

  start(): void {
    const msg = this.opts.userMessage;
    if (msg?.react) {
      this.enqueue(() => msg.react(WORKING));
    }
    // A pre-existing status message (slash commands) should show progress right away.
    if (this.status) {
      this.enqueue(() => this.updateStatus());
    }
  }

  /** Extra context shown at the top of the log (e.g. attachments). */
  addInfo(line: string): void {
    this.headerLines.push(line);
  }

  handleInit(parsed: any): void {
    if (parsed?.model) this.model = parsed.model;
    this.headerLines[0] = `${this.headerLines[0]} · ${this.model ?? "?"}`;
  }

  handleAssistant(parsed: any): void {
    const content = parsed?.message?.content;
    const blocks: any[] = Array.isArray(content)
      ? content
      : typeof content === "string"
        ? [{ type: "text", text: content }]
        : [];

    for (const block of blocks) {
      if (block.type === "thinking" && block.thinking?.trim()) {
        this.flushPendingText();
        this.addEntry(subtext(`💭 ${truncate(block.thinking, 700)}`));
      } else if (block.type === "text" && block.text?.trim()) {
        // Hold text back: if it turns out to be the last thing Claude says, it's
        // the answer and goes in the final message instead of the log.
        this.flushPendingText();
        this.pendingText = block.text;
        // Lets an approval request for the next tool call explain itself.
        const text = block.text;
        setRemark(this.opts.channel.id, text, () => {
          this.shownInApproval.add(text);
          this.scheduleFlush();
        });
      } else if (block.type === "tool_use") {
        this.flushPendingText();
        this.steps++;
        const idx = this.addEntry(
          subtext(`⏳ ${formatToolCall(block.name, block.input, this.opts.workingDir)}`),
          RESULT_RESERVE
        );
        this.toolEntries.set(block.id, idx);
      }
    }
  }

  handleToolResults(parsed: any): void {
    clearRemark(this.opts.channel.id);
    const content = parsed?.message?.content;
    if (!Array.isArray(content)) return;

    for (const result of content) {
      if (result.type !== "tool_result") continue;
      const idx = this.toolEntries.get(result.tool_use_id);
      if (idx === undefined) continue;
      const entry = this.entries[idx]!;
      if (result.is_error) {
        const text = typeof result.content === "string"
          ? result.content
          : Array.isArray(result.content)
            ? result.content.map((c: any) => c.text ?? "").join("\n")
            : "";
        entry.text = entry.text.replace(/^-# ⏳/, "-# ❌") + `\n-# ↳ *${firstLine(text, 110) || "error"}*`;
      } else {
        entry.text = entry.text.replace(/^-# ⏳/, "-# ✅");
      }
      this.scheduleFlush();
    }
  }

  handleStderr(text: string): void {
    this.stderrTail = (this.stderrTail + text).slice(-500);
  }

  /** The `result` event: the run finished (successfully or not). */
  finish(parsed: any): Promise<void> {
    if (this.done) return this.chain;
    this.done = true;
    clearRemark(this.opts.channel.id);

    const success = parsed?.subtype === "success" && !parsed?.is_error;
    const answer: string = (success ? parsed?.result : "") || this.pendingText || "";

    // The held-back text is normally the answer itself; only log it if it isn't.
    if (this.pendingText && this.pendingText.trim() !== answer.trim()) {
      this.flushPendingText();
    }
    this.pendingText = null;

    const turns = parsed?.num_turns ? ` · ${parsed.num_turns} turns` : "";
    const footer = success ? "" : `❌ Claude stopped early (${parsed?.subtype ?? "unknown error"}${turns})`;

    return this.complete(success ? "✅" : "❌", [answer, footer].filter((s) => s.trim()).join("\n\n"));
  }

  /** The run died without a `result` event (crash, timeout, kill). */
  fail(reason: string): Promise<void> {
    if (this.done) return this.chain;
    this.done = true;
    clearRemark(this.opts.channel.id);

    this.flushPendingText();
    const stderr = this.stderrTail.trim();
    const detail = stderr ? `\n\`\`\`\n${truncate(stderr, 400)}\n\`\`\`` : "";
    return this.complete("❌", `❌ ${reason}${detail}`);
  }

  // ---------------------------------------------------------------------------
  // Internals

  private complete(icon: string, finalText: string): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    this.enqueue(() => this.flush(icon));
    this.enqueue(async () => {
      const parts = splitForDiscord(finalText);
      if (parts.length === 0) parts.push(icon === "✅" ? "✅ Done (no text reply)." : "❌ Failed.");
      for (const part of parts) {
        await this.opts.channel.send({ content: part, allowedMentions: { parse: [] } });
      }
    });
    const msg = this.opts.userMessage;
    if (msg?.reactions) {
      this.enqueue(async () => {
        const botId = msg.client?.user?.id;
        if (botId) await msg.reactions.resolve(WORKING)?.users.remove(botId);
        if (icon === "❌") await msg.react("❌");
      });
    }
    return this.chain;
  }

  private flushPendingText(): void {
    if (this.pendingText) {
      this.addEntry(`💬 ${truncate(this.pendingText, 1500)}`, 0, this.pendingText);
      this.pendingText = null;
    }
  }

  private addEntry(text: string, reserve = 0, remark?: string): number {
    if (this.entries.length === 0) {
      for (const line of this.headerLines) this.pushEntry(subtext(line), 0);
    }
    const idx = this.pushEntry(text, reserve);
    if (remark !== undefined) this.entries[idx]!.remark = remark;
    this.scheduleFlush();
    return idx;
  }

  private pushEntry(text: string, reserve: number): number {
    const size = text.length + reserve + 1;
    if (this.currentChunkLen > 0 && this.currentChunkLen + size > LOG_CHUNK_MAX) {
      this.currentChunk++;
      this.currentChunkLen = 0;
    }
    this.currentChunkLen += size;
    this.entries.push({ text, chunk: this.currentChunk });
    return this.entries.length - 1;
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.done) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.enqueue(() => this.flush());
    }, FLUSH_DELAY_MS);
  }

  /** Entries to display: drops remarks an approval request has already shown. */
  private visibleEntries(): LogEntry[] {
    return this.entries.filter((e) => e.remark === undefined || !this.shownInApproval.has(e.remark));
  }

  private statusText(finalIcon?: string): string {
    const secs = Math.round((Date.now() - this.startedAt) / 1000);
    const steps = `${this.steps} step${this.steps === 1 ? "" : "s"}`;
    const model = this.model ? ` · ${this.model}` : "";
    const where = this.thread ? "" : this.threadFailed ? " · (log thread unavailable)" : "";
    return finalIcon
      ? `🧠 ${finalIcon} ${steps} · ${secs}s${model}${where}`
      : `🧠 Working… ${steps}${model}${where}`;
  }

  /** Status line, plus (inline mode) the tail of the log underneath it. */
  private statusContent(finalIcon?: string): string {
    const head = subtext(this.statusText(finalIcon));
    if (!this.opts.inlineLog || this.entries.length === 0) return head;
    const lines = this.visibleEntries().map((e) => e.text).join("\n").split("\n");
    const kept: string[] = [];
    let len = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.length > 300 ? `${lines[i]!.slice(0, 299)}…` : lines[i]!;
      if (len + line.length + 1 > INLINE_LOG_MAX) break;
      kept.unshift(line);
      len += line.length + 1;
    }
    const cut = kept.length < lines.length ? "-# …earlier steps hidden\n" : "";
    return `${head}\n${cut}${kept.join("\n")}`;
  }

  private async updateStatus(finalIcon?: string): Promise<void> {
    if (!this.status) return;
    const text = this.statusContent(finalIcon);
    if (text === this.lastStatusText) return;
    this.lastStatusText = text;
    await this.status.edit({ content: text, embeds: [], allowedMentions: { parse: [] } });
  }

  /** Bring the status message and log thread in line with `entries`. */
  private async flush(finalIcon?: string): Promise<void> {
    if (this.entries.length === 0) {
      // Nothing worth logging: keep the channel clean, but tidy a slash-command reply.
      if (finalIcon && this.status) await this.updateStatus(finalIcon);
      return;
    }

    if (!this.status) {
      const content = this.statusContent();
      this.status = await this.opts.channel.send({
        content,
        allowedMentions: { parse: [] },
      });
      this.lastStatusText = content;
    }

    if (!this.opts.inlineLog && !this.thread && !this.threadFailed) {
      try {
        this.thread = await this.status.startThread({
          name: truncate(this.opts.threadName.replace(/\s+/g, " ") || "Claude", 90),
          autoArchiveDuration: 60,
        });
      } catch (error) {
        console.error("Could not create log thread:", error);
        this.threadFailed = true;
      }
    }

    if (this.thread) {
      for (let chunk = 0; chunk <= this.currentChunk; chunk++) {
        const text = this.visibleEntries()
          .filter((e) => e.chunk === chunk)
          .map((e) => e.text)
          .join("\n")
          .slice(0, DISCORD_MAX);
        if (!text || text === this.renderedChunks[chunk]) continue;
        const existing = this.chunkMessages[chunk];
        if (existing) {
          await existing.edit({ content: text, allowedMentions: { parse: [] } });
        } else {
          this.chunkMessages[chunk] = await this.thread.send({ content: text, allowedMentions: { parse: [] } });
        }
        this.renderedChunks[chunk] = text;
      }
    }

    await this.updateStatus(finalIcon);
  }

  private enqueue(fn: () => Promise<unknown> | unknown): void {
    this.chain = this.chain
      .then(() => fn())
      .then(() => undefined)
      .catch((error) => console.error("Discord output error:", error));
  }
}
