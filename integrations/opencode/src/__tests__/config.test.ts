import { readFileSync } from 'node:fs';
import { OBSERVATIONAL_MEMORY_DEFAULTS } from '@mastra/memory/processors';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { describeOptionsError, parseOptions, PRESET } from '../config.js';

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

  it.each([0, 1, 1.5])('rejects %s, which is neither a ratio below 1 nor a token count', value => {
    expect(() => parseOptions({ observation: { messageTokens: value } })).toThrow();
  });
});

// The plugin cannot depend on @mastra/code-sdk at run time, so it copies these values, and leaves
// out those equal to the engine's defaults.
it('copies the values it shares with Mastra Code unchanged', () => {
  const source = (path: string) =>
    readFileSync(new URL(`../../../../mastracode/sdk/src/${path}`, import.meta.url), 'utf8');
  const memory = source('agents/memory.ts');
  const read = (text: string, pattern: RegExp): unknown => {
    const [, value, divisor] = text.match(pattern) ?? [];
    if (value === undefined || !/^[\d_.]+$|^true$|^false$/.test(value)) return value;
    return divisor === undefined ? JSON.parse(value.replaceAll('_', '')) : Number(value) / Number(divisor);
  };
  expect({
    liveDateHints: read(memory, /liveDateHints: (true|false)/),
    activateOnProviderChange: read(memory, /activateOnProviderChange: (true|false)/),
    observeReasoning: read(memory, /observeReasoning: (true|false)/),
    bufferTokens: read(memory, /bufferTokens: isResourceScope \? false : (\d+) \/ (\d+)/),
    bufferActivation: read(memory, /bufferActivation: isResourceScope \? undefined : ([\d_]+),/),
    previousObserverTokens: read(memory, /observerPreviousObservationTokens = ([\d_]+);/),
    reflectionBufferActivation: read(memory, /bufferActivation: isResourceScope \? undefined : (\d+) \/ (\d+)/),
    blockAfter: read(memory, /observation: \{[^}]*?blockAfter: ([\d.]+)/),
    reflectionBlockAfter: read(memory, /reflection: \{[^}]*?blockAfter: ([\d.]+)/),
    anthropicTtl: read(source('providers/anthropic-prompt-cache.ts'), /ANTHROPIC_PROMPT_CACHE_TTL = '([^']+)'/),
  }).toEqual({
    liveDateHints: PRESET.liveDateHints,
    activateOnProviderChange: PRESET.activateOnProviderChange,
    observeReasoning: PRESET.observation.observeReasoning,
    bufferTokens: OBSERVATIONAL_MEMORY_DEFAULTS.observation.bufferTokens,
    bufferActivation: PRESET.observation.bufferActivation,
    previousObserverTokens: PRESET.observation.previousObserverTokens,
    reflectionBufferActivation: OBSERVATIONAL_MEMORY_DEFAULTS.reflection.bufferActivation,
    blockAfter: PRESET.observation.blockAfter,
    reflectionBlockAfter: PRESET.reflection.blockAfter,
    anthropicTtl: PRESET.activateAfterIdle.anthropic,
  });
});
