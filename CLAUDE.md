# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## About This Fork

This is **Tom's personal fork** of the claude-code-discord-bot, customized for running on atomserver. This is not the upstream version - we're free to add new features, change core functionality, and modify anything to fit Tom's workflow.

### Key Customizations from Upstream

**Normal channels** pre-approve common tools via `--allowedTools` (only `ALLOWED_USER_ID` can trigger the bot):

```bash
--allowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task
```

**Strict channels** (`#work`, plus any listed in the `STRICT_CHANNELS` env var; `work` can't be removed) read text written by other people (Jira, PR comments) while holding work credentials, so they guard against prompt injection:
- Only read-only tools are pre-approved (`STRICT_ALLOWED_TOOLS` in `src/utils/channel-policy.ts`: Read/Glob/Grep, `git status/log/diff/show`, `gh pr view/list/diff/checks`). Never add anything that writes, deletes or makes network requests (WebFetch can exfiltrate).
- Everything else goes through `--permission-prompt-tool mcp__discord-permissions__approve_tool`. The bot's MCP server (`src/mcp/`, loopback-only on `MCP_SERVER_PORT`, default 3001) posts the full tool input in Discord and waits up to 3 minutes for Tom's ✅. Any failure, timeout or ❌ = deny. Long inputs are attached as a file, never truncated.
- Claude Code connects to the MCP server over HTTP directly (inline `--mcp-config` JSON, `type: "http"`). The old stdio bridge (`mcp-bridge.cjs`) split JSON messages, which is why the MCP approval system used to be unreliable; it's been removed.
- Raw output isn't written to `log.txt`, and tool inputs aren't logged to the journal.

### Threads

- **A thread routes like its parent channel**: name, runner, folder and permission policy all come from the parent (`src/bot/channel-info.ts`). A thread's own name never matters, so a thread in #work is always strict.
- **Each thread has its own Claude session**, because sessions are keyed by Discord channel ID and threads have their own IDs. `/clear` in a thread resets only that thread.
- **Thread-per-message channels** (`THREAD_CHANNELS`, default `work`): every top-level message starts a thread named after its first line, and the run happens inside it. If the thread can't be created, nothing runs.
- **Inside a thread the tool log is inline** (`RunOutput` `inlineLog`): the status message shows the latest log lines, edited in place, because Discord can't nest threads.
- The #work task/worktree conventions live in the work channel's CLAUDE.md (source: `deploy/work-CLAUDE.md`, installed to `/home/work/discord-claude-integration/work/CLAUDE.md`).

### Isolation: who runs what

| Piece | Unix user | Code | Notes |
|---|---|---|---|
| Discord bot (`claude-discord-bot.service`) | `claudebot` | `/opt/claude-discord-bot` (root-owned) | Can't read either home folder. Config in `/etc/claude-discord-bot/env` (root-only), state in `/var/lib/claude-discord-bot` |
| Home runner (`claude-runner-tom.service`) | `tom` | same | Runs Claude for every channel except #work, in `/home/tom/discord-claude-integration/<channel>` |
| Work runner (`claude-runner-work.service`) | `work` | same | Runs Claude for #work in `/home/work/discord-claude-integration/work`. systemd sandbox: can't see `/home/tom`, `/mnt`, `/DATA`; read-only except `/home/work`. Refuses non-strict requests itself (`RUNNER_STRICT=1`) |

- The bot never spawns Claude itself. It sends a JSON request over the runner's Unix socket (`src/claude/runner-client.ts` → `src/runner/runner.ts`), and the runner runs `claude` as its own user and streams output back. Closing the connection kills the run. The runner also downloads Discord attachments into the channel folder.
- Sockets live in `/run/claude-runner-{tom,work}/` (mode 0750). Only `claudebot` is in both groups; **`tom` can't reach the work runner**, so a compromise of `tom` (or Plex/*arr, which also run as uid 1000) can't drive work Claude.
- Code only reaches `/opt` through `sudo claude-bot-deploy` (`deploy/claude-bot-deploy`), which shows what changed and asks first. Editing files here changes nothing until deployed.
- Setup from scratch: `sudo bash deploy/setup-isolation.sh` (idempotent, ends with PASS/FAIL checks, including inside the work sandbox).
- Root still beats all of this (container escape, captured sudo password).

### Scheduled jobs

- `schedules.json` (repo root) lists jobs: name, channel, `HH:MM` time, weekdays, IANA timezone, prompt, thread title (`{date}` → "Thursday 10 December 2026"), optional model, `enabled`. Validated by `parseSchedules` in `src/scheduler/scheduler.ts`; a bad file is logged and ignored.
- At the time, the bot posts a starter message in the channel that pings Tom, opens a thread on it and runs the prompt there through the normal path (`DiscordBot.runScheduledJob` → `startRun`), so the usual runner and permission policy apply. Replying in the thread continues the session.
- It's deployed into root-owned `/opt`, **never read from a home folder**: a #work job runs with work credentials, so `tom` must not be able to edit the schedule.
- Last run date per job is in the `scheduled_runs` table (sessions.db), so restarts don't re-run a job. A run missed while the bot was down still fires if it's less than 2h late. A job that fails to start isn't retried that day.
- Unattended strict runs can't answer approval prompts, so their prompts/skills must stick to the read-only tools in `STRICT_ALLOWED_TOOLS`.
- **#work skills** live in `deploy/work-skills/<name>/SKILL.md`. `claude-bot-deploy` installs each one root-owned into `/home/work/discord-claude-integration/work/.claude/skills/`. `standup` drafts Tom's daily standup from Jira/GitHub. It runs weekdays at 09:00 UK time and on demand ("standup", "jira daily", "tomorrow's daily update"…).

### Other Customizations

- **Duplicate message detection**: The "Session Complete" embed now detects when its result matches the last Claude text message, avoiding redundant content
- **Systemd service file**: Included `claude-discord-bot.service` for running as a background service on atomserver
- **MCP config generation**: Only for strict channels (see above)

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
- Never responds in `#general` or `#notes` (or their threads): `QUIET_CHANNELS` in `src/bot/channel-info.ts`. #notes is just Tom's notepad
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

Three systemd services (unit files in `deploy/`): `claude-discord-bot`, `claude-runner-tom`, `claude-runner-work`.

```bash
# Deploy code changes from this checkout (shows the diff, asks, restarts all three)
sudo claude-bot-deploy

# Status / logs
systemctl status claude-discord-bot claude-runner-tom claude-runner-work
sudo journalctl -u claude-discord-bot -u claude-runner-tom -u claude-runner-work -f
```

The bot's `.env` here no longer holds the Discord token; the live config is `/etc/claude-discord-bot/env`.

## Environment

- Bun automatically loads .env files (no need for dotenv)
- TypeScript is configured with strict mode and modern features
- No emit compilation (bundler handles this)

## Important Restrictions

- Never run the bot. You are not allowed to use the `bun run src/index.ts` command. 
- You can run tests, but never run the main application.

## Testing Notes

- Use `bun run test:run` to run tests. Never use just `bun test`