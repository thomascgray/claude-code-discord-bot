import { describe, it, expect } from 'vitest';
import { resolveChannel, threadTitle, isQuietChannel } from '../../src/bot/channel-info.js';
import { startsThreadPerMessage } from '../../src/utils/channel-policy.js';

describe('resolveChannel', () => {
  it('uses the channel name for normal channels', () => {
    expect(resolveChannel({ name: 'atomserver', isThread: () => false })).toEqual({ name: 'atomserver', isThread: false });
  });

  it('routes a thread by its PARENT, never its own name', () => {
    // A thread in #work called "atomserver" must still be #work (strict, work runner).
    expect(resolveChannel({ name: 'atomserver', isThread: () => true, parent: { name: 'work' } })).toEqual({ name: 'work', isThread: true });
    expect(resolveChannel({ name: 'work', isThread: () => true, parent: { name: 'atomserver' } })).toEqual({ name: 'atomserver', isThread: true });
  });

  it('falls back to "default" when it cannot tell', () => {
    expect(resolveChannel({ isThread: () => true, parent: null }).name).toBe('default');
    expect(resolveChannel(null).name).toBe('default');
  });
});

describe('threadTitle', () => {
  it('uses the first non-empty line, squashed and capped at 90 chars', () => {
    expect(threadTitle('\n  OWA-123:   fix   the booking flow \nmore detail')).toBe('OWA-123: fix the booking flow');
    const t = threadTitle('x'.repeat(200));
    expect(t.length).toBe(90);
    expect(t.endsWith('…')).toBe(true);
    expect(threadTitle('   ')).toBe('Claude');
  });
});

describe('startsThreadPerMessage', () => {
  it('is on for #work only by default', () => {
    expect(startsThreadPerMessage('work')).toBe(true);
    expect(startsThreadPerMessage('Work')).toBe(true);
    expect(startsThreadPerMessage('atomserver')).toBe(false);
    expect(startsThreadPerMessage(undefined)).toBe(false);
  });
});

describe('isQuietChannel', () => {
  it('ignores #general and #notes, any case', () => {
    expect(isQuietChannel('general')).toBe(true);
    expect(isQuietChannel('notes')).toBe(true);
    expect(isQuietChannel('Notes')).toBe(true);
  });
  it('runs everywhere else', () => {
    expect(isQuietChannel('atomserver')).toBe(false);
    expect(isQuietChannel('readme')).toBe(false);
    expect(isQuietChannel(undefined)).toBe(false);
  });
  it('covers threads in #notes, which route as their parent', () => {
    const thread = { isThread: () => true, parent: { name: 'notes' } };
    expect(isQuietChannel(resolveChannel(thread).name)).toBe(true);
  });
});
