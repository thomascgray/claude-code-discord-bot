# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## About This Fork

This is **Tom's personal fork** of the claude-code-discord-bot, customized for running on atomserver. This is not the upstream version - we're free to add new features, change core functionality, and modify anything to fit Tom's workflow.

### Key Customizations from Upstream

The original bot used an MCP-based permission system (`--permission-prompt-tool`) that would prompt for approval via Discord. **This didn't work reliably** - the MCP permission server had issues and added complexity.

**Our approach:** Since only `ALLOWED_USER_ID` (Tom) can trigger the bot anyway, we bypass the broken MCP permission system and pre-approve common tools directly via `--allowedTools`:

```bash
--allowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task
```

This is simpler and more reliable. Security is enforced at the Discord level (only Tom's account can use the bot).

### Other Customizations

- **Duplicate message detection**: The "Session Complete" embed now detects when its result matches the last Claude text message, avoiding redundant content
- **Systemd service file**: Included `claude-discord-bot.service` for running as a background service on atomserver
- **Removed MCP config generation**: No longer creates session-specific MCP configs in /tmp

## Planned Development

This fork will evolve to fit Tom's needs. Possible future additions:
- New commands and features specific to atomserver management
- Integration with other services on the server
- Workflow improvements based on actual usage patterns

## Runtime and Package Management

This project uses **Bun** as the JavaScript runtime instead of Node.js. Always use Bun commands:

- `bun install` - Install dependencies
- `bun run index.ts` - Run the main application
- `bun --hot ./index.ts` - Run with hot reload for development
- `bun run test` - Run tests (instead of jest/vitest)
- `bun build <file>` - Build files (instead of webpack/esbuild)

## Architecture

This is a TypeScript project with strict type checking enabled. The project structure is minimal:
- `src/index.ts` - Main entry point
- TypeScript configuration uses modern ES features (ESNext) with bundler module resolution

## Bun-Specific APIs

When adding functionality, prefer Bun's built-in APIs:
- `Bun.serve()` for HTTP servers with WebSocket support (instead of Express)
- `bun:sqlite` for SQLite (instead of better-sqlite3)
- `Bun.redis` for Redis (instead of ioredis)  
- `Bun.sql` for Postgres (instead of pg)
- Built-in `WebSocket` (instead of ws library)
- `Bun.$`command`` for shell commands (instead of execa)

## Frontend Development

If adding frontend features, use HTML imports with `Bun.serve()`:
- HTML files can directly import .tsx/.jsx/.js files
- CSS files can be imported directly in components
- Bun handles transpilation and bundling automatically
- Use `development: { hmr: true }` for hot module replacement

## Discord Bot Functionality

This bot runs Claude Code sessions on different projects based on Discord channel names:

- Each Discord channel maps to a folder: `BASE_FOLDER/channel-name`
- Sessions persist per channel with automatic resume using session IDs
- Only responds to messages from the configured `ALLOWED_USER_ID`
- Streams Claude Code output and updates Discord messages in real-time
- Shows the last 3 streamed responses in each message
- Use `/clear` slash command to reset a session

### Commands
- Any message in a channel runs Claude Code with that prompt (default model: Sonnet)
- Start a message with `#opus`, `#sonnet` or `#haiku` to use that model for that one message (parsed by `parseModelPrefix` in `src/utils/shell.ts`)
- `/clear` - Reset the current session (starts fresh next time)
- `/cc <subcommand> [prompt]` - Run Claude Code skills (task, spec, memory-add, etc.)

### Custom Commands (`/cc`)

The `/cc` slash command provides access to Claude Code skills. Subcommands are defined in `commands.json`:

```json
[
  { "name": "task", "description": "Work with Claude on implementing a task", "requiresPrompt": true },
  { "name": "spec", "description": "Work with Claude to define a spec", "requiresPrompt": true },
  { "name": "memory-add", "description": "Add or update project memory files", "requiresPrompt": true }
]
```

**Usage in Discord:**
- `/cc task my new feature description` - Runs `/task my new feature description`
- `/cc spec` - Runs `/spec` (prompts for details)
- `/cc memory-add add info about the new API` - Runs `/memory-add add info about the new API`

**Adding new commands:**
1. Edit `commands.json` to add the new command
2. Restart the bot (`sudo systemctl restart claude-discord-bot`)
3. Wait a minute for Discord to update the slash commands

## Environment Variables

Required environment variables:
- `DISCORD_TOKEN` - Bot token from Discord Developer Portal
- `ALLOWED_USER_ID` - Discord user ID who can use the bot
- `BASE_FOLDER` - Base path where Claude Code operates (e.g., `/home/tom/discord-claude-integration`)

## Deployment on atomserver

The bot runs as a systemd service:

```bash
# Check status
sudo systemctl status claude-discord-bot

# View logs
sudo journalctl -u claude-discord-bot -f

# Restart after code changes
sudo systemctl restart claude-discord-bot
```

The service file is at `/etc/systemd/system/claude-discord-bot.service` (copy from `claude-discord-bot.service` in this repo if reinstalling).

## Environment

- Bun automatically loads .env files (no need for dotenv)
- TypeScript is configured with strict mode and modern features
- No emit compilation (bundler handles this)

## Important Restrictions

- Never run the bot. You are not allowed to use the `bun run src/index.ts` command. 
- You can run tests, but never run the main application.

## Testing Notes

- Use `bun run test:run` to run tests. Never use just `bun test`