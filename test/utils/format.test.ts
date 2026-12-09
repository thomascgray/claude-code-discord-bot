import { describe, it, expect } from 'vitest';
import { splitForDiscord, formatToolCall, inlineCode } from '../../src/utils/format.js';

describe('splitForDiscord', () => {
  it('returns short text as-is', () => {
    expect(splitForDiscord('hello')).toEqual(['hello']);
  });

  it('splits long text on line breaks under the limit', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
    const parts = splitForDiscord(text, 500);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(500);
    expect(parts.join('\n')).toBe(text);
  });

  it('keeps code fences balanced across splits', () => {
    const code = Array.from({ length: 60 }, (_, i) => `echo ${i} ${'y'.repeat(30)}`).join('\n');
    const parts = splitForDiscord('Intro\n```bash\n' + code + '\n```\nOutro', 600);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect((p.match(/^```/gm) || []).length % 2).toBe(0);
      expect(p.length).toBeLessThanOrEqual(600);
    }
    expect(parts[1]!.startsWith('```bash')).toBe(true);
  });

  it('hard-wraps a single enormous line', () => {
    const parts = splitForDiscord('z'.repeat(5000), 1000);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1000);
    expect(parts.join('')).toBe('z'.repeat(5000));
  });
});

describe('formatToolCall', () => {
  it('shows bash commands as code', () => {
    expect(formatToolCall('Bash', { command: 'df -h' })).toBe('Bash `df -h`');
  });

  it('makes paths relative to the working dir', () => {
    expect(formatToolCall('Read', { file_path: '/base/chef/menu.md' }, '/base/chef')).toBe('Read `./menu.md`');
  });

  it('survives backticks', () => {
    expect(inlineCode('echo `date`')).toBe('`` echo `date` ``');
  });
});
