import { SlashCommandBuilder, REST, Routes, EmbedBuilder } from "discord.js";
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
      const configPath = join(process.cwd(), 'commands.json');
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

    const channelName =
      channel && "name" in channel ? channel.name : "default";

    // Don't run in general channel
    if (channelName === "general") {
      await interaction.reply({
        content: "Cannot run Claude Code in the general channel.",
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
      // Acknowledge the interaction first
      await interaction.deferReply();

      // Create status embed
      const statusEmbed = new EmbedBuilder()
        .setColor(0xFFD700);

      if (isNewSession) {
        statusEmbed
          .setTitle("🆕 Starting New Session")
          .setDescription(`Running \`/${subcommand}\`...\nInitializing Claude Code...`);
      } else {
        statusEmbed
          .setTitle("🔄 Continuing Session")
          .setDescription(`Running \`/${subcommand}\`...\n**Session ID:** ${sessionId}\nResuming Claude Code...`);
      }

      // Edit the deferred reply with our embed
      const reply = await interaction.editReply({ embeds: [statusEmbed] });
      this.claudeManager.setDiscordMessage(channelId, reply);

      // Create Discord context
      const discordContext = {
        channelId: channelId,
        channelName: channelName,
        userId: interaction.user.id,
        messageId: interaction.id,
      };

      // Reserve the channel and run Claude Code
      this.claudeManager.reserveChannel(channelId, sessionId, reply);
      await this.claudeManager.runClaudeCode(
        channelId,
        channelName,
        formattedPrompt,
        sessionId,
        discordContext
      );
    } catch (error) {
      console.error("Error running Claude Code:", error);
      this.claudeManager.clearSession(channelId);

      const errorMessage = error instanceof Error ? error.message : String(error);
      try {
        await interaction.editReply(`Error: ${errorMessage}`);
      } catch (sendError) {
        console.error("Failed to send error message:", sendError);
      }
    }
  }
}
