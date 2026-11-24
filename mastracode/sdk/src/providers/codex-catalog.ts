import type { CodexBearer } from './openai-codex.js';

/** Where the Codex backend lists, per signed-in account, the models and speed tiers it serves. */
export const CODEX_CATALOG_URL = 'https://chatgpt.com/backend-api/codex/models';

/**
 * The catalog only lists the models and tiers a client of that version is allowed to see: an old version gets one
 * model, a middle one gets models without Ultrafast, with no error. Raise this when OpenAI starts gating on newer clients.
 */
export const CODEX_CATALOG_CLIENT_VERSION = '0.200.0';

const CACHE_MS = 10 * 60 * 1000;
const REQUEST_MS = 8_000;

/** Service tier ids each model slug advertises, e.g. `gpt-6.2-sol` -> `priority`, `ultrafast`. */
export type CodexSpeedTiers = ReadonlyMap<string, ReadonlySet<string>>;

const cache = new Map<string, { at: number; tiers: CodexSpeedTiers }>();
const inFlight = new Map<string, Promise<CodexSpeedTiers | undefined>>();

/** The model slugs whose advertised tiers include Ultrafast. */
export function ultrafastModelsOf(tiers: CodexSpeedTiers | undefined): ReadonlySet<string> {
  return new Set([...(tiers ?? [])].filter(([, ids]) => ids.has('ultrafast')).map(([slug]) => slug));
}

export function resetCodexSpeedTiersCache(): void {
  cache.clear();
  inFlight.clear();
}

function parseCatalog(body: unknown): CodexSpeedTiers | undefined {
  const models = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return undefined;
  const tiers = new Map<string, ReadonlySet<string>>();
  for (const model of models as Array<{ slug?: unknown; service_tiers?: unknown }>) {
    if (typeof model?.slug !== 'string') continue;
    const ids = Array.isArray(model.service_tiers)
      ? model.service_tiers.flatMap((tier: { id?: unknown }) => (typeof tier?.id === 'string' ? [tier.id] : []))
      : [];
    tiers.set(model.slug, new Set(ids));
  }
  return tiers;
}

async function fetchCatalog(options: {
  bearer: () => Promise<CodexBearer>;
  catalogUrl: string;
  clientVersion: string;
}): Promise<CodexSpeedTiers | undefined> {
  try {
    const { accessToken, accountId } = await options.bearer();
    const url = new URL(options.catalogUrl);
    url.searchParams.set('client_version', options.clientVersion);
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(accountId ? { 'ChatGPT-Account-ID': accountId } : {}),
        originator: 'mastracode',
        'User-Agent': 'mastracode',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) return undefined;
    return parseCatalog(await response.json());
  } catch {
    return undefined;
  }
}

/**
 * Reads which speed tiers each model advertises to the signed-in Codex account. Answers `undefined` when the catalog
 * cannot be read (not signed in, expired, offline, unexpected body), so callers never guess a tier. A readable catalog
 * is kept for ten minutes per account; a failure is not kept.
 */
export async function readCodexSpeedTiers(options: {
  bearer: () => Promise<CodexBearer>;
  catalogUrl?: string;
  clientVersion?: string;
  /**
   * Stop waiting after this long and answer `undefined`. The request itself keeps going, so a slow catalog that does
   * answer is still kept for the next caller. A picker uses this so opening it never waits on the network.
   */
  waitMs?: number;
}): Promise<CodexSpeedTiers | undefined> {
  const read = readCodexSpeedTiersUnbounded(options);
  if (options.waitMs === undefined) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), options.waitMs);
  });
  try {
    return await Promise.race([read, gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}

async function readCodexSpeedTiersUnbounded(options: {
  bearer: () => Promise<CodexBearer>;
  catalogUrl?: string;
  clientVersion?: string;
}): Promise<CodexSpeedTiers | undefined> {
  const catalogUrl = options.catalogUrl ?? process.env.MASTRACODE_CODEX_CATALOG_URL ?? CODEX_CATALOG_URL;
  let account: string | undefined;
  try {
    account = (await options.bearer()).accountId ?? '';
  } catch {
    return undefined;
  }
  const key = `${catalogUrl}|${account}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.tiers;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = fetchCatalog({
    bearer: options.bearer,
    catalogUrl,
    clientVersion: options.clientVersion ?? CODEX_CATALOG_CLIENT_VERSION,
  })
    .then(tiers => {
      if (tiers) cache.set(key, { at: Date.now(), tiers });
      return tiers;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}
