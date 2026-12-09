import {
  Client,
  GatewayIntentBits,
} from "discord.js";
import type { ClaudeManager } from '../claude/manager.js';
import { CommandHandler } from './commands.js';
import type { MCPPermissionServer } from '../mcp/server.js';
import { parseModelPrefix } from '../utils/shell.js';
import { RunOutput } from '../claude/output.js';
import { resolveChannel, threadTitle } from './channel-info.js';
import { startsThreadPerMessage } from '../utils/channel-policy.js';

export class DiscordBot {
  public client: Client; // Make public so MCP server can access it
  private commandHandler: CommandHandler;
  private mcpServer?: MCPPermissionServer;

  constructor(
    private claudeManager: ClaudeManager,
    private allowedUserId: string
  ) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions, // Add reactions for approval
      ],
    });

    this.commandHandler = new CommandHandler(claudeManager, allowedUserId);
    this.setupEventHandlers();
  }

  /**
   * Set the MCP server for handling approval reactions
   */
  setMCPServer(mcpServer: MCPPermissionServer): void {
    this.mcpServer = mcpServer;
  }

  private setupEventHandlers(): void {
    this.client.once("ready", async () => {
      console.log(`Bot is ready! Logged in as ${this.client.user?.tag}`);
      await this.commandHandler.registerCommands(
        process.env.DISCORD_TOKEN!,
        this.client.user!.id
      );
    });

    this.client.on("interactionCreate", async (interaction) => {
      await this.commandHandler.handleInteraction(interaction);
    });

    this.client.on("messageCreate", async (message) => {
      await this.handleMessage(message);
    });

    // Join new threads so messages in them reach the bot (no-op for threads it made).
    this.client.on("threadCreate", async (thread: any) => {
      try {
        if (thread.joinable && !thread.joined) await thread.join();
      } catch (error) {
        console.error("Could not join thread:", error);
      }
    });

    // Handle reactions for MCP approval
    this.client.on("messageReactionAdd", async (reaction, user) => {
      await this.handleReactionAdd(reaction, user);
    });
  }

  /**
   * Handle reaction add events for MCP approval
   */
  private async handleReactionAdd(reaction: any, user: any): Promise<void> {
    // Ignore bot reactions
    if (user.bot) return;

    // Only process reactions from the authorized user
    if (user.id !== this.allowedUserId) return;

    // Only process ✅ and ❌ reactions
    if (reaction.emoji.name !== '✅' && reaction.emoji.name !== '❌') return;

    console.log(`Discord: Reaction ${reaction.emoji.name} by ${user.id} on message ${reaction.message.id}`);

    // Pass to MCP server if available
    if (this.mcpServer) {
      const approved = reaction.emoji.name === '✅';
      this.mcpServer.getPermissionManager().handleApprovalReaction(
        reaction.message.channelId,
        reaction.message.id,
        user.id,
        approved
      );
    }
  }

  private async handleMessage(message: any): Promise<void> {
    if (message.author.bot) return;

    console.log("MESSAGE CREATED", message.id);

    if (message.author.id !== this.allowedUserId) {
      return;
    }

    const where = resolveChannel(message.channel);
    const channelName = where.name;

    // Don't run in general channel
    if (channelName === "general") {
      return;
    }

    // Optional per-message model override, e.g. "#opus what's using all the RAM?"
    const { model, prompt: userPrompt } = parseModelPrefix(message.content);
    if (model && !userPrompt.trim() && message.attachments.size === 0) {
      await message.channel.send(`Add your question after \`#${model}\`, e.g. \`#${model} what's using all the RAM?\``);
      return;
    }

    // In thread-per-message channels (#work), a top-level message becomes a
    // new thread, and the run (and its session) lives in that thread.
    let runChannel = message.channel;
    let inThread = where.isThread;
    if (!where.isThread && startsThreadPerMessage(channelName)) {
      try {
        const firstAttachment = message.attachments?.first?.()?.name;
        runChannel = await message.startThread({
          name: threadTitle(userPrompt || firstAttachment || ""),
          autoArchiveDuration: 10080, // a week
        });
        inThread = true;
      } catch (error) {
        console.error("Could not start a thread for the message:", error);
        await message.reply({ content: "❌ Couldn't start a thread for this message, so I didn't run it.", allowedMentions: { parse: [] } });
        return;
      }
    }

    const channelId = runChannel.id;

    // Atomic check-and-lock: if channel/thread is already processing, skip
    if (this.claudeManager.hasActiveProcess(channelId)) {
      console.log(
        `Channel ${channelId} is already processing, skipping new message`
      );
      await message.react("⏳").catch(() => {});
      return;
    }

    const sessionId = this.claudeManager.getSessionId(channelId);

    console.log(`Received message in #${channelName}${inThread ? ` (thread ${channelId})` : ` (${channelId})`}`);
    console.log(`Existing session ID: ${sessionId || "none"}`);

    const workingDir = this.claudeManager.getWorkingDir(channelName);
    const output = new RunOutput({
      channel: runChannel,
      userMessage: message,
      threadName: userPrompt || "Claude",
      model,
      isNewSession: !sessionId,
      workingDir,
      inlineLog: inThread,
    });

    // Reserve the channel straight away so a second message can't start a parallel run.
    this.claudeManager.reserveChannel(channelId, sessionId, output);

    try {
      const discordContext = {
        channelId: channelId,
        channelName: channelName,
        userId: message.author.id,
        messageId: message.id,
      };

      // The runner downloads attachments into the channel folder (as its own
      // user) and tells Claude where they are.
      const attachments = message.attachments
        ? Array.from(message.attachments.values()).map((a: any) => ({ name: String(a.name || "file"), url: String(a.url) }))
        : [];

      await this.claudeManager.runClaudeCode(
        channelId, channelName, userPrompt, sessionId, output, discordContext, model, attachments
      );
    } catch (error) {
      console.error("Error running Claude Code:", error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.claudeManager.releaseChannel(channelId);
      await output.fail(errorMessage);
    }
  }

  async login(token: string): Promise<void> {
    await this.client.login(token);
  }
}