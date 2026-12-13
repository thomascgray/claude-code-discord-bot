export function escapeShellString(str: string): string {
  // Replace ' with '\'' and wrap in single quotes
  return `'${str.replace(/'/g, "'\\''")}'`;
}

import { isStrictChannel, STRICT_ALLOWED_TOOLS, PERMISSION_PROMPT_TOOL } from './channel-policy.js';

export interface DiscordContext {
  channelId: string;
  channelName: string;
  userId: string;
  messageId?: string;
}

export const DEFAULT_MODEL = "sonnet";
const MODEL_PREFIX = /^\s*#(opus|sonnet|haiku)\b\s*/i;

/**
 * Strip an optional leading model override like "#opus" from a message.
 * Returns the model alias (lowercased) if one was given, and the remaining prompt.
 */
export function parseModelPrefix(text: string): { model?: string; prompt: string } {
  const match = text.match(MODEL_PREFIX);
  if (!match) return { prompt: text };
  return { model: match[1]!.toLowerCase(), prompt: text.slice(match[0].length) };
}

/**
 * Arguments for `claude` (the runner adds `-p <prompt>` and runs it in the
 * channel's folder as its own user; no shell is involved).
 */
export function buildClaudeArgs(
  sessionId?: string,
  discordContext?: DiscordContext,
  model: string = DEFAULT_MODEL
): string[] {
  const args: string[] = [];
  if (sessionId) args.push("--resume", sessionId);
  args.push("--output-format", "stream-json", "--model", model, "--verbose");

  if (isStrictChannel(discordContext?.channelName)) {
    // Read-only tools pre-approved; everything else needs a ✅ in Discord.
    args.push(
      "--permission-mode", "manual",
      "--allowedTools", STRICT_ALLOWED_TOOLS.join(","),
      "--mcp-config", buildApprovalMcpConfig(discordContext!),
      "--permission-prompt-tool", PERMISSION_PROMPT_TOOL,
    );
  } else {
    // Pre-approve common tools since only ALLOWED_USER_ID can trigger the bot
    args.push("--allowedTools", "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task");
  }
  return args;
}

/**
 * Inline MCP config pointing Claude at the bot's approval server. Claude
 * connects over HTTP directly (the old stdio bridge, mcp-bridge.cjs, split
 * JSON messages and failed). The channel context travels as headers and is
 * the only context the server trusts. Inline rather than a file in /tmp,
 * because the work runner's sandbox has a private /tmp.
 */
export function buildApprovalMcpConfig(discordContext: DiscordContext): string {
  const port = process.env.MCP_SERVER_PORT || "3001";
  const headers: Record<string, string> = {
    "X-Discord-Channel-Id": discordContext.channelId || "unknown",
    "X-Discord-Channel-Name": discordContext.channelName || "unknown",
    "X-Discord-User-Id": discordContext.userId || "unknown",
  };
  if (discordContext.messageId) headers["X-Discord-Message-Id"] = discordContext.messageId;
  return JSON.stringify({
    mcpServers: {
      "discord-permissions": { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers },
    },
  });
}
