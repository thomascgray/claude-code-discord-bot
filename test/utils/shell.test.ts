import { describe, it, expect } from 'vitest';
import { escapeShellString, buildClaudeArgs, parseModelPrefix } from '../../src/utils/shell.js';

describe('escapeShellString', () => {
  it('should wrap simple strings in single quotes', () => {
    expect(escapeShellString('hello world')).toBe("'hello world'");
  });

  it('should escape single quotes properly', () => {
    expect(escapeShellString("don't")).toBe("'don'\\''t'");
  });

  it('should handle multiple single quotes', () => {
    expect(escapeShellString("can't won't")).toBe("'can'\\''t won'\\''t'");
  });

  it('should handle empty string', () => {
    expect(escapeShellString('')).toBe("''");
  });

  it('should handle string with only single quotes', () => {
    expect(escapeShellString("'''")).toBe("''\\'''\\'''\\'''");
  });
});

const HOME_TOOLS = "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task";

describe('buildClaudeArgs', () => {
  it('builds basic args without a session', () => {
    expect(buildClaudeArgs()).toEqual(["--output-format", "stream-json", "--model", "sonnet", "--verbose", "--allowedTools", HOME_TOOLS]);
  });

  it('resumes a session and uses the given model', () => {
    expect(buildClaudeArgs('session-123', undefined, 'opus')).toEqual(["--resume", "session-123", "--output-format", "stream-json", "--model", "opus", "--verbose", "--allowedTools", HOME_TOOLS]);
  });

  it('never includes the prompt or a shell (the runner adds -p)', () => {
    const args = buildClaudeArgs('s', { channelId: 'c', channelName: 'atomserver', userId: 'u' });
    expect(args).not.toContain('-p');
    expect(args.join(' ')).not.toMatch(/\bcd\b|&&/);
  });
});

describe('parseModelPrefix', () => {
  it('returns no model when there is no prefix', () => {
    expect(parseModelPrefix('hello #opus')).toEqual({ prompt: 'hello #opus' });
  });

  it('strips a leading model prefix', () => {
    expect(parseModelPrefix('#opus what is using RAM?')).toEqual({ model: 'opus', prompt: 'what is using RAM?' });
  });

  it('is case-insensitive and tolerates leading whitespace and newlines', () => {
    expect(parseModelPrefix('  #Haiku\nsummarise this')).toEqual({ model: 'haiku', prompt: 'summarise this' });
  });

  it('ignores unknown models and partial words', () => {
    expect(parseModelPrefix('#gpt4 hi')).toEqual({ prompt: '#gpt4 hi' });
    expect(parseModelPrefix('#opusx hi')).toEqual({ prompt: '#opusx hi' });
  });

  it('handles a bare prefix', () => {
    expect(parseModelPrefix('#sonnet')).toEqual({ model: 'sonnet', prompt: '' });
  });
});

describe('buildClaudeArgs in strict channels', () => {
  const ctx = { channelId: 'c1', channelName: 'work', userId: 'u1', messageId: 'm1' };
  const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it('pre-approves only read tools and routes the rest to Discord approval', () => {
    const args = buildClaudeArgs(undefined, ctx);
    expect(valueOf(args, '--permission-mode')).toBe('manual');
    expect(valueOf(args, '--permission-prompt-tool')).toBe('mcp__discord-permissions__approve_tool');
    const allowed = valueOf(args, '--allowedTools')!.split(',');
    expect(allowed).toContain('Read');
    expect(allowed).toContain('Bash(git status:*)');
    for (const t of ['Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Task', 'Agent']) {
      expect(allowed).not.toContain(t);
    }
    expect(allowed.some((t: string) => /push|commit|fetch|pull|branch|gh api/.test(t))).toBe(false);
  });

  it('pre-approves read-only Jira/Sentry tools and nothing that writes', () => {
    const allowed = valueOf(buildClaudeArgs(undefined, ctx), '--allowedTools')!.split(',');
    for (const t of ['mcp__atlassian__getJiraIssue', 'mcp__atlassian__searchJiraIssuesUsingJql', 'mcp__sentry__get_issue_details', 'mcp__sentry__search_issues']) {
      expect(allowed).toContain(t);
    }
    const mcp = allowed.filter((t: string) => t.startsWith('mcp__'));
    expect(mcp.length).toBeGreaterThan(50);
    for (const t of mcp) {
      // Every pre-approved MCP tool must be a read: get/find/search/lookup/render or an identity check.
      expect(t).toMatch(/^mcp__(atlassian|sentry)__(get|find|search|lookup|render|whoami$|atlassianUserInfo$)/);
    }
    for (const t of ['mcp__atlassian__fetch', 'mcp__atlassian__addCommentToJiraIssue', 'mcp__atlassian__transitionJiraIssue', 'mcp__sentry__update_issue', 'mcp__sentry__analyze_issue_with_seer']) {
      expect(allowed).not.toContain(t);
    }
  });

  it('points the inline MCP config at the loopback approval server with the channel as headers', () => {
    const cfg = JSON.parse(valueOf(buildClaudeArgs(undefined, ctx), '--mcp-config')!);
    const server = cfg.mcpServers['discord-permissions'];
    expect(server.type).toBe('http');
    expect(server.url).toBe('http://127.0.0.1:3001/mcp');
    expect(server.headers).toEqual({ 'X-Discord-Channel-Id': 'c1', 'X-Discord-Channel-Name': 'work', 'X-Discord-User-Id': 'u1', 'X-Discord-Message-Id': 'm1' });
  });

  it('matches the channel name case-insensitively', () => {
    expect(buildClaudeArgs(undefined, { ...ctx, channelName: 'Work' })).toContain('--permission-prompt-tool');
  });

  it('cannot be switched off via STRICT_CHANNELS', () => {
    const prev = process.env.STRICT_CHANNELS;
    process.env.STRICT_CHANNELS = 'other';
    try {
      expect(buildClaudeArgs(undefined, ctx)).toContain('--permission-prompt-tool');
      expect(buildClaudeArgs(undefined, { ...ctx, channelName: 'other' })).toContain('--permission-prompt-tool');
    } finally {
      if (prev === undefined) delete process.env.STRICT_CHANNELS; else process.env.STRICT_CHANNELS = prev;
    }
  });

  it('leaves other channels unchanged', () => {
    expect(buildClaudeArgs(undefined, { ...ctx, channelName: 'atomserver' })).toEqual(buildClaudeArgs());
  });
});

describe('runnerFor', () => {
  it('sends strict channels to the work runner and everything else home', async () => {
    const { runnerFor } = await import('../../src/utils/channel-policy.js');
    expect(runnerFor('work')).toBe('work');
    expect(runnerFor('atomserver')).toBe('home');
    expect(runnerFor(undefined)).toBe('home');
  });
});
