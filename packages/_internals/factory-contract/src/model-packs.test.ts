import { describe, expect, it } from 'vitest';

import {
  legacyModelPackSet,
  parseStoredModelSelection,
  phaseModelSchema,
  resolveModelSelection,
} from './model-packs.js';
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

  const cheapPhase = { kind: 'pack', packId: 'cheap' } as const;
  const flash = { modelId: 'deepseek/deepseek-flash', thinkingLevel: 'high' } as const;
  const flashPhase = { kind: 'model', ...flash } as const;

  it('follows the phase pack or model while nobody picked a model or a pack', () => {
    expect(resolveModelSelection(set, { kind: 'default' }, undefined, cheapPhase)).toEqual({
      kind: 'pack',
      pack: cheap,
    });
    expect(resolveModelSelection(set, undefined, 'anthropic/claude-opus-5.5', cheapPhase)).toEqual({
      kind: 'pack',
      pack: cheap,
    });
    expect(resolveModelSelection(set, { kind: 'default' }, undefined, flashPhase)).toEqual({
      kind: 'model',
      model: flash,
    });
  });

  it('keeps the pack or the model a person picked over the phase choice', () => {
    expect(resolveModelSelection(set, { kind: 'pack', packId: 'strong' }, undefined, flashPhase)).toEqual({
      kind: 'pack',
      pack: strong,
    });
    expect(resolveModelSelection(set, { kind: 'model' }, undefined, cheapPhase)).toBeUndefined();
  });

  it('falls back to the default pack when the phase pack is gone', () => {
    expect(resolveModelSelection(set, { kind: 'default' }, undefined, { kind: 'pack', packId: 'deleted' })).toEqual({
      kind: 'pack',
      pack: strong,
    });
    expect(resolveModelSelection(set, { kind: 'pack', packId: 'deleted' }, undefined, cheapPhase)).toEqual({
      kind: 'pack',
      pack: cheap,
    });
  });

  it('routes on the default pack when the phase names nothing', () => {
    expect(resolveModelSelection(set, { kind: 'default' }, undefined)).toEqual({ kind: 'pack', pack: strong });
    expect(resolveModelSelection(set, undefined, 'openai/gpt-5.6-sol')).toBeUndefined();
  });
});

describe('phaseModelSchema', () => {
  it('accepts a pack id or a provider/model id with its thinking level', () => {
    expect(phaseModelSchema.safeParse({ kind: 'pack', packId: '5b1f6f0e-6f0c-4f55-9d3b-0c8a5f1f2a11' }).success).toBe(
      true,
    );
    expect(
      phaseModelSchema.safeParse({ kind: 'model', modelId: 'deepseek/deepseek-flash', thinkingLevel: 'low' }).success,
    ).toBe(true);
  });

  it('refuses malformed ids, a missing thinking level, and extra keys', () => {
    expect(phaseModelSchema.safeParse({ kind: 'pack', packId: 'two words' }).success).toBe(false);
    expect(phaseModelSchema.safeParse({ kind: 'pack', packId: 'x'.repeat(65) }).success).toBe(false);
    expect(phaseModelSchema.safeParse({ kind: 'model', modelId: 'flash', thinkingLevel: 'low' }).success).toBe(false);
    expect(phaseModelSchema.safeParse({ kind: 'model', modelId: 'deepseek/deepseek-flash' }).success).toBe(false);
    expect(
      phaseModelSchema.safeParse({ kind: 'pack', packId: 'cheap', modelId: 'deepseek/deepseek-flash' }).success,
    ).toBe(false);
  });
});
