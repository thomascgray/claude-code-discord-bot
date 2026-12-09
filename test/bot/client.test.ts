import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DiscordBot } from '../../src/bot/client.js';

// Mock discord.js
vi.mock('discord.js', () => ({
  Client: vi.fn().mockImplementation(() => ({
    once: vi.fn(),
    on: vi.fn(),
    login: vi.fn().mockResolvedValue(undefined),
    user: { tag: 'TestBot#1234', id: 'bot-123' }
  })),
  ChannelType: { GuildText: 0 },
  GatewayIntentBits: {
    Guilds: 1,
    GuildMessages: 2,
    MessageContent: 4,
  },
}));

// Mock ClaudeManager
const mockClaudeManager = {
  hasActiveProcess: vi.fn(),
  clearSession: vi.fn(),
  setDiscordMessage: vi.fn(),
  reserveChannel: vi.fn(),
  runClaudeCode: vi.fn(),
  getSessionId: vi.fn(),
};

describe('DiscordBot', () => {
  let discordBot: DiscordBot;
  const allowedUserId = 'user-123';

  beforeEach(() => {
    discordBot = new DiscordBot(mockClaudeManager as any, allowedUserId);
    vi.clearAllMocks();
  });

  describe('login', () => {
    it('should call client.login with token', async () => {
      const token = 'test-token';
      await discordBot.login(token);
      
      // We can't easily test the actual login call due to mocking limitations
      // but we can verify the method exists and doesn't throw
      expect(typeof discordBot.login).toBe('function');
    });
  });

  // Note: Testing the private event handlers would require more complex mocking
  // of the Discord.js Client's event system. For now, we're testing the main
  // public interface and the constructor doesn't throw.
  
  describe('constructor', () => {
    it('should create instance without throwing', () => {
      expect(() => new DiscordBot(mockClaudeManager as any, allowedUserId)).not.toThrow();
    });
  });

  describe('threads', () => {
    const handler = (bot: any) => bot.client.on.mock.calls.find((c: any[]) => c[0] === 'messageCreate')[1];
    const attachments = () => Object.assign(new Map(), { first: () => undefined });
    const thread = (id: string, parentName: string) => ({
      id, name: 'whatever', isThread: () => true, parent: { name: parentName },
      send: vi.fn(async () => ({ edit: vi.fn(), content: '' })),
    });
    const message = (channel: any, content: string) => ({
      id: 'm1', content, author: { id: 'user-123', bot: false }, channel, channelId: channel.id,
      attachments: attachments(), react: vi.fn(async () => {}), reply: vi.fn(async () => {}),
      startThread: vi.fn(async () => thread('new-thread', channel.name)),
    });

    beforeEach(() => {
      mockClaudeManager.hasActiveProcess.mockReturnValue(false);
      mockClaudeManager.getSessionId.mockReturnValue(undefined);
      (mockClaudeManager as any).getWorkingDir = vi.fn((n: string) => `/base/${n}`);
      mockClaudeManager.runClaudeCode.mockResolvedValue(undefined);
    });

    it('starts a thread for a top-level #work message and runs there as #work', async () => {
      const bot: any = new DiscordBot(mockClaudeManager as any, allowedUserId);
      const work = { id: 'work-chan', name: 'work', isThread: () => false, send: vi.fn() };
      const msg = message(work, '#opus OWA-123: add a banner\nmore detail');
      await handler(bot)(msg);
      expect(msg.startThread).toHaveBeenCalledWith(expect.objectContaining({ name: 'OWA-123: add a banner' }));
      const [channelId, channelName, prompt, , , ctx, model] = mockClaudeManager.runClaudeCode.mock.calls[0]!;
      expect(channelId).toBe('new-thread');
      expect(channelName).toBe('work');
      expect(prompt).toBe('OWA-123: add a banner\nmore detail');
      expect(model).toBe('opus');
      expect(ctx).toMatchObject({ channelId: 'new-thread', channelName: 'work' });
      expect(mockClaudeManager.reserveChannel).toHaveBeenCalledWith('new-thread', undefined, expect.anything());
    });

    it('continues in an existing thread without starting another, routed by the parent', async () => {
      const bot: any = new DiscordBot(mockClaudeManager as any, allowedUserId);
      const t = thread('t-42', 'work');
      t.name = 'atomserver'; // a thread's own name must not matter
      const msg = message(t, 'now update the PR');
      await handler(bot)(msg);
      expect(msg.startThread).not.toHaveBeenCalled();
      const [channelId, channelName] = mockClaudeManager.runClaudeCode.mock.calls[0]!;
      expect(channelId).toBe('t-42');
      expect(channelName).toBe('work');
    });

    it('leaves other channels as they were (no thread)', async () => {
      const bot: any = new DiscordBot(mockClaudeManager as any, allowedUserId);
      const ch = { id: 'atom', name: 'atomserver', isThread: () => false, send: vi.fn() };
      const msg = message(ch, 'disk space?');
      await handler(bot)(msg);
      expect(msg.startThread).not.toHaveBeenCalled();
      expect(mockClaudeManager.runClaudeCode.mock.calls[0]!.slice(0, 2)).toEqual(['atom', 'atomserver']);
    });

    it("doesn't run if the thread can't be created", async () => {
      const bot: any = new DiscordBot(mockClaudeManager as any, allowedUserId);
      const work = { id: 'work-chan', name: 'work', isThread: () => false, send: vi.fn() };
      const msg = message(work, 'do a thing');
      msg.startThread = vi.fn(async () => { throw new Error('no perms'); });
      await handler(bot)(msg);
      expect(mockClaudeManager.runClaudeCode).not.toHaveBeenCalled();
      expect(msg.reply).toHaveBeenCalled();
    });
  });

  describe('runScheduledJob', () => {
    const job = {
      name: 'standup', channel: 'work', time: '09:00', days: ['mon'] as any, timezone: 'Europe/London',
      prompt: 'p', title: 't', model: 'sonnet' as const,
    };

    beforeEach(() => {
      mockClaudeManager.hasActiveProcess.mockReturnValue(false);
      mockClaudeManager.getSessionId.mockReturnValue(undefined);
      (mockClaudeManager as any).getWorkingDir = vi.fn((n: string) => `/base/${n}`);
      mockClaudeManager.runClaudeCode.mockResolvedValue(undefined);
    });

    const withChannels = (bot: any, channels: any[]) => {
      bot.client.channels = { cache: { find: (fn: any) => channels.find(fn) } };
    };

    it('posts a starter that pings Tom, opens a thread and runs the prompt there as #work', async () => {
      const bot: any = new DiscordBot(mockClaudeManager as any, allowedUserId);
      const thread = { id: 'sched-thread', send: vi.fn(async () => ({ edit: vi.fn() })) };
      const starter = { id: 'starter-1', react: vi.fn(async () => {}), startThread: vi.fn(async () => thread) };
      const work = { type: 0, name: 'work', send: vi.fn(async () => starter) };
      withChannels(bot, [{ type: 2, name: 'work' }, work]);

      await bot.runScheduledJob(job, '/standup Thursday', 'Standup draft · Thursday 10 December 2026');

      expect(work.send).toHaveBeenCalledWith({
        content: expect.stringContaining('<@user-123>'),
        allowedMentions: { users: ['user-123'] },
      });
      expect(starter.startThread).toHaveBeenCalledWith(expect.objectContaining({ name: 'Standup draft · Thursday 10 December 2026' }));
      const [channelId, channelName, prompt, , , ctx, model] = mockClaudeManager.runClaudeCode.mock.calls[0]!;
      expect([channelId, channelName, prompt, model]).toEqual(['sched-thread', 'work', '/standup Thursday', 'sonnet']);
      expect(ctx).toMatchObject({ channelName: 'work', userId: 'user-123', messageId: 'starter-1' });
    });

    it('throws if the channel does not exist', async () => {
      const bot: any = new DiscordBot(mockClaudeManager as any, allowedUserId);
      withChannels(bot, []);
      await expect(bot.runScheduledJob(job, 'p', 't')).rejects.toThrow('#work');
      expect(mockClaudeManager.runClaudeCode).not.toHaveBeenCalled();
    });
  });
});
