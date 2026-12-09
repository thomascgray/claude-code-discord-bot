import { describe, it, expect } from 'vitest';
import { validateRequest, uniqueFilename } from '../../src/runner/runner.js';
import { buildClaudeArgs } from '../../src/utils/shell.js';

const ctx = { channelId: 'c1', channelName: 'work', userId: 'u1' };
const strictArgs = () => buildClaudeArgs(undefined, ctx);
const req = (over: any = {}) => ({ channel: 'work', args: strictArgs(), prompt: 'hi', ...over });

describe('runner validateRequest', () => {
  it('accepts what the bot sends for strict channels', () => {
    expect(validateRequest(req(), true)).toBeNull();
    expect(validateRequest(req({ args: buildClaudeArgs('sess', ctx, 'opus') }), true)).toBeNull();
  });

  it('rejects path tricks in the channel name', () => {
    for (const channel of ['../tom', 'a/b', '.', '', 'Work', 'x'.repeat(65)]) {
      expect(validateRequest(req({ channel }), false)).not.toBeNull();
    }
  });

  it('rejects a prompt smuggled into args', () => {
    expect(validateRequest(req({ args: [...strictArgs(), '-p', 'x'] }), true)).not.toBeNull();
  });

  it('strict runner refuses anything but the strict read-only setup', () => {
    const home = buildClaudeArgs();
    expect(validateRequest(req({ args: home }), true)).toMatch(/Refused/);
    expect(validateRequest(req({ args: [...strictArgs(), '--dangerously-skip-permissions'] }), true)).toMatch(/Refused/);
    expect(validateRequest(req({ args: [...strictArgs(), '--allowedTools', 'Bash'] }), true)).toMatch(/Refused/);
    const swapped = strictArgs();
    swapped[swapped.indexOf('--allowedTools') + 1] = 'Read,Bash';
    expect(validateRequest(req({ args: swapped }), true)).toMatch(/Refused/);
    const mode = strictArgs();
    mode[mode.indexOf('--permission-mode') + 1] = 'acceptEdits';
    expect(validateRequest(req({ args: mode }), true)).toMatch(/Refused/);
    expect(validateRequest(req({ args: [...strictArgs(), '--add-dir', '/'] }), true)).toMatch(/Refused/);
  });

  it('home runner accepts normal args', () => {
    expect(validateRequest(req({ channel: 'atomserver', args: buildClaudeArgs() }), false)).toBeNull();
  });
});

describe('runner uniqueFilename', () => {
  it('keeps distinct names and de-duplicates repeated ones', () => {
    const used = new Set<string>();
    expect(uniqueFilename('image.png', used)).toBe('image.png');
    expect(uniqueFilename('image.png', used)).toBe('image-2.png');
    expect(uniqueFilename('image.png', used)).toBe('image-3.png');
    expect(uniqueFilename('notes.txt', used)).toBe('notes.txt');
    expect(uniqueFilename('README', used)).toBe('README');
    expect(uniqueFilename('README', used)).toBe('README-2');
  });

  it('does not collide with a real file already named like the suffixed one', () => {
    const used = new Set<string>(['a.png', 'a-2.png']);
    expect(uniqueFilename('a.png', used)).toBe('a-3.png');
  });
});
