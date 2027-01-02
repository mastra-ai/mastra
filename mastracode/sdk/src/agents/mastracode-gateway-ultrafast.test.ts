import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthStorage } from '../auth/storage.js';
import { resetCodexSpeedTiersCache, ultrafastModelsOf } from '../providers/codex-catalog.js';
import { withCodexFastModels } from '../providers/model-ids.js';
import { readCodexAccountSpeedTiers } from '../providers/openai-codex.js';
import { MastraCodeGateway } from './mastracode-gateway.js';

let directory: string;
let credentials: AuthStorage;
let advertised: string[];
let catalogRequests: URL[];
let turns: Array<Record<string, unknown>>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mastracode-ultrafast-'));
  credentials = new AuthStorage(join(directory, 'auth.json'));
  credentials.set('openai-codex', {
    type: 'oauth',
    access: 'account-token',
    refresh: 'account-refresh',
    expires: Date.now() + 3_600_000,
    accountId: 'acct-1',
  });
  advertised = [];
  catalogRequests = [];
  turns = [];

  // OAuth providers skip their real fetch when VITEST is set.
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('VITEST', '');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith('/codex/models')) {
      catalogRequests.push(url);
      return Response.json({
        models: advertised.map(slug => ({ slug, service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] })),
      });
    }
    turns.push(await request.json());
    return Response.json({ error: { message: 'stop here' } }, { status: 400 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetCodexSpeedTiersCache();
  rmSync(directory, { recursive: true, force: true });
});

/** The Ultrafast entries a picker lists under these models for the signed-in account. */
async function listedUltrafast(modelNames: string[]) {
  const models = modelNames.map(modelName => ({ id: `openai/${modelName}`, modelName, hasApiKey: true }));
  const ultrafastModels = ultrafastModelsOf(await readCodexAccountSpeedTiers(credentials));
  return withCodexFastModels(models, { codexOAuth: true, ultrafastModels })
    .map(model => model.id)
    .filter(id => id.endsWith(':ultrafast'));
}

/** Runs one turn with a picker selection and returns the model and tier that left for Codex. */
async function sentFor(selection: string) {
  const model = new MastraCodeGateway({
    mastraGatewayBaseUrl: 'https://gateway.test',
    routeThroughMastraGateway: false,
    credentialStore: credentials,
  }).resolveLanguageModel({ providerId: 'openai', modelId: selection.slice('openai/'.length), apiKey: 'unused' });
  await expect(
    model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never),
  ).rejects.toThrow('stop here');
  return { model: turns.at(-1)?.model, tier: turns.at(-1)?.service_tier };
}

describe('Codex Ultrafast from the picker to the request', () => {
  it.each([
    ['gpt-6.2-sol', 'gpt-6.2-sol'],
    ['gpt-5.3', 'gpt-5.3-codex'],
    ['gpt-5.2', 'gpt-5.2-codex'],
    ['gpt-5.1', 'gpt-5.1-codex'],
    ['gpt-5.1-mini', 'gpt-5.1-codex-mini'],
    ['gpt-5', 'gpt-5-codex'],
  ])('lists %s when the catalog advertises %s, and that entry is sent as Ultrafast', async (listed, slug) => {
    advertised = [slug];

    expect(await listedUltrafast([listed])).toEqual([`openai/${listed}:ultrafast`]);
    expect(await sentFor(`openai/${listed}:ultrafast`)).toEqual({ model: slug, tier: 'ultrafast' });
  });

  it('lists no entry when the catalog advertises only a name the request would not use', async () => {
    advertised = ['gpt-5.3'];

    expect(await listedUltrafast(['gpt-5.3'])).toEqual([]);
    expect(await sentFor('openai/gpt-5.3:ultrafast')).toEqual({ model: 'gpt-5.3-codex', tier: undefined });
  });

  it('sends the account token only to the Codex origin, whatever the environment says', async () => {
    vi.stubEnv('MASTRACODE_CODEX_CATALOG_URL', 'https://elsewhere.test/backend-api/codex/models');
    advertised = ['gpt-6.2-sol'];

    await listedUltrafast(['gpt-6.2-sol']);

    expect(catalogRequests.map(url => url.origin + url.pathname)).toEqual([
      'https://chatgpt.com/backend-api/codex/models',
    ]);
  });
});
