import { compareModelVersions, compareNewestModels, modelFamilyKey } from '@mastra/core/llm/model-order';
import type { ModelPickerFeatured, ModelPickerModel, ModelPickerProvider } from './model-picker-types';
import { formatProviderName } from '@/utils/model';

/**
 * Each lab's headline families, in the order people reach for them; the picker lists the newest version of each, labs
 * in this order. Patterns match a model's id without its lab, `.` read as `-` and any date suffix dropped.
 */
export const FEATURED_MODELS: ModelPickerFeatured = {
  anthropic: [/^claude-opus-[\d-]+$/, /^claude-fable-[\d-]+$/, /^claude-sonnet-[\d-]+$/, /^claude-haiku-[\d-]+$/],
  openai: [/^gpt-[\d-]+-astra$/, /^gpt-[\d-]+-sol$/, /^gpt-[\d-]+-luna$/, /^gpt-[\d-]+-terra$/],
  google: [/^gemini-[\d-]+-neon$/, /^gemini-[\d-]+-flash$/, /^gemini-[\d-]+-hydrogen$/],
  xai: [/^grok-[\d-]+$/],
  deepseek: [/^deepseek-v[\d-]+-flash$/, /^deepseek-v[\d-]+-pro$/],
  moonshotai: [/^kimi-k[\d-]+(-pro)?$/],
  qwen: [/^qwen[\d-]+-max$/, /^qwen[\d-]+-flash$/],
  zai: [/^glm-[\d-]+$/, /^glm-[\d-]+-flash$/],
  mistral: [/^mistral-large-[\d-]+$/, /^mistral-medium-[\d-]+$/],
};

/** Routers spell some labs their own way. */
const LAB_ALIASES: Record<string, string> = {
  'x-ai': 'xai',
  'meta-llama': 'meta',
  mistralai: 'mistral',
  'z-ai': 'zai',
  'openai-codex': 'openai',
};

/** The lab behind a bare model id, for providers that resell several labs without a prefix (GitHub Copilot). */
const LAB_BY_NAME: [RegExp, string][] = [
  [/^claude-/, 'anthropic'],
  [/^(gpt-|o\d|codex-)/, 'openai'],
  [/^gemini-/, 'google'],
  [/^grok-/, 'xai'],
  [/^deepseek-/, 'deepseek'],
  [/^kimi-/, 'moonshotai'],
  [/^qwen/, 'qwen'],
  [/^glm-/, 'zai'],
  [/^(mistral|magistral|codestral|devstral)-/, 'mistral'],
];

/** A `~lab/family-latest` alias: it follows its family's newest version. */
export const isModelAlias = (modelId: string) => /(^|\/)~/.test(modelId);

/** What a model is saved and called as, the lab included: `openai/gpt-5-mini`. Without the alias `~`. */
export function modelPath(providerId: string, modelId: string) {
  const path = modelId.includes('/') ? modelId : `${providerId}/${modelId}`;
  return path.replace(/(^|\/)~/g, '$1');
}

/** The lab that made a model: the id's prefix on a router (`openai/gpt-5`), else its name, else the provider. */
export function modelLab(providerId: string, modelId: string) {
  const slash = modelId.indexOf('/');
  const lab = slash > 0 ? modelId.slice(0, slash).replace(/^~/, '') : undefined;
  if (lab) return LAB_ALIASES[lab] ?? lab;
  const named = LAB_BY_NAME.find(([pattern]) => pattern.test(modelId.toLowerCase()))?.[1];
  return named ?? LAB_ALIASES[providerId] ?? providerId;
}

export const labName = (lab: string) => formatProviderName(lab);

export interface ModelPickerEntry {
  model: ModelPickerModel;
  lab: string;
}

export interface ModelPickerLab {
  id: string;
  name: string;
  entries: ModelPickerEntry[];
}

export const byNewest = (a: ModelPickerEntry, b: ModelPickerEntry) => compareNewestModels(a.model, b.model);

const isDated = (entry: ModelPickerEntry) => Number.isFinite(Date.parse(entry.model.releaseDate ?? ''));

/**
 * The newest of one family's models, given newest first. Dates decide between dated models. An undated one is newest
 * only when its version is higher: a model that came out after the host's catalog was built has no date yet.
 */
function newestInFamily(family: ModelPickerEntry[]): ModelPickerEntry | undefined {
  const dated = family.find(isDated);
  const [undated] = family
    .filter(entry => !isDated(entry))
    .sort((a, b) => compareModelVersions(a.model.id, b.model.id));
  if (!dated || !undated) return dated ?? undated;
  return compareModelVersions(undated.model.id, dated.model.id) < 0 ? undated : dated;
}

/** Entries by lab, each newest first: featured labs in their order, then the rest by size and name. */
export function groupByLab(entries: ModelPickerEntry[], featured: ModelPickerFeatured): ModelPickerLab[] {
  const byLab = new Map<string, ModelPickerEntry[]>();
  for (const entry of entries) {
    const bucket = byLab.get(entry.lab);
    if (bucket) bucket.push(entry);
    else byLab.set(entry.lab, [entry]);
  }
  const order = Object.keys(featured);
  const rank = (lab: string) => (order.includes(lab) ? order.indexOf(lab) : order.length);
  return [...byLab]
    .map(([id, list]) => ({ id, name: labName(id), entries: list.toSorted(byNewest) }))
    .sort((a, b) => rank(a.id) - rank(b.id) || b.entries.length - a.entries.length || a.name.localeCompare(b.name));
}

/** How many of a featured lab's newest models stand in when none of its headline families is served. */
const FALLBACK_FEATURED_COUNT = 3;

/**
 * A lab's featured models: the newest of each headline family, in the family order. A featured lab with none of its
 * families on offer shows its newest few instead, so it doesn't drop out of the list. `lab.entries` is newest first.
 */
export function featuredEntries(lab: ModelPickerLab, featured: ModelPickerFeatured): ModelPickerEntry[] {
  const families = featured[lab.id];
  if (!families) return [];
  const models = lab.entries.filter(entry => !isModelAlias(entry.model.id));
  const picks: ModelPickerEntry[] = [];
  for (const family of families) {
    const newest = newestInFamily(
      models.filter(entry => {
        // A host's `g` or `y` pattern keeps its place between tests: each test starts from the top.
        family.lastIndex = 0;
        return family.test(modelFamilyKey(entry.model.id));
      }),
    );
    if (newest && !picks.includes(newest)) picks.push(newest);
  }
  return picks.length ? picks : models.slice(0, FALLBACK_FEATURED_COUNT);
}

export const GATEWAY_PROVIDER_ID = 'mastra';

/** Mastra Gateway first, connected or not, then the providers with a key, then the rest. */
export const providerMenuOrder = (providers: ModelPickerProvider[]) =>
  providers.toSorted(
    (a, b) =>
      Number(b.id === GATEWAY_PROVIDER_ID) - Number(a.id === GATEWAY_PROVIDER_ID) ||
      Number(b.connected !== false) - Number(a.connected !== false),
  );
