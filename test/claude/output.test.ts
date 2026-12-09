import { describe, it, expect, vi } from 'vitest';
import { RunOutput } from '../../src/claude/output.js';
import { consumeRemark } from '../../src/mcp/remarks.js';

/** Minimal fake of the discord.js objects RunOutput touches. */
function fakeDiscord() {
  const threadMessages: any[] = [];
  const channelMessages: any[] = [];
  const makeMsg = (list: any[], content: string) => {
    const msg: any = {
      content,
      edit: vi.fn(async ({ content }: any) => { msg.content = content; return msg; }),
      startThread: vi.fn(async () => thread),
    };
    list.push(msg);
    return msg;
  };
  const thread = { send: vi.fn(async ({ content }: any) => makeMsg(threadMessages, content)) };
  const channel = { send: vi.fn(async ({ content }: any) => makeMsg(channelMessages, content)) };
  const removeReaction = vi.fn(async () => {});
  const userMessage = {
    react: vi.fn(async () => {}),
    client: { user: { id: 'bot' } },
    reactions: { resolve: vi.fn(() => ({ users: { remove: removeReaction } })) },
  };
  return { channel, thread, threadMessages, channelMessages, userMessage, removeReaction };
}

const assistant = (...content: any[]) => ({ type: 'assistant', message: { content }, session_id: 's' });
const toolResult = (id: string, is_error = false, content = 'ok') =>
  ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } });
const success = (result: string) => ({ type: 'result', subtype: 'success', is_error: false, result, num_turns: 3 });

function newOutput(d: ReturnType<typeof fakeDiscord>) {
  return new RunOutput({
    channel: d.channel,
    userMessage: d.userMessage,
    threadName: 'what is using the RAM',
    isNewSession: false,
    workingDir: '/base/atomserver',
  });
}

