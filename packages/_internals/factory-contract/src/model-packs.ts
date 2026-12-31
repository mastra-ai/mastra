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

/**
 * What a session runs on: a pack, or one model. `modelId` and `thinkingLevel` are set when that model is the
 * one its board phase names, which the session follows without a person picking it.
 */
export type ResolvedModelSelection =
  | { kind: 'pack'; packId: string }
  | { kind: 'model'; modelId?: string; thinkingLevel?: ModelThinkingLevel };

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
 * What a board phase runs Factory's code agent on: one of the Factory's packs, or a single model,
 * the same choice a person makes in a session. Omitted, the phase runs on the default pack.
 */
export const phaseModelSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pack'), packId: z.string().regex(MODEL_PACK_ID_PATTERN) }).strict(),
  z.object({ kind: z.literal('model'), modelId: modelIdSchema, thinkingLevel: z.enum(MODEL_THINKING_LEVELS) }).strict(),
]);

export type PhaseModel = z.infer<typeof phaseModelSchema>;

/** The models a session routes on: a pack's, in fallback order, or a single model. */
export type ModelRoute = { kind: 'pack'; pack: ModelPack } | { kind: 'model'; model: ModelPackModel };

/**
 * What a session runs on while nobody picked for it: its board phase's pack or model, else the
 * default pack. A phase pack that left the set counts as none.
 */
export function followedModelRoute(set: ModelPackSet, phaseModel?: PhaseModel): ModelRoute | undefined {
  if (phaseModel?.kind === 'model') {
    return { kind: 'model', model: { modelId: phaseModel.modelId, thinkingLevel: phaseModel.thinkingLevel } };
  }
  const phasePack = phaseModel && set.modelPacks.find(pack => pack.id === phaseModel.packId);
  const pack = phasePack ?? defaultModelPack(set);
  return pack ? { kind: 'pack', pack } : undefined;
}

/**
 * What a session routes on, or none when it runs the model a person picked in it. A pack or a model
 * a person picked wins over `phaseModel`, the choice of the board phase the session works.
 */
export function resolveModelSelection(
  set: ModelPackSet,
  stored: StoredModelSelection | undefined,
  sessionModelId: string | undefined,
  phaseModel?: PhaseModel,
): ModelRoute | undefined {
  const followed = followedModelRoute(set, phaseModel);
  // A session nobody stamped yet follows only while it still sits on the default pack's first model.
  if (!stored) return defaultModelPack(set)?.models[0]?.modelId === sessionModelId ? followed : undefined;
  if (stored.kind === 'model') return undefined;
  if (stored.kind === 'default') return followed;
  const pack = set.modelPacks.find(candidate => candidate.id === stored.packId);
  return pack ? { kind: 'pack', pack } : followed;
}

export function modelRouteModels(route: ModelRoute | undefined): ModelPackModel[] {
  if (!route) return [];
  return route.kind === 'pack' ? route.pack.models : [route.model];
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
