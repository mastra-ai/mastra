/**
 * Onboarding "packs" — predefined model configurations for each mode.
 *
 * Each pack assigns a default model to the build, plan, and fast modes,
 * plus an OM (observational memory) model.
 */
import { resolveAutoModelId } from '@mastra/memory';
import { DEFAULT_OM_MODEL_ID } from '../constants.js';
import { BUILTIN_MODEL_PACKS } from './builtin-model-packs.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ModePack {
  id: string;
  name: string;
  description: string;
  models: {
    build: string;
    plan: string;
    fast: string;
    /**
     * Optional observational-memory model for both roles while the pack is
     * active: a concrete model ID (with the pack fallback chain), `'auto'`, or
     * unset to follow the per-role `/om` settings.
     */
    memory?: string;
  };
}

export interface OMPack {
  id: string;
  name: string;
  description: string;
  modelId: string;
}

interface BuiltinOMPack {
  id: string;
  providerId: string;
  name: string;
  modelId: string;
  description: (access: Exclude<ProviderAccessLevel, false>) => string;
}

/** How a provider is accessed: OAuth subscription, API key, or not at all. */
export type ProviderAccessLevel = 'oauth' | 'apikey' | false;

/** Which providers the user has access to and how. */
export interface ProviderAccess {
  anthropic: ProviderAccessLevel;
  openai: ProviderAccessLevel;
  cerebras: ProviderAccessLevel;
  google: ProviderAccessLevel;
  deepseek: ProviderAccessLevel;
  'github-copilot': ProviderAccessLevel;
  [provider: string]: ProviderAccessLevel;
}

// ---------------------------------------------------------------------------
// Mode Packs
// ---------------------------------------------------------------------------

interface BuiltinModePack extends Omit<ModePack, 'description'> {
  providerId: string;
  description: (access: Exclude<ProviderAccessLevel, false>) => string;
}

const BUILTIN_MODE_PACKS: BuiltinModePack[] = [
  {
    id: 'anthropic',
    providerId: 'anthropic',
    name: 'Anthropic',
    description: access =>
      access === 'oauth' ? 'Available models via Max subscription' : 'All Anthropic models via API key',
    models: {
      build: BUILTIN_MODEL_PACKS['anthropic'].build,
      plan: BUILTIN_MODEL_PACKS['anthropic'].plan,
      fast: BUILTIN_MODEL_PACKS['anthropic'].fast,
    },
  },
  {
    id: 'openai',
    providerId: 'openai',
    name: 'OpenAI',
    description: access =>
      access === 'oauth' ? 'Available models via Codex subscription' : 'All OpenAI models via API key',
    models: {
      build: BUILTIN_MODEL_PACKS['openai'].build,
      plan: BUILTIN_MODEL_PACKS['openai'].plan,
      fast: BUILTIN_MODEL_PACKS['openai'].fast,
    },
  },
  {
    id: 'github-copilot',
    providerId: 'github-copilot',
    name: 'GitHub Copilot',
    description: () => 'GitHub Copilot subscription',
    models: {
      build: BUILTIN_MODEL_PACKS['github-copilot'].build,
      plan: BUILTIN_MODEL_PACKS['github-copilot'].plan,
      fast: BUILTIN_MODEL_PACKS['github-copilot'].fast,
    },
  },
];

export function getBuiltinModePack(packId: string): (ModePack & { providerId: string }) | undefined {
  const pack = BUILTIN_MODE_PACKS.find(item => item.id === packId);
  if (!pack) return undefined;
  return {
    id: pack.id,
    providerId: pack.providerId,
    name: pack.name,
    description: pack.description('apikey'),
    models: { ...pack.models },
  };
}

/**
 * All builtin mode packs regardless of provider access (descriptions use the
 * apikey variant). For resolution-time lookups — fallback chains must resolve
 * even when an access probe is stale; actual auth failures surface through
 * the provider call itself.
 */
export function listBuiltinModePacks(): ModePack[] {
  return BUILTIN_MODE_PACKS.map(pack => ({
    id: pack.id,
    name: pack.name,
    description: pack.description('apikey'),
    models: { ...pack.models },
  }));
}

/** A pack id is known when it is a builtin mode pack or a saved custom pack. */
export function isKnownModePackId(packId: string, savedCustomPacks: Array<{ name: string }> = []): boolean {
  if (BUILTIN_MODE_PACKS.some(pack => pack.id === packId)) return true;
  if (!packId.startsWith('custom:')) return false;
  // Settings files are user-editable: a malformed entry (null, or an element
  // without `name`) would throw on `pack.name` and the loader's catch-all would
  // replace the whole saved settings object with defaults. An unusable entry is
  // simply not a known pack id.
  return savedCustomPacks.some(pack => typeof pack?.name === 'string' && `custom:${pack.name}` === packId);
}

/**
 * Drop pack-fallback entries whose source or target pack no longer exists
 * (e.g. a deleted custom pack). Shape validation happens before this; here we
 * only prune dangling references, with the same tolerance the rest of settings
 * parsing uses.
 */
