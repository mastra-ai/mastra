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

export function parseArguments(args: string[]): CliArgs {
  // Non-strict so unknown flags are ignored like before; that also means values need checking here.
  const { values } = parseArgs({
    args,
    options: {
      message: { type: 'string', short: 'm' },
      skipPrompt: { type: 'boolean', short: 's' },
      major: { type: 'string', multiple: true },
      minor: { type: 'string', multiple: true },
      patch: { type: 'string', multiple: true },
    },
    allowPositionals: true,
    strict: false,
  });

  return {
    message: stringValues('message', values.message).at(-1) ?? '',
    skipPrompt: booleanValue('skipPrompt', values.skipPrompt),
    major: stringValues('major', values.major),
    minor: stringValues('minor', values.minor),
    patch: stringValues('patch', values.patch),
  };
}
