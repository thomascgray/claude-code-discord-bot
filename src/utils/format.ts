/**
 * Pure formatting helpers for Discord output (no discord.js dependencies, easy to test).
 */

export const DISCORD_MAX = 2000;

export function truncate(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}

/** First non-empty line of some text, truncated. */
export function firstLine(text: string, max = 120): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return truncate(line, max);
}

/** Inline code that survives backticks in the content. */
export function inlineCode(text: string): string {
  const oneLine = text.replace(/\s*\n\s*/g, " ⏎ ");
  return oneLine.includes("`") ? `\`\` ${oneLine} \`\`` : `\`${oneLine}\``;
}

/** Make absolute paths inside the working dir relative ("./foo"). */
export function shortenPath(value: string, workingDir?: string): string {
  if (!workingDir) return value;
  const base = workingDir.replace(/\/+$/, "");
  if (value === base) return ".";
  return value.split(base + "/").join("./");
}

/**
 * One-line, human-friendly summary of a tool call (without status icon).
 */
export function formatToolCall(
  name: string,
  input: Record<string, any> | undefined,
  workingDir?: string
): string {
  const i = input ?? {};
  const p = (v: unknown) => shortenPath(String(v ?? ""), workingDir);

  switch (name) {
    case "Bash":
      return `Bash ${inlineCode(truncate(p(i.command), 300))}`;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `${name} ${inlineCode(p(i.file_path ?? i.notebook_path))}`;
    case "Glob":
      return `Glob ${inlineCode(String(i.pattern))}${i.path ? ` in ${inlineCode(p(i.path))}` : ""}`;
    case "Grep":
      return `Grep ${inlineCode(truncate(String(i.pattern), 100))}${i.path ? ` in ${inlineCode(p(i.path))}` : ""}`;
    case "WebFetch":
      return `WebFetch <${String(i.url)}>`;
    case "WebSearch":
      return `WebSearch ${inlineCode(truncate(String(i.query), 150))}`;
    case "Task":
      return `Task: ${truncate(String(i.description ?? i.prompt ?? ""), 150)}`;
    case "TodoWrite":
      return `TodoWrite (${Array.isArray(i.todos) ? i.todos.length : 0} items)`;
    default: {
      const args = Object.entries(i)
        .map(([k, v]) => `${k}=${typeof v === "string" ? p(v) : JSON.stringify(v)}`)
        .join(", ");
      return args ? `${name} ${inlineCode(truncate(args, 200))}` : name;
    }
  }
}

/** Discord subtext ("-# ", small grey text) on every line, for low-importance noise. */
export function subtext(text: string): string {
  return text
    .split("\n")
    .map((l) => (l.trim() ? `-# ${l.replace(/^\s+/, "")}` : l))
    .join("\n");
}

/** Quote a block of text with Discord's "> " prefix, truncated. */
export function quote(text: string, max: number): string {
  return truncate(text, max)
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

/**
 * Split long text into Discord-sized messages, preferring line breaks and
 * keeping ``` code fences balanced across the split.
 */
export function splitForDiscord(text: string, max = 1900): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= max) return [trimmed];

  const chunks: string[] = [];
  let current = "";
  let openFence: string | null = null; // the fence line that opened the current code block

  const pushCurrent = () => {
    let out = current.replace(/\n+$/, "");
    if (openFence) out += "\n```";
    if (out.trim()) chunks.push(out);
    current = openFence ? openFence + "\n" : "";
  };

  // Hard-wrap any single line that is longer than the limit on its own.
  const lines = trimmed.split("\n").flatMap((line) => {
    const room = max - 20;
    if (line.length <= room) return [line];
    const parts: string[] = [];
    for (let i = 0; i < line.length; i += room) parts.push(line.slice(i, i + room));
    return parts;
  });

  for (const line of lines) {
    const reserve = openFence ? 4 : 0; // room for a closing ```
    if (current.length + line.length + 1 + reserve > max && current.trim()) {
      pushCurrent();
    }
    current += line + "\n";
    if (/^\s*```/.test(line)) {
      openFence = openFence ? null : line.trim();
    }
  }
  const last = current.replace(/\n+$/, "");
  if (last.trim()) chunks.push(last);
  return chunks;
}