export function pruneUnknownModePackFallbacks(
  fallbacks: Record<string, string>,
  savedCustomPacks: Array<{ name: string }> = [],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [packId, fallbackId] of Object.entries(fallbacks)) {
    if (isKnownModePackId(packId, savedCustomPacks) && isKnownModePackId(fallbackId, savedCustomPacks)) {
      result[packId] = fallbackId;
    }
  }
  return result;
}

/** Drop preferred-account bindings for missing packs or models no longer used by that pack. */
export function pruneUnknownPackAccountPreferences(
  preferences: Record<string, Record<string, string>>,
  savedCustomPacks: Array<{ name: string; models: Record<string, string> }> = [],
  modePackOverrides: Record<string, Record<string, string>> = {},
): Record<string, Record<string, string>> {
  const packModels = new Map<string, Set<string>>();
  for (const pack of listBuiltinModePacks()) {
    packModels.set(pack.id, new Set(Object.values({ ...pack.models, ...modePackOverrides[pack.id] })));
  }
  for (const pack of savedCustomPacks) {
    // Settings files are user-editable: a malformed entry without `models`
    // would otherwise throw here, and the loader's catch-all would replace the
    // whole saved settings object with defaults. Treat it as having no models.
    const models = pack?.models && typeof pack.models === 'object' ? pack.models : {};
    packModels.set(`custom:${pack.name}`, new Set(Object.values(models)));
  }

  const result: Record<string, Record<string, string>> = {};
  for (const [packId, modelPreferences] of Object.entries(preferences)) {
    const models = packModels.get(packId);
    if (!models) continue;
    const validEntries = Object.entries(modelPreferences).filter(([modelId]) => models.has(modelId));
    if (validEntries.length > 0) result[packId] = Object.fromEntries(validEntries);
  }
  return result;
}

/**
 * Walk `settings.models.packFallbacks` from `startPackId`, returning the pack
 * ids in cascade order starting with the pack itself. Cycles are allowed but
 * the cascade gets exactly one revisit total (Q15: "full circle then one
 * revisit then surface"): the walk stops when the next link would add a pack
 * already in the chain after the revisit was consumed, or when a link
 * dangles at an unknown pack. An A⇄B cycle therefore yields [A, B, A#2] and
 * stops. This cap is the cycle handling for both the fallback model chain
 * (request time) and the /models picker's chain display.
 */
export function resolveModePackFallbackChain(
  fallbacks: Record<string, string>,
  startPackId: string,
  savedCustomPacks: Array<{ name: string }> = [],
): string[] {
  const chain = [startPackId];
  let revisitUsed = false;
  let current = startPackId;
  while (true) {
    const next = fallbacks[current];
    if (!next || !isKnownModePackId(next, savedCustomPacks)) break;
    if (chain.includes(next)) {
      if (revisitUsed) break;
      revisitUsed = true;
    }
    chain.push(next);
    current = next;
  }
  return chain;
}

/**
 * Build the list of available mode packs based on which providers the user
 * can actually reach (API key or OAuth login).
 *
 * @param savedCustomPacks  Previously saved custom packs from settings.json.
 *                          These are inserted before the "New Custom" option.
 */
export function getAvailableModePacks(
  access: ProviderAccess,
  savedCustomPacks: Array<{ name: string; models: Record<string, string> }> = [],
): ModePack[] {
  const packs: ModePack[] = BUILTIN_MODE_PACKS.flatMap(pack => {
    const providerAccess = access[pack.providerId];
    if (!providerAccess) return [];
    return [
      {
        id: pack.id,
        name: pack.name,
        description: pack.description(providerAccess),
        models: { ...pack.models },
      },
    ];
  });

  // Saved custom packs — inserted before the "New Custom" option
  for (const cp of savedCustomPacks) {
    packs.push({
      id: `custom:${cp.name}`,
      name: cp.name,
      description: 'Saved custom pack',
      models: {
        build: cp.models.build ?? '',
        plan: cp.models.plan ?? '',
        fast: cp.models.fast ?? '',
        ...(typeof cp.models.memory === 'string' && cp.models.memory.length > 0 ? { memory: cp.models.memory } : {}),
      },
    });
  }

  // New Custom — always available; user picks each model individually
  const hasCustom = savedCustomPacks.length > 0;
  packs.push({
    id: 'custom',
    name: hasCustom ? 'New Custom' : 'Custom',
    description: 'Choose a model for each mode',
    models: { build: '', plan: '', fast: '' },
  });

  return packs;
}

// ---------------------------------------------------------------------------
// OM Packs
// ---------------------------------------------------------------------------

