import { fileURLToPath } from 'url';
import { resolveChannel, isQuietChannel } from './channel-info.js';
import { SlashCommandBuilder, REST, Routes } from "discord.js";
import { RunOutput } from "../claude/output.js";
import type { ClaudeManager } from '../claude/manager.js';
import { readFileSync } from 'fs';
import { join } from 'path';

interface CommandConfig {
  name: string;
  description: string;
  requiresPrompt: boolean;
}

export class CommandHandler {
  private commandConfigs: CommandConfig[] = [];

  constructor(
    private claudeManager: ClaudeManager,
    private allowedUserId: string
  ) {
    this.loadCommandConfigs();
  }

  private loadCommandConfigs(): void {
    try {
      // Next to the code (project root), not the working directory: the
      // service's working directory is its state dir.
      const configPath = fileURLToPath(new URL('../../commands.json', import.meta.url));
      const configData = readFileSync(configPath, 'utf-8');
      this.commandConfigs = JSON.parse(configData);
      console.log(`Loaded ${this.commandConfigs.length} custom commands from commands.json`);
    } catch (error) {
      console.error('Failed to load commands.json:', error);
      this.commandConfigs = [];
    }
  }

  getCommands() {
    const commands = [
      new SlashCommandBuilder()
        .setName("clear")
        .setDescription("Clear the current Claude Code session"),
    ];

    // Build /cc command with subcommands from config
    if (this.commandConfigs.length > 0) {
      const ccCommand = new SlashCommandBuilder()
        .setName("cc")
        .setDescription("Claude Code commands");

      for (const config of this.commandConfigs) {
        ccCommand.addSubcommand(subcommand => {
          subcommand
            .setName(config.name)
            .setDescription(config.description);

          if (config.requiresPrompt) {
            subcommand.addStringOption(option =>
              option
                .setName("prompt")
                .setDescription("Your message or description")
                .setRequired(false)
            );
          }

          return subcommand;
        });
      }

      commands.push(ccCommand as SlashCommandBuilder);
    }

    return commands;
  }

  async registerCommands(token: string, clientId: string): Promise<void> {
    const rest = new REST().setToken(token);

    try {
      await rest.put(Routes.applicationCommands(clientId), {
        body: this.getCommands(),
      });
      console.log("Successfully registered application commands.");
    } catch (error) {
      console.error(error);
    }
  }

  async handleInteraction(interaction: any): Promise<void> {
    if (!interaction.isChatInputCommand()) return;

    if (interaction.user.id !== this.allowedUserId) {
      await interaction.reply({
        content: "You are not authorized to use this bot.",
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === "clear") {
      const channelId = interaction.channelId;
      this.claudeManager.clearSession(channelId);

      await interaction.reply(
        "Session cleared! Next message will start a new Claude Code session."
      );
      return;
    }

    if (interaction.commandName === "cc") {
      await this.handleCcCommand(interaction);
      return;
    }
  }

  private async handleCcCommand(interaction: any): Promise<void> {
    const subcommand = interaction.options.getSubcommand();
    const prompt = interaction.options.getString("prompt") || "";
    const channelId = interaction.channelId;
    const channel = interaction.channel;

    // Format the prompt with the skill prefix
    const formattedPrompt = prompt ? `/${subcommand} ${prompt}` : `/${subcommand}`;

    // Threads route like their parent channel (and keep their own session).
    const where = resolveChannel(channel);
    const channelName = where.name;

    // Don't run in #general or #notes (or their threads)
    if (isQuietChannel(channelName)) {
      await interaction.reply({
        content: `Claude doesn't run in #${channelName}.`,
        ephemeral: true,
      });
      return;
    }

    // Check if channel is already processing
    if (this.claudeManager.hasActiveProcess(channelId)) {
      await interaction.reply({
        content: "This channel is already processing a request. Please wait.",
        ephemeral: true,
      });
      return;
    }

    const sessionId = this.claudeManager.getSessionId(channelId);
    const isNewSession = !sessionId;

    console.log(`Received /cc ${subcommand} in channel: ${channelName} (${channelId})`);
    console.log(`Formatted prompt: ${formattedPrompt}`);
    console.log(`Existing session ID: ${sessionId || "none"}`);

    try {
      // Acknowledge the interaction first (must happen within 3 seconds)
      await interaction.deferReply();
      await interaction.editReply({ content: `▶️ \`/${subcommand}\` ${prompt}`.trim(), embeds: [] });
      const statusMessage = await interaction.fetchReply();

      const output = new RunOutput({
        channel,
        statusMessage,
        threadName: formattedPrompt,
        isNewSession,
        workingDir: this.claudeManager.getWorkingDir(channelName),
        inlineLog: where.isThread,
      });

      const discordContext = {
        channelId: channelId,
        channelName: channelName,
        userId: interaction.user.id,
        messageId: interaction.id,
      };

      this.claudeManager.reserveChannel(channelId, sessionId, output);
      try {
        await this.claudeManager.runClaudeCode(
          channelId,
          channelName,
          formattedPrompt,
          sessionId,
          output,
          discordContext
        );
      } catch (error) {
        console.error("Error running Claude Code:", error);
        this.claudeManager.releaseChannel(channelId);
        await output.fail(error instanceof Error ? error.message : String(error));
      }
    } catch (error) {
      console.error("Error starting /cc command:", error);
      this.claudeManager.releaseChannel(channelId);
      const errorMessage = error instanceof Error ? error.message : String(error);
      try {
        await interaction.editReply(`Error: ${errorMessage}`);
      } catch (sendError) {
        console.error("Failed to send error message:", sendError);
      }
    }
  }
}
