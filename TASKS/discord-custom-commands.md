# Discord Custom Commands

**Status**: In Progress

## Overview

Add the ability to use custom commands (like `/task`, `/commit`, `/spec`, etc.) when talking to Claude via Discord. These are Claude Code "skills" that get expanded into full prompts when invoked.

The user wants a way to trigger these from Discord, with two potential approaches:
1. Programmatically register each custom command as a Discord slash command
2. Use a single `/cmd` slash command that takes the command name as an argument

## Task Context

- Existing slash command implementation: `src/bot/commands.ts`
  - Uses `SlashCommandBuilder` from discord.js
  - Commands registered via `Routes.applicationCommands(clientId)`
  - Currently only has `/clear` command
- Bot client setup: `src/bot/client.ts`
  - Handles interactions via `interactionCreate` event
  - Messages processed in `handleMessage()` which sends content to ClaudeManager
- Claude Code skills are invoked by prefixing prompts with `/skillname` (e.g., `/task`, `/commit`)
- The bot already sends message content directly to Claude Code - so we just need to prepend the skill invocation

### Approach Analysis

**Option A: Single `/cmd` command with argument**
- Pros: Simple, one slash command to register, flexible
- Cons: Requires typing `/cmd task ...` instead of just `/task ...`
- Implementation: Add one new slash command with a string option for the command name

**Option B: Programmatic slash commands from a list**
- Pros: Native Discord autocomplete, cleaner UX (`/task` directly)
- Cons: Need to re-register commands when list changes, more complex
- Implementation: Define command list, generate SlashCommandBuilders dynamically

## Blockers/Issues

None currently

## TODO

[X] Create `commands.json` config file with initial commands (task, spec, memory-add)
[X] Update `src/bot/commands.ts` to read config and build `/cc` with subcommands
[X] Update `handleInteraction` to process `/cc` subcommands
[X] Pass the formatted prompt (with skill prefix) to Claude Code
[X] Test the implementation
[X] Update CLAUDE.md with documentation about new commands
[ ] Restart the bot to test live

## Next Steps (when resuming)

1. Restart the bot to register new commands with Discord:
   ```bash
   sudo systemctl restart claude-discord-bot
   ```
2. Wait a minute for Discord to update slash commands
3. Test in Discord by typing `/cc` - should show task, spec, memory-add subcommands
4. Try `/cc task test description` and verify it runs the /task skill

## Work Log

[2026-01-28] Created task document, analyzed existing slash command implementation
[2026-01-28] Decided on approach: `/cc` command with subcommands, configured via `commands.json`
[2026-01-28] Implemented custom commands feature
- Created `commands.json` with task, spec, memory-add commands
- Updated `src/bot/commands.ts` to dynamically build /cc subcommands from config
- Added `handleCcCommand()` to process subcommands and trigger Claude Code with skill prefix
- Updated `test/bot/commands.test.ts` to expect 2 commands (clear + cc)
- Updated `CLAUDE.md` with documentation for /cc command and how to add new commands

### How it works
1. On startup, bot reads `commands.json`
2. Builds `/cc` slash command with subcommands from the config
3. When user runs `/cc task some description`, it sends `/task some description` to Claude Code
4. To add new commands: edit `commands.json`, restart bot, wait for Discord to sync