const BUILTIN_OM_PACKS: BuiltinOMPack[] = [
  {
    id: 'gemini',
    providerId: 'google',
    name: 'Gemini Flash',
    modelId: BUILTIN_MODEL_PACKS.google.om,
    description: access => (access === 'oauth' ? 'Via Google OAuth' : 'Via Google API key'),
  },
  {
    id: 'anthropic',
    providerId: 'anthropic',
    name: 'Claude Haiku',
    modelId: BUILTIN_MODEL_PACKS.anthropic.om,
    description: access => (access === 'oauth' ? 'Via Max subscription' : 'Via Anthropic API key'),
  },
  {
    id: 'openai',
    providerId: 'openai',
    name: 'OpenAI Mini',
    modelId: BUILTIN_MODEL_PACKS.openai.om,
    description: access => (access === 'oauth' ? 'Via Codex subscription' : 'Via OpenAI API key'),
  },
  {
    id: 'deepseek',
    providerId: 'deepseek',
    name: 'DeepSeek',
    modelId: BUILTIN_MODEL_PACKS.deepseek.om,
    description: () => 'Via DeepSeek API key',
  },
];

function normalizeOMProviderId(providerId: string): string {
  return providerId === 'openai-codex' ? 'openai' : providerId;
}

/** A provider's low-cost OM pack, or a custom pack on `fallbackModelId` when it has none. */
export function resolveProviderOMDefault(providerId: string, fallbackModelId = DEFAULT_OM_MODEL_ID): OMPack {
  const normalizedProviderId = normalizeOMProviderId(providerId);
  const builtin = BUILTIN_OM_PACKS.find(pack => pack.providerId === normalizedProviderId);
  if (builtin) {
    return {
      id: builtin.id,
      name: builtin.name,
      description: builtin.description('apikey'),
      modelId: builtin.modelId,
    };
  }

  return {
    id: 'custom',
    name: 'Custom',
    description: 'Uses the selected provider model',
    modelId: fallbackModelId || DEFAULT_OM_MODEL_ID,
  };
}

/**
 * Mastra Code's overrides for `@mastra/memory`'s auto model table. Memory owns
 * provider selection; Mastra Code supplies the models from its built-in packs.
 */
export const MASTRACODE_AUTO_OM_MODELS: Readonly<Record<string, string>> = {
  anthropic: BUILTIN_MODEL_PACKS.anthropic.om,
  deepseek: BUILTIN_MODEL_PACKS.deepseek.om,
  google: DEFAULT_OM_MODEL_ID,
  openai: BUILTIN_MODEL_PACKS.openai.om,
};

const CUSTOM_PROVIDER_PREFIX = 'mastracode/';

/** The model ID Memory reports for a main-session model ID (without Mastra Code's custom-provider prefix). */
export function toMemoryModelId(modelId: string): string {
  return modelId.startsWith(CUSTOM_PROVIDER_PREFIX) ? modelId.slice(CUSTOM_PROVIDER_PREFIX.length) : modelId;
}

/**
 * Preview the concrete model Memory's `'auto'` resolves to for a main-session model ID.
 * Pass `canUseProvider` when credentials are not the server's environment (Factory), so
 * the preview matches what runs pick.
 */
export function resolveAutoOMModelId(
  currentModelId?: string,
  canUseProvider?: (providerId: string) => boolean,
): string {
  const options = { autoModels: MASTRACODE_AUTO_OM_MODELS, canUseProvider };
  if (!currentModelId) return resolveAutoModelId(undefined, options) ?? DEFAULT_OM_MODEL_ID;
  const memoryModelId = toMemoryModelId(currentModelId);
  const picked = resolveAutoModelId(memoryModelId, options);
  return !picked || picked === memoryModelId ? currentModelId : picked;
}

export function getAvailableOmPacks(access: ProviderAccess): OMPack[] {
  const packs = BUILTIN_OM_PACKS.flatMap(pack => {
    const providerAccess = access[pack.providerId];
    if (!providerAccess) return [];
    return [
      {
        id: pack.id,
        name: pack.name,
        description: pack.description(providerAccess),
        modelId: pack.modelId,
      },
    ];
  });

  // Custom — always available; user picks any model
  packs.push({
    id: 'custom',
    name: 'Custom',
    description: 'Choose any available model',
    modelId: '',
  });

  return packs;
}

/** Best reachable built-in OM pack: preferred provider, then OAuth, then built-in order. */
export function selectPreferredOMPack(access: ProviderAccess, preferredProviderId?: string): OMPack | undefined {
  const available = getAvailableOmPacks(access).filter(pack => pack.id !== 'custom');

  if (preferredProviderId) {
    const preferredPackId = resolveProviderOMDefault(preferredProviderId).id;
    const preferred = available.find(pack => pack.id === preferredPackId);
    if (preferred) return preferred;
  }

  const oauth = available.find(pack => {
    const definition = BUILTIN_OM_PACKS.find(candidate => candidate.id === pack.id);
    return definition ? access[definition.providerId] === 'oauth' : false;
  });
  return oauth ?? available[0];
}

// ---------------------------------------------------------------------------
// Current onboarding version — bump when adding new steps
// ---------------------------------------------------------------------------

export const ONBOARDING_VERSION = 1;
