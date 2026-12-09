import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { ClaudeManager } from '../../src/claude/manager.js';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('fs');

// Mock bun:sqlite first
vi.mock('bun:sqlite', () => ({
  Database: vi.fn()
}));

vi.mock('../../src/db/database.js', () => ({
  DatabaseManager: vi.fn()
}));

describe('ClaudeManager', () => {
  let manager: ClaudeManager;
  let mockDb: any;
  const mockBaseFolder = '/test/base';

  beforeEach(async () => {
    vi.clearAllMocks();
    
    // Mock the DatabaseManager
    const { DatabaseManager } = await import('../../src/db/database.js');
    mockDb = {
      getSession: vi.fn(),
      setSession: vi.fn(),
      clearSession: vi.fn(),
      getAllSessions: vi.fn(),
      cleanupOldSessions: vi.fn(),
      close: vi.fn()
    };
    vi.mocked(DatabaseManager).mockImplementation(() => mockDb);
    
    manager = new ClaudeManager(mockBaseFolder);
  });

  afterEach(() => {
    manager.destroy();
    vi.restoreAllMocks();
  });

  describe('hasActiveProcess', () => {
    it('should return false when no active process exists', () => {
      expect(manager.hasActiveProcess('channel-1')).toBe(false);
    });

    it('should return true when active process exists', () => {
      manager.reserveChannel('channel-1', undefined, {} as any);
      expect(manager.hasActiveProcess('channel-1')).toBe(true);
    });
  });

  describe('killActiveProcess', () => {
    it('should kill process when it exists', () => {
      const mockProcess = { kill: vi.fn() };
      manager.reserveChannel('channel-1', undefined, {} as any);
      
      // Simulate setting the process
      const channelProcesses = (manager as any).channelProcesses;
      channelProcesses.get('channel-1').process = mockProcess;

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      
      manager.killActiveProcess('channel-1');
      
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
      expect(consoleSpy).toHaveBeenCalledWith('Killing active process for channel channel-1');
      
      consoleSpy.mockRestore();
    });

    it('should not throw when no process exists', () => {
      expect(() => manager.killActiveProcess('nonexistent')).not.toThrow();
    });
  });

  describe('clearSession', () => {
    it('should stop the run, report it, and clear the saved session', () => {
      const output = { fail: vi.fn() } as any;
      manager.reserveChannel('channel-1', 'session-1', output);

      manager.clearSession('channel-1');

      expect(output.fail).toHaveBeenCalled();
      expect(manager.hasActiveProcess('channel-1')).toBe(false);
      expect(mockDb.clearSession).toHaveBeenCalledWith('channel-1');
    });
  });

  describe('releaseChannel', () => {
    it('should free the channel but keep the saved session', () => {
      manager.reserveChannel('channel-1', 'session-1', {} as any);

      manager.releaseChannel('channel-1');

      expect(manager.hasActiveProcess('channel-1')).toBe(false);
      expect(mockDb.clearSession).not.toHaveBeenCalled();
    });
  });

  describe('reserveChannel', () => {
    it('should reserve channel without existing process', () => {
      const mockMessage = { edit: vi.fn() } as any;
      manager.reserveChannel('channel-1', 'session-1', mockMessage);
      
      expect(manager.hasActiveProcess('channel-1')).toBe(true);
      // Note: reserveChannel sets the sessionId in the process object, not channelSessions
      // The sessionId is only set in channelSessions when Claude actually responds
    });

    it('should kill existing process when reserving channel', () => {
      const mockExistingProcess = { kill: vi.fn() };
      const mockMessage = { edit: vi.fn() } as any;
      
      manager.reserveChannel('channel-1', undefined, mockMessage);
      const channelProcesses = (manager as any).channelProcesses;
      channelProcesses.get('channel-1').process = mockExistingProcess;
      
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      
      manager.reserveChannel('channel-1', 'new-session', mockMessage);
      
      expect(mockExistingProcess.kill).toHaveBeenCalledWith('SIGTERM');
      expect(consoleSpy).toHaveBeenCalledWith('Killing existing process for channel channel-1 before starting new one');
      
      consoleSpy.mockRestore();
    });
  });

  describe('getSessionId', () => {
    it('should return undefined when no session exists', () => {
      mockDb.getSession.mockReturnValue(undefined);
      expect(manager.getSessionId('channel-1')).toBeUndefined();
      expect(mockDb.getSession).toHaveBeenCalledWith('channel-1');
    });

    it('should return session ID when it exists', () => {
      mockDb.getSession.mockReturnValue('session-123');
      
      expect(manager.getSessionId('channel-1')).toBe('session-123');
      expect(mockDb.getSession).toHaveBeenCalledWith('channel-1');
    });
  });

  describe('runClaudeCode', () => {
    const runners = {
      sockets: { home: '/run/home.sock', work: '/run/work.sock' },
      bases: { home: '/test/base', work: '/home/work/dci' },
    };
    const fakeRun = () => {
      const { EventEmitter } = require('events');
      const p: any = new EventEmitter();
      p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
      p.stdin = { end: vi.fn() }; p.kill = vi.fn();
      return p;
    };
    const output = () => ({ start: vi.fn(), addInfo: vi.fn(), fail: vi.fn(), finish: vi.fn(() => Promise.resolve()) } as any);

    it('runs home channels on the home runner with the home tools', async () => {
      const startRun = vi.fn(fakeRun);
      const m = new ClaudeManager('/test/base', runners, startRun);
      m.reserveChannel('channel-1', undefined, {} as any);
      await m.runClaudeCode('channel-1', 'atomserver', 'test prompt', 'sess', output(),
        { channelId: 'channel-1', channelName: 'atomserver', userId: 'u', messageId: '1' });
      expect(startRun).toHaveBeenCalledTimes(1);
      const [runner, request] = startRun.mock.calls[0] as any;
      expect(runner).toBe('home');
      expect(request.channel).toBe('atomserver');
      expect(request.prompt).toBe('test prompt');
      expect(request.args).toContain('--resume');
      expect(request.args).not.toContain('--permission-prompt-tool');
      m.destroy();
    });

    it('runs #work on the work runner in strict mode, passing attachments', async () => {
      const startRun = vi.fn(fakeRun);
      const m = new ClaudeManager('/test/base', runners, startRun);
      m.reserveChannel('c2', undefined, {} as any);
      const out = output();
      await m.runClaudeCode('c2', 'work', 'check PR', undefined, out,
        { channelId: 'c2', channelName: 'work', userId: 'u', messageId: '42' }, undefined,
        [{ name: 'a.png', url: 'https://cdn.discordapp.com/a.png' }]);
      const [runner, request] = startRun.mock.calls[0] as any;
      expect(runner).toBe('work');
      expect(request.args).toContain('--permission-prompt-tool');
      expect(request.messageId).toBe('42');
      expect(request.attachments).toHaveLength(1);
      const proc = startRun.mock.results[0]!.value;
      proc.emit('attachments', ['.attachments/42/a.png']);
      expect(out.addInfo).toHaveBeenCalledWith(expect.stringContaining('.attachments/42/a.png'));
      m.destroy();
    });

    it('reports a runner error to Discord', async () => {
      const startRun = vi.fn(fakeRun);
      const m = new ClaudeManager('/test/base', runners, startRun);
      m.reserveChannel('c3', undefined, {} as any);
      const out = output();
      await m.runClaudeCode('c3', 'work', 'x', undefined, out, { channelId: 'c3', channelName: 'work', userId: 'u' });
      startRun.mock.results[0]!.value.emit('error', new Error('Runner unavailable'));
      expect(out.fail).toHaveBeenCalledWith(expect.stringContaining('Runner unavailable'));
      m.destroy();
    });

    it('shows the folder on the right runner', () => {
      const m = new ClaudeManager('/test/base', runners, vi.fn());
      expect(m.getWorkingDir('work')).toBe('/home/work/dci/work');
      expect(m.getWorkingDir('atomserver')).toBe('/test/base/atomserver');
      m.destroy();
    });
  });

  describe('database integration', () => {
    it('should initialize database and cleanup old sessions on construction', () => {
      // The cleanupOldSessions call happens during construction, so we need to check
      // if it was called when the manager was created in beforeEach
      expect(mockDb.cleanupOldSessions).toHaveBeenCalled();
    });

    it('should close database on destroy', () => {
      manager.destroy();
      expect(mockDb.close).toHaveBeenCalled();
    });
  });
});