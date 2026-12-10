import { describe, expect, it } from 'vitest';
import { parseOptions } from './config.js';

describe('plugin options', () => {
  it('uses the coding-agent thresholds when opencode.json gives no options', () => {
    expect(parseOptions(undefined)).toEqual({
      enabled: true,
      observation: { messageTokens: 60_000 },
      reflection: { observationTokens: 40_000 },
    });
  });

  it('keeps the defaults of the section a user leaves out', () => {
    expect(parseOptions({ observation: { messageTokens: 30_000 } })).toEqual({
      enabled: true,
      observation: { messageTokens: 30_000 },
      reflection: { observationTokens: 40_000 },
    });
  });

  it('names a misspelled key instead of ignoring it', () => {
    expect(() => parseOptions({ observation: { messageToken: 30_000 } })).toThrow(/messageToken/);
  });

  it('rejects a threshold too small to observe anything useful', () => {
    expect(() => parseOptions({ reflection: { observationTokens: 10 } })).toThrow();
  });

  // The engine constructor throws when messageTokens is at or below the preset's absolute
  // bufferActivation of 2000, which would turn memory off for every session.
  it('rejects an observation threshold the engine would refuse', () => {
    expect(() => parseOptions({ observation: { messageTokens: 2_000 } })).toThrow();
    expect(parseOptions({ observation: { messageTokens: 5_000 } }).observation.messageTokens).toBe(5_000);
  });
});
