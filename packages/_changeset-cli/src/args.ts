import { parseArgs } from 'node:util';
import type { CliArgs } from './types.js';

function stringValues(name: string, value: string | boolean | (string | boolean)[] | undefined): string[] {
  const values = value === undefined ? [] : ([] as (string | boolean)[]).concat(value);
  if (values.some(item => typeof item !== 'string')) {
    throw new Error(`--${name} needs a value`);
  }
  return values as string[];
}

function booleanValue(name: string, value: string | boolean | (string | boolean)[] | undefined): boolean {
  const last = Array.isArray(value) ? value.at(-1) : value;
  if (last === undefined || typeof last === 'boolean') {
    return last ?? false;
  }
  if (last === 'true' || last === 'false') {
    return last === 'true';
  }
  throw new Error(`--${name} must be true or false, got "${last}"`);
}

const SHORT_OPTIONS: Record<string, string> = { m: 'message', s: 'skipPrompt' };

export function parseArguments(args: string[]): CliArgs {
  // Node reads `-m=text` as the value `=text`; the previous parser (mri) read it as `text`.
  const normalized = args.map(arg => {
    const match = /^-([a-zA-Z])=(.*)$/s.exec(arg);
    const name = match && SHORT_OPTIONS[match[1]!];
    return name ? `--${name}=${match[2]}` : arg;
  });

  // Non-strict so unknown flags are ignored like before; that also means values need checking here.
  const { values, tokens } = parseArgs({
    args: normalized,
    options: {
      message: { type: 'string', short: 'm' },
      skipPrompt: { type: 'boolean', short: 's' },
      major: { type: 'string', multiple: true },
      minor: { type: 'string', multiple: true },
      patch: { type: 'string', multiple: true },
    },
    allowPositionals: true,
    allowNegative: true,
    strict: false,
    tokens: true,
  });

  // A string option with no operand takes the next flag or the `--` separator as its value
  // (`--message --patch x`, `--message --`); the `--message=-text` form is still allowed for text
  // that starts with a dash.
  for (const token of tokens) {
    if (token.kind === 'option' && !token.inlineValue && token.value && /^(--?[a-zA-Z]|--$)/.test(token.value)) {
      throw new Error(`--${token.name} needs a value`);
    }
  }

  const message = stringValues('message', values.message).at(-1);
  if (message !== undefined && !message.trim()) throw new Error('Changeset message cannot be empty');

  function packagesFor(type: 'major' | 'minor' | 'patch') {
    const names = stringValues(type, values[type])
      .flatMap(value => value.split(','))
      .map(name => name.trim())
      .filter(Boolean);
    return [...new Set(names)];
  }

  return {
    message: message ?? '',
    skipPrompt: booleanValue('skipPrompt', values.skipPrompt),
    major: packagesFor('major'),
    minor: packagesFor('minor'),
    patch: packagesFor('patch'),
  };
}

export function parseBackportArguments(args: string[]) {
  // Citty accepted explicit boolean values; map them onto flags so the last occurrence still wins.
  const normalized = args.map(arg =>
    arg === '--continue=true' ? '--continue' : arg === '--continue=false' ? '--no-continue' : arg,
  );
  return parseArgs({
    args: normalized,
    options: {
      continue: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
    allowPositionals: true,
    allowNegative: true,
  });
}
