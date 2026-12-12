import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { describeOptionsError, parseOptions } from './config.js';

function messageFor(input: unknown): string {
  try {
    parseOptions(input);
  } catch (error) {
    if (error instanceof z.ZodError) return describeOptionsError(error);
    throw error;
  }
  throw new Error('The options parsed');
}

describe('invalid options message', () => {
  it('names the option and the bound the user crossed', () => {
    expect(messageFor({ observation: { messageTokens: 10 } })).toBe('observation.messageTokens must be at least 5,000');
    expect(messageFor({ reflection: { observationTokens: 2_000_000 } })).toBe(
      'reflection.observationTokens must be at most 1,000,000',
    );
  });

  it('names a misspelled or unknown option with its full path', () => {
    expect(messageFor({ foo: 1 })).toBe('Unknown option "foo"');
    expect(messageFor({ observation: { messageToken: 30_000 } })).toBe('Unknown option "observation.messageToken"');
  });

  it('says which type an option needs', () => {
    expect(messageFor({ observation: { messageTokens: '30000' } })).toBe('observation.messageTokens must be a number');
    expect(messageFor({ observation: { messageTokens: 30_000.5 } })).toBe(
      'observation.messageTokens must be a whole number',
    );
    expect(messageFor({ enabled: 'yes' })).toBe('enabled must be true or false');
    expect(messageFor('on')).toBe('The options must be an object');
  });

  it('joins several problems into one line', () => {
    expect(messageFor({ enabled: 'yes', foo: 1, bar: 2 })).toBe(
      'enabled must be true or false; Unknown option "foo"; Unknown option "bar"',
    );
  });
});

describe('plugin options', () => {
  // The engine throws when messageTokens is at or below the preset's bufferActivation of 2000.
  it('rejects an observation threshold the engine would refuse', () => {
    expect(() => parseOptions({ observation: { messageTokens: 2_000 } })).toThrow();
    expect(parseOptions({ observation: { messageTokens: 5_000 } }).observation.messageTokens).toBe(5_000);
  });
});
