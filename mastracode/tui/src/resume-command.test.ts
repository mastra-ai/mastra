import { describe, expect, it } from 'vitest';

import {
  formatResumeHint,
  parseResumeThreadId,
  shouldRejectResumeWithoutTTY,
  shouldRunHeadless,
  takeIsolatedFlag,
  takeNewThreadFlag,
} from './resume-command.js';

describe('resume command', () => {
  it('reads an explicit thread ID', () => {
    expect(parseResumeThreadId(['resume', 'thread-123'])).toBe('thread-123');
  });

  it('rejects an incomplete command', () => {
    expect(() => parseResumeThreadId(['resume'])).toThrow('Usage: mastracode resume <thread-id>');
  });

  it('takes --new out of argv', () => {
    expect(takeNewThreadFlag(['node', 'mastracode', '--new'])).toEqual({
      argv: ['node', 'mastracode'],
      startNewThread: true,
    });
    expect(takeNewThreadFlag(['node', 'mastracode', '--prompt', '--new'])).toEqual({
      argv: ['node', 'mastracode', '--prompt', '--new'],
      startNewThread: false,
    });
    expect(takeNewThreadFlag(['node', 'mastracode', '--title', '--new', '--prompt', 'hello'])).toEqual({
      argv: ['node', 'mastracode', '--title', '--new', '--prompt', 'hello'],
      startNewThread: false,
    });
    expect(takeNewThreadFlag(['node', 'mastracode', '--', '--new'])).toEqual({
      argv: ['node', 'mastracode', '--', '--new'],
      startNewThread: false,
    });
    expect(takeNewThreadFlag(['node', 'mastracode', 'resume', 'thread-123'])).toEqual({
      argv: ['node', 'mastracode', 'resume', 'thread-123'],
      startNewThread: false,
    });
  });

  it('takes --isolated out of argv', () => {
    expect(takeIsolatedFlag(['node', 'mastracode', '--new', '--isolated'])).toEqual({
      argv: ['node', 'mastracode', '--new'],
      isolated: true,
    });
    expect(takeIsolatedFlag(['node', 'mastracode', '--prompt', '--isolated'])).toEqual({
      argv: ['node', 'mastracode', '--prompt', '--isolated'],
      isolated: false,
    });
    expect(takeIsolatedFlag(['node', 'mastracode', '--', '--isolated'])).toEqual({
      argv: ['node', 'mastracode', '--', '--isolated'],
      isolated: false,
    });
  });

  it('keeps resume commands out of headless mode', () => {
    const argv = ['node', 'mastracode', 'resume', 'thread-123'];
    expect(shouldRunHeadless(argv, 'thread-123', true)).toBe(false);
    expect(shouldRunHeadless(['node', 'mastracode', '--prompt', 'hello'], undefined, true)).toBe(true);
  });

  it('rejects resume commands without an interactive terminal', () => {
    expect(shouldRejectResumeWithoutTTY('thread-123', false)).toBe(true);
    expect(shouldRejectResumeWithoutTTY('thread-123', true)).toBe(false);
    expect(shouldRejectResumeWithoutTTY(undefined, false)).toBe(false);
  });

  it('formats the exit hint', () => {
    expect(formatResumeHint('thread-123')).toBe('To continue this session, run mastracode resume thread-123');
    expect(formatResumeHint("thread 'quoted'")).toBe(
      "To continue this session, run mastracode resume 'thread '\\''quoted'\\'''",
    );
  });

  it('escapes terminal control characters in the exit hint', () => {
    const hint = formatResumeHint("thread-\u001b[31m'\\name");

    expect(hint).toBe("To continue this session, run mastracode resume $'thread-\\x1b[31m\\'\\\\name'");
    expect(hint).not.toContain('\u001b');
  });
});
