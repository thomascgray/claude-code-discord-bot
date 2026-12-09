import { DiscordBot } from './bot/client.js';
import { ClaudeManager } from './claude/manager.js';
import { validateConfig } from './utils/config.js';
import { MCPPermissionServer } from './mcp/server.js';
import { Scheduler, loadSchedules } from './scheduler/scheduler.js';
import * as path from 'path';

// Deployed alongside the code in root-owned /opt, never read from a home folder.
const SCHEDULES_FILE = path.join(import.meta.dir, '..', 'schedules.json');

async function main() {
  const config = validateConfig();

  // (Attachment cleanup now happens in each runner.)

  // Start MCP Permission Server
  const mcpPort = parseInt(process.env.MCP_SERVER_PORT || '3001');
  const mcpServer = new MCPPermissionServer(mcpPort);
  
  console.log('Starting MCP Permission Server...');
  await mcpServer.start();
  
  // Start Discord Bot and Claude Manager
  const claudeManager = new ClaudeManager(config.baseFolder);
  const bot = new DiscordBot(claudeManager, config.allowedUserId);
  
  // Connect MCP server to Discord bot for interactive approvals
  mcpServer.setDiscordBot(bot);
  
  // Scheduled jobs. A bad file is logged and skipped rather than taking the bot down.
  let jobs: ReturnType<typeof loadSchedules> = [];
  try {
    jobs = loadSchedules(SCHEDULES_FILE);
  } catch (error) {
    console.error(`Scheduler: ignoring ${SCHEDULES_FILE}:`, error);
  }
  const scheduler = new Scheduler(jobs, claudeManager.scheduleStore, (job, prompt, title) =>
    bot.runScheduledJob(job, prompt, title)
  );

  // Handle graceful shutdown
  const shutdown = async () => {
    console.log('Shutting down gracefully...');
    scheduler.stop();
    
    // Stop MCP server first
    try {
      await mcpServer.stop();
    } catch (error) {
      console.error('Error stopping MCP server:', error);
    }
    
    // Stop Claude manager
    try {
      claudeManager.destroy();
    } catch (error) {
      console.error('Error stopping Claude manager:', error);
    }
    
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  
  console.log('Starting Discord Bot...');
  await bot.login(config.discordToken);
  
  // Expose MCP server to Discord bot for reaction handling
  bot.setMCPServer(mcpServer);

  // Only start once Discord is ready, so channels can be found.
  if (bot.client.isReady()) scheduler.start();
  else bot.client.once('ready', () => scheduler.start());
  
  console.log('All services started successfully!');
  console.log('MCP Server and Discord Bot are now connected for interactive approvals!');
}

main().catch(console.error);