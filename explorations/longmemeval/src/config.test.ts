import { describe, expect, it } from 'vitest';
import { getMemoryOptions, isValidMemoryConfig, resolveConfigAlias } from './config';

describe('getMemoryOptions', () => {
  it('returns the memory options for each base config', () => {
    const semanticRecall = getMemoryOptions('semantic-recall');
    expect(semanticRecall.type).toBe('semantic-recall');
    expect(semanticRecall.options.lastMessages).toBe(10);
    expect(semanticRecall.options.semanticRecall).toEqual({ topK: 10, messageRange: 2, scope: 'resource' });
    expect(semanticRecall.options.workingMemory).toEqual({ enabled: false });

    const workingMemory = getMemoryOptions('working-memory');
    expect(workingMemory.type).toBe('working-memory');
    expect(workingMemory.options.semanticRecall).toBe(false);
    expect(workingMemory.options.workingMemory).toMatchObject({ enabled: true, scope: 'resource' });

    const combined = getMemoryOptions('combined');
    expect(combined.type).toBe('combined');
    expect(combined.options.semanticRecall).toBeTruthy();
    expect(combined.options.workingMemory).toMatchObject({ enabled: true });
  });

  it('throws for an unknown config', () => {
    expect(() => getMemoryOptions('invalid')).toThrow('Unknown memory config: invalid');
    expect(isValidMemoryConfig('invalid')).toBe(false);
  });

  it('resolves aliases to their config', () => {
    expect(resolveConfigAlias('semantic')).toBe('semantic-recall');
    expect(resolveConfigAlias('working')).toBe('working-memory');
    expect(resolveConfigAlias('om')).toBe('observational-memory');
  });
});
