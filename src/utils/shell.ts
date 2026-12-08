export function escapeShellString(str: string): string {
  // Replace ' with '\'' and wrap in single quotes
  return `'${str.replace(/'/g, "'\\''")}'`;
}

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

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

export function buildClaudeCommand(
  workingDir: string,
  prompt: string,
  sessionId?: string,
  discordContext?: DiscordContext,
  model: string = DEFAULT_MODEL
): string {
  const escapedPrompt = escapeShellString(prompt);

  const commandParts = [
    `cd ${workingDir}`,
    "&&",
    "claude",
    "--output-format",
    "stream-json",
    "--model",
    model,
    "-p",
    escapedPrompt,
    "--verbose",
    // Pre-approve common tools since only ALLOWED_USER_ID can trigger the bot
    "--allowedTools",
    "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task",
  ];

  if (sessionId) {
    commandParts.splice(3, 0, "--resume", sessionId);
  }

  return commandParts.join(" ");
}

/**
 * Create a session-specific MCP config file with hardcoded Discord context
 */
function createSessionMcpConfig(discordContext?: DiscordContext): string {
  // Generate unique session ID for this config
  const sessionId = `claude-discord-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const configPath = path.join(os.tmpdir(), `mcp-config-${sessionId}.json`);
  
  const baseDir = path.dirname(path.dirname(__dirname)); // Go up to project root
  const bridgeScriptPath = path.join(baseDir, 'mcp-bridge.cjs');
  
  // Create MCP config with hardcoded environment variables
  const mcpConfig = {
    mcpServers: {
      "discord-permissions": {
        command: "node",
        args: [bridgeScriptPath],
        env: {
          DISCORD_CHANNEL_ID: discordContext?.channelId || "unknown",
          DISCORD_CHANNEL_NAME: discordContext?.channelName || "unknown", 
          DISCORD_USER_ID: discordContext?.userId || "unknown",
          DISCORD_MESSAGE_ID: discordContext?.messageId || ""
        }
      }
    }
  };
  
  // Write the config file
  fs.writeFileSync(configPath, JSON.stringify(mcpConfig, null, 2));
  
  console.log(`Created session MCP config: ${configPath}`);
  console.log(`Discord context: ${JSON.stringify(discordContext)}`);
  
  // Clean up old session config files (older than 1 hour)
  cleanupOldSessionConfigs();
  
  return configPath;
}

/**
 * Clean up old session MCP config files from /tmp
 */
function cleanupOldSessionConfigs(): void {
  try {
    const tmpDir = os.tmpdir();
    const files = fs.readdirSync(tmpDir);
    const oneHourAgo = Date.now() - (60 * 60 * 1000); // 1 hour in milliseconds
    
    for (const file of files) {
      if (file.startsWith('mcp-config-claude-discord-') && file.endsWith('.json')) {
        const filePath = path.join(tmpDir, file);
        const stats = fs.statSync(filePath);
        
        if (stats.mtime.getTime() < oneHourAgo) {
          fs.unlinkSync(filePath);
          console.log(`Cleaned up old MCP config: ${filePath}`);
        }
      }
    }
  } catch (error) {
    console.error('Error cleaning up old MCP configs:', error);
  }
}