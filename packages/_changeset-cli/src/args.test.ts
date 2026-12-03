import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArguments } from './args.js';

describe('parseArguments', () => {
  it('reads messages, prompts and repeated bump flags', () => {
    expect(
      parseArguments(['-m', 'Fixed it', '-s', '--patch', '@mastra/core', '--patch', '@mastra/memory', '--minor=a']),
    ).toEqual({
      message: 'Fixed it',
      skipPrompt: true,
      major: [],
      minor: ['a'],
      patch: ['@mastra/core', '@mastra/memory'],
    });
  });

  it('defaults to an empty message, prompting and no bumps', () => {
    expect(parseArguments([])).toEqual({ message: '', skipPrompt: false, major: [], minor: [], patch: [] });
  });

  it('keeps an explicit false for --skipPrompt', () => {
    expect(parseArguments(['--skipPrompt=false']).skipPrompt).toBe(false);
    expect(parseArguments(['--skipPrompt=true']).skipPrompt).toBe(true);
    expect(() => parseArguments(['--skipPrompt=yes'])).toThrow('--skipPrompt must be true or false');
  });

  it.each([['--message'], ['-m'], ['--major'], ['--patch', '@mastra/core', '--patch']])(
    'rejects %s without a value',
    (...args) => {
      expect(() => parseArguments(args)).toThrow(/needs a value/);
    },
  );
});

describe('changeset CLI', () => {
  const tsx = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx');

  it('exits with an error before doing any work when an option is missing its value', () => {
    const result = spawnSync(tsx, [join(import.meta.dirname, 'index.ts'), '--message'], { encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('--message needs a value');
    expect(result.stdout).not.toContain('Finding changed packages');
  });

  it('prints backport usage for --help without running the backport', () => {
    const result = spawnSync(tsx, [join(import.meta.dirname, 'git', 'backport.ts'), '--help'], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_TOKEN: 'unused' },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: backport <pr>');
    expect(result.stdout).not.toContain('Starting backport script');
  });
});
