// Browser-safe: part of @internal/factory-contract, which Factory's server and UIs share.
import { z } from 'zod';

/** Mirrors code-sdk's THINKING_LEVEL_VALUES; Factory's model-thinking-levels test keeps them equal. */
export const MODEL_THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ModelThinkingLevel = (typeof MODEL_THINKING_LEVELS)[number];

export const MODEL_PACK_MODELS_MAX = 4;
export const MODEL_PACKS_MAX = 8;
export const MODEL_PACK_NAME_MAX = 40;
export const FACTORY_MODEL_SELECTION_SETTING = 'factoryModelSelection';
export const MODEL_ID_PATTERN = /^[^\s/]+\/\S(?:.*\S)?$/;
export const MODEL_PACK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The shape of a pack id, as a pack set stores it and a board phase names it. */
export function isModelPackId(value: unknown): value is string {
  return typeof value === 'string' && MODEL_PACK_ID_PATTERN.test(value);
}

export const modelIdSchema = z
  .string()
  .trim()
  .max(256)
  .regex(MODEL_ID_PATTERN, 'Use a provider/model ID, e.g. "anthropic/claude-opus-5.5"');

export interface ModelPackModel {
  modelId: string;
  thinkingLevel: ModelThinkingLevel;
}

export interface ModelPack {
  id: string;
  name: string;
  models: ModelPackModel[];
}

export interface ModelPackSet {
  modelPacks: ModelPack[];
  defaultModelPackId: string | null;
}

export type ResolvedModelSelection = { kind: 'pack'; packId: string } | { kind: 'model' };

const defaultSelectionSchema = z.object({ kind: z.literal('default') });
const packSelectionSchema = z.object({ kind: z.literal('pack'), packId: z.string().min(1) });
const modelSelectionSchema = z.object({ kind: z.literal('model') });

const storedModelSelectionSchema = z.discriminatedUnion('kind', [
  defaultSelectionSchema,
  packSelectionSchema,
  modelSelectionSchema,
]);

export type StoredModelSelection = z.infer<typeof storedModelSelectionSchema>;

export const modelSelectionRequestSchema = z.discriminatedUnion('kind', [
  defaultSelectionSchema,
  packSelectionSchema,
  modelSelectionSchema.extend({ modelId: modelIdSchema, thinkingLevel: z.enum(MODEL_THINKING_LEVELS).optional() }),
]);

export type ModelSelectionRequest = z.infer<typeof modelSelectionRequestSchema>;

export const LEGACY_MODEL_PACK_ID = 'default';
const LEGACY_MODEL_PACK_NAME = 'Default';

export const EMPTY_MODEL_PACK_SET: ModelPackSet = { modelPacks: [], defaultModelPackId: null };

export function defaultModelPack(set: ModelPackSet): ModelPack | undefined {
  return set.modelPacks.find(pack => pack.id === set.defaultModelPackId);
}

export function parseStoredModelSelection(value: unknown): StoredModelSelection | undefined {
  const parsed = storedModelSelectionSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The pack a session runs on while nobody picked one for it: the pack its board phase names, else
 * the default one. A phase pack that left the set counts as none.
 */
export function followedModelPack(set: ModelPackSet, phasePackId?: string): ModelPack | undefined {
  const phasePack = phasePackId === undefined ? undefined : set.modelPacks.find(pack => pack.id === phasePackId);
  return phasePack ?? defaultModelPack(set);
}

/**
 * The pack a session routes on, or none when it runs a single model. A pack or a model a person
 * picked wins over `phasePackId`, the pack of the board phase the session works.
 */
export function resolveModelSelection(
  set: ModelPackSet,
  stored: StoredModelSelection | undefined,
  sessionModelId: string | undefined,
  phasePackId?: string,
): ModelPack | undefined {
  const followed = followedModelPack(set, phasePackId);
  // A session nobody stamped yet follows only while it still sits on the default pack's first model.
  if (!stored) return defaultModelPack(set)?.models[0]?.modelId === sessionModelId ? followed : undefined;
  if (stored.kind === 'model') return undefined;
  if (stored.kind === 'default') return followed;
  return set.modelPacks.find(pack => pack.id === stored.packId) ?? followed;
}

export function legacyModelPackSet(modelId: string | null, thinkingLevel: ModelThinkingLevel): ModelPackSet {
  if (!modelId) return { modelPacks: [], defaultModelPackId: null };
  return {
    modelPacks: [{ id: LEGACY_MODEL_PACK_ID, name: LEGACY_MODEL_PACK_NAME, models: [{ modelId, thinkingLevel }] }],
    defaultModelPackId: LEGACY_MODEL_PACK_ID,
  };
}

export function withDefaultModel(
  set: ModelPackSet,
  modelId: string,
  newPackThinkingLevel: ModelThinkingLevel,
): ModelPackSet {
  const pack = defaultModelPack(set);
  if (!pack) return legacyModelPackSet(modelId, newPackThinkingLevel);
  const [first, ...rest] = pack.models;
  const models = [
    { modelId, thinkingLevel: first?.thinkingLevel ?? newPackThinkingLevel },
    ...rest.filter(model => model.modelId !== modelId),
  ];
  return {
    ...set,
    modelPacks: set.modelPacks.map(candidate => (candidate.id === pack.id ? { ...pack, models } : candidate)),
  };
}
