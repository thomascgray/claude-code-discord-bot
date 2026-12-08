import { describe, it, expect } from 'vitest';
import { escapeShellString, buildClaudeCommand, parseModelPrefix } from '../../src/utils/shell.js';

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

describe('buildClaudeCommand', () => {
  it('should build basic command without session ID', () => {
    const command = buildClaudeCommand('/test/dir', 'hello world');
    expect(command).toBe("cd /test/dir && claude --output-format stream-json --model sonnet -p 'hello world' --verbose --allowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task");
  });

  it('should build command with session ID', () => {
    const command = buildClaudeCommand('/test/dir', 'hello world', 'session-123');
    expect(command).toBe("cd /test/dir && claude --resume session-123 --output-format stream-json --model sonnet -p 'hello world' --verbose --allowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task");
  });

  it('should properly escape prompt with special characters', () => {
    const command = buildClaudeCommand('/test/dir', "don't use this");
    expect(command).toBe("cd /test/dir && claude --output-format stream-json --model sonnet -p 'don'\\''t use this' --verbose --allowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task");
  });

  it('should handle complex prompts', () => {
    const prompt = "Fix the bug in 'config.js' and don't break anything";
    const command = buildClaudeCommand('/project/path', prompt, 'abc-123');
    expect(command).toBe("cd /project/path && claude --resume abc-123 --output-format stream-json --model sonnet -p 'Fix the bug in '\\''config.js'\\'' and don'\\''t break anything' --verbose --allowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task");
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

describe('buildClaudeCommand model override', () => {
  it('uses the given model instead of the default', () => {
    expect(buildClaudeCommand('/d', 'hi', undefined, undefined, 'opus')).toContain('--model opus -p');
  });
});