describe('RunOutput', () => {
  it('posts only the answer when there is nothing to log', async () => {
    const d = fakeDiscord();
    const out = newOutput(d);
    out.start();
    out.handleAssistant(assistant({ type: 'text', text: 'Hello Tom' }));
    await out.finish(success('Hello Tom'));

    expect(d.channelMessages.map((m) => m.content)).toEqual(['Hello Tom']);
    expect(d.userMessage.react).toHaveBeenCalledWith('👀');
    expect(d.removeReaction).toHaveBeenCalledWith('bot');
  });

  it('puts tools, thinking and interim text in one thread and the answer in one message', async () => {
    const d = fakeDiscord();
    const out = newOutput(d);
    out.start();
    out.handleInit({ model: 'claude-opus', cwd: '/base/atomserver' });
    out.handleAssistant(assistant({ type: 'thinking', thinking: 'Let me check memory.' }));
    out.handleAssistant(assistant({ type: 'text', text: 'Checking free memory.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'free -h' } }));
    out.handleToolResults(toolResult('t1'));
    out.handleAssistant(assistant({ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/base/atomserver/notes.md' } }));
    out.handleToolResults(toolResult('t2', true, 'File not found\nmore'));
    out.handleAssistant(assistant({ type: 'text', text: 'You have 13GB used.' }));
    await out.finish(success('You have 13GB used.'));

    // Channel: status message + answer. Nothing else.
    expect(d.channelMessages).toHaveLength(2);
    expect(d.channelMessages[0].content).toMatch(/^-# 🧠 ✅ 2 steps · \d+s · claude-opus$/);
    expect(d.channelMessages[1].content).toBe('You have 13GB used.');

    // Thread: one message holding the whole log.
    expect(d.threadMessages).toHaveLength(1);
    const log = d.threadMessages[0].content;
    expect(log).toContain('-# 🔄 Continuing session · claude-opus');
    expect(log).toContain('-# 💭 Let me check memory.');
    expect(log).toContain('💬 Checking free memory.');
    expect(log).toContain('-# ✅ Bash `free -h`');
    expect(log).toContain('-# ❌ Read `./notes.md`\n-# ↳ *File not found*');
    expect(log).not.toContain('13GB');
  });

  it('hides a 💬 remark from the log once an approval request has shown it', async () => {
    const d = fakeDiscord();
    (d.channel as any).id = 'chan-remark';
    const out = newOutput(d);
    out.start();
    out.handleAssistant(assistant({ type: 'text', text: 'Removing the old entry.' }));
    out.handleAssistant(assistant({ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'rm x' } }));
    // The permission manager shows the remark in its approval message.
    expect(consumeRemark('chan-remark')).toBe('Removing the old entry.');
    out.handleToolResults(toolResult('t1'));
    out.handleAssistant(assistant({ type: 'text', text: 'Unrelated aside.' }, { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/base/atomserver/a' } }));
    out.handleToolResults(toolResult('t2'));
    await out.finish(success('Done.'));

    const log = d.threadMessages.map((m) => m.content).join('\n');
    expect(log).not.toContain('Removing the old entry.');
    expect(log).toContain('💬 Unrelated aside.');
    expect(log).toContain('-# ✅ Bash `rm x`');
  });

  it('keeps the 💬 remark in the log when no approval showed it', async () => {
    const d = fakeDiscord();
    (d.channel as any).id = 'chan-remark-2';
    const out = newOutput(d);
    out.handleAssistant(assistant({ type: 'text', text: 'Checking disk.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'df -h' } }));
    out.handleToolResults(toolResult('t1'));
    await out.finish(success('Done.'));
    expect(d.threadMessages.map((m) => m.content).join('\n')).toContain('💬 Checking disk.');
  });

  it('splits a long log across several thread messages', async () => {
    const d = fakeDiscord();
    const out = newOutput(d);
    for (let i = 0; i < 40; i++) {
      out.handleAssistant(assistant({ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${'x'.repeat(80)} ${i}` } }));
    }
    await out.finish(success('done'));
    expect(d.threadMessages.length).toBeGreaterThan(1);
    for (const m of d.threadMessages) expect(m.content.length).toBeLessThanOrEqual(2000);
  });

  it('reports failures in the final message and reacts ❌', async () => {
    const d = fakeDiscord();
    const out = newOutput(d);
    out.start();
    out.handleStderr('boom: something broke');
    await out.fail('Claude Code exited with code 1.');

    expect(d.channelMessages).toHaveLength(1);
    expect(d.channelMessages[0].content).toContain('❌ Claude Code exited with code 1.');
    expect(d.channelMessages[0].content).toContain('boom: something broke');
    expect(d.userMessage.react).toHaveBeenCalledWith('❌');
  });

  it('only reports once even if fail follows finish', async () => {
    const d = fakeDiscord();
    const out = newOutput(d);
    await out.finish(success('hi'));
    await out.fail('late close');
    expect(d.channelMessages.map((m) => m.content)).toEqual(['hi']);
  });

  it('inline mode (inside a thread): log lives in the status message, no sub-thread', async () => {
    const d = fakeDiscord();
    const out = new RunOutput({
      channel: d.channel, userMessage: d.userMessage, threadName: 'x',
      isNewSession: true, workingDir: '/base/work', inlineLog: true,
    });
    out.start();
    out.handleAssistant(assistant({ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git status' } }));
    out.handleToolResults(toolResult('t1'));
    out.handleAssistant(assistant({ type: 'text', text: 'Clean tree.' }));
    await out.finish(success('Clean tree.'));

    expect(d.threadMessages).toHaveLength(0);
    for (const m of d.channelMessages) expect(m.startThread).not.toHaveBeenCalled();
    const [status, answer] = d.channelMessages;
    expect(status.content).toMatch(/^-# 🧠 ✅ 1 step/);
    expect(status.content).toContain('git status');
    expect(answer.content).toBe('Clean tree.');
  });

  it('inline mode keeps only the latest lines when the log gets long', async () => {
    const d = fakeDiscord();
    const out = new RunOutput({ channel: d.channel, threadName: 'x', isNewSession: true, inlineLog: true });
    for (let i = 0; i < 80; i++) {
      out.handleAssistant(assistant({ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo step-${i} ${'y'.repeat(40)}` } }));
    }
    await out.finish(success('done'));
    const status = d.channelMessages[0];
    expect(status.content.length).toBeLessThanOrEqual(2000);
    expect(status.content).toContain('earlier steps hidden');
    expect(status.content).toContain('step-79');
    expect(status.content).not.toContain('step-0 ');
  });
});
