import { describe, expect, it } from 'vitest';

import { isModelPackId, legacyModelPackSet, parseStoredModelSelection, resolveModelSelection } from './model-packs.js';
import type { ModelPackSet } from './model-packs.js';

describe('parseStoredModelSelection', () => {
  it('accepts the stored shapes and rejects anything else', () => {
    expect(parseStoredModelSelection({ kind: 'pack', packId: 'cheap' })).toEqual({ kind: 'pack', packId: 'cheap' });
    expect(parseStoredModelSelection({ kind: 'default' })).toEqual({ kind: 'default' });
    expect(parseStoredModelSelection({ kind: 'model' })).toEqual({ kind: 'model' });
    expect(parseStoredModelSelection('cheap')).toBeUndefined();
    expect(parseStoredModelSelection({ kind: 'pack' })).toBeUndefined();
    expect(parseStoredModelSelection(undefined)).toBeUndefined();
  });
});

describe('legacyModelPackSet', () => {
  it('turns a legacy default model into a single Default pack', () => {
    expect(legacyModelPackSet('anthropic/claude-opus-5.5', 'high')).toEqual({
      modelPacks: [
        { id: 'default', name: 'Default', models: [{ modelId: 'anthropic/claude-opus-5.5', thinkingLevel: 'high' }] },
      ],
      defaultModelPackId: 'default',
    });
    expect(legacyModelPackSet(null, 'high')).toEqual({ modelPacks: [], defaultModelPackId: null });
  });
});

describe('resolveModelSelection', () => {
  const strong = {
    id: 'strong',
    name: 'Strong',
    models: [{ modelId: 'anthropic/claude-opus-5.5', thinkingLevel: 'high' as const }],
  };
  const cheap = {
    id: 'cheap',
    name: 'Cheap',
    models: [{ modelId: 'deepseek/deepseek-flash', thinkingLevel: 'low' as const }],
  };
  const set: ModelPackSet = { modelPacks: [strong, cheap], defaultModelPackId: 'strong' };

  it('follows the phase pack while nobody picked a model or a pack', () => {
    expect(resolveModelSelection(set, { kind: 'default' }, undefined, 'cheap')).toBe(cheap);
    expect(resolveModelSelection(set, undefined, 'anthropic/claude-opus-5.5', 'cheap')).toBe(cheap);
  });

  it('keeps the pack or the model a person picked over the phase pack', () => {
    expect(resolveModelSelection(set, { kind: 'pack', packId: 'strong' }, undefined, 'cheap')).toBe(strong);
    expect(resolveModelSelection(set, { kind: 'model' }, undefined, 'cheap')).toBeUndefined();
  });

  it('falls back to the default pack when the phase pack is gone', () => {
    expect(resolveModelSelection(set, { kind: 'default' }, undefined, 'deleted')).toBe(strong);
    expect(resolveModelSelection(set, { kind: 'pack', packId: 'deleted' }, undefined, 'cheap')).toBe(cheap);
  });

  it('routes on the default pack when the phase names none', () => {
    expect(resolveModelSelection(set, { kind: 'default' }, undefined)).toBe(strong);
    expect(resolveModelSelection(set, undefined, 'openai/gpt-5.6-sol')).toBeUndefined();
  });
});

describe('isModelPackId', () => {
  it('accepts the ids packs are stored under and nothing else', () => {
    expect(isModelPackId('default')).toBe(true);
    expect(isModelPackId('5b1f6f0e-6f0c-4f55-9d3b-0c8a5f1f2a11')).toBe(true);
    expect(isModelPackId('')).toBe(false);
    expect(isModelPackId('two words')).toBe(false);
    expect(isModelPackId('x'.repeat(65))).toBe(false);
    expect(isModelPackId(7)).toBe(false);
  });
});
