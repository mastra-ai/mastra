import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArguments, parseBackportArguments } from './args.js';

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

  it('lets a later --no-skipPrompt cancel an earlier skip', () => {
    expect(parseArguments(['-s', '--no-skipPrompt', '--patch', '@mastra/core', '-m', 'Fixed']).skipPrompt).toBe(false);
    expect(parseArguments(['--skipPrompt', '--no-skipPrompt']).skipPrompt).toBe(false);
    expect(parseArguments(['--no-skipPrompt', '-s']).skipPrompt).toBe(true);
  });

  it.each([
    ['--message'],
    ['-m'],
    ['--major'],
    ['--patch', '@mastra/core', '--patch'],
    ['--message', '--patch', '@mastra/core'],
    ['-m', '-s', '--patch', '@mastra/core'],
    ['--patch', '--message', 'Fixed'],
    ['--message', '--'],
    ['-m', '--', 'text'],
    ['--patch', '--'],
  ])('rejects %s without a value', (...args) => {
    expect(() => parseArguments(args)).toThrow(/needs a value/);
  });

  it('keeps operands that start with a dash but are not options', () => {
    expect(parseArguments(['--message=-leading dash']).message).toBe('-leading dash');
    expect(parseArguments(['-m', '-']).message).toBe('-');
    expect(parseArguments(['-m', '-1 fewer bug']).message).toBe('-1 fewer bug');
    expect(parseArguments(['--message=--']).message).toBe('--');
  });

  it('reads short options written as -x=value like the long form', () => {
    expect(parseArguments(['-s', '--patch', '@mastra/core', '-m=Fixed']).message).toBe('Fixed');
    expect(parseArguments(['-m=a=b']).message).toBe('a=b');
    expect(parseArguments(['-m=-leading dash']).message).toBe('-leading dash');
    expect(() => parseArguments(['-m='])).toThrow('Changeset message cannot be empty');
    expect(parseArguments(['-s', '-s=false']).skipPrompt).toBe(false);
  });
});

describe('parseBackportArguments', () => {
  it.each([
    [['123'], false],
    [['123', '--continue'], true],
    [['123', '--continue=true'], true],
    [['123', '--continue=false'], false],
    [['123', '--continue', '--continue=false'], false],
    [['123', '--continue=false', '--continue'], true],
    [['123', '--no-continue'], false],
  ])('%j sets continue to %s', (args, expected) => {
    const { values, positionals } = parseBackportArguments(args);
    expect(values.continue).toBe(expected);
    expect(positionals).toEqual(['123']);
  });
});

describe('changeset CLI', () => {
  const tsx = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx');

  it('exits with an error before doing any work when an option is missing its value', () => {
    const result = spawnSync(tsx, [join(import.meta.dirname, 'index.ts'), '--message'], { encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('--message needs a value');
    expect(result.stdout).not.toContain('Finding changed packages');
  });

  it('forwards status options and preserves the upstream exit code', () => {
    const result = spawnSync(tsx, [join(import.meta.dirname, 'index.ts'), 'status', '--invalidoption'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('invalidoption');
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

  it.each([['--version'], ['-v']])('prints the backport version for %s', flag => {
    const result = spawnSync(tsx, [join(import.meta.dirname, 'git', 'backport.ts'), flag], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_TOKEN: 'unused' },
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('1.0.0');
  });

  it.each([['--continue=true'], ['--continue=false']])('accepts backport %s', flag => {
    const result = spawnSync(tsx, [join(import.meta.dirname, 'git', 'backport.ts'), '123', flag, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_TOKEN: 'unused' },
    });

    expect(result.stderr).not.toContain('ERR_PARSE_ARGS');
    expect(result.status).toBe(0);
  });
});
