import { createRequire } from 'node:module';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('getGoogleVertexModelCatalog', () => {
  beforeEach(() => fetchMock.mockReset());

  afterEach(async () => {
    const { clearGoogleVertexCatalogCache } = await import('../google-vertex.js');
    clearGoogleVertexCatalogCache();
    vi.resetModules();
  });

  it('fetches sorted google-vertex model ids from models.dev and caches them', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        'google-vertex': {
          models: {
            'gemini-3.8-pro': {},
            'gemini-3.8-flash': {},
          },
        },
      }),
    );

    const { getGoogleVertexModelCatalog } = await import('../google-vertex.js');
    await expect(getGoogleVertexModelCatalog()).resolves.toEqual([
      { id: 'gemini-3.8-flash' },
      { id: 'gemini-3.8-pro' },
    ]);
    await getGoogleVertexModelCatalog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses a stable fallback when models.dev is unavailable', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));

    const { getGoogleVertexModelCatalog } = await import('../google-vertex.js');
    await expect(getGoogleVertexModelCatalog()).resolves.toContainEqual({ id: 'gemini-3.8-flash' });
  });

  it('uses the fallback when models.dev returns no Vertex models', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ 'google-vertex': { models: {} } }));

    const { getGoogleVertexModelCatalog } = await import('../google-vertex.js');
    await expect(getGoogleVertexModelCatalog()).resolves.toContainEqual({ id: 'gemini-3.8-flash' });
  });
});

describe('GoogleVertexGateway', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    process.env.GOOGLE_VERTEX_PROJECT = 'test-project';
    process.env.GOOGLE_VERTEX_LOCATION = 'us-central1';
  });

  afterEach(async () => {
    const { clearGoogleVertexCatalogCache } = await import('../google-vertex.js');
    clearGoogleVertexCatalogCache();
    vi.resetModules();
  });

  it('advertises Vertex models as authenticated when ADC configuration is present', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ 'google-vertex': { models: { 'gemini-3.8-flash': {} } } }));

    const { createGoogleVertexGateway } = await import('../google-vertex-gateway.js');
    const gateway = createGoogleVertexGateway();

    expect(gateway.shouldEnable()).toBe(true);
    expect(
      gateway.resolveAuth({
        gatewayId: 'google-vertex',
        providerId: 'google-vertex',
        modelId: 'gemini-3.8-flash',
        routerId: 'google-vertex/gemini-3.8-flash',
      }),
    ).toMatchObject({ source: 'gateway' });
    await expect(gateway.fetchProviders()).resolves.toMatchObject({
      'google-vertex': {
        gateway: 'google-vertex',
        models: ['gemini-3.8-flash'],
      },
    });
  });

  it.each([
    [
      'claude-sonnet-4-6@default',
      'vertex.anthropic.messages',
      '/publishers/anthropic/models/claude-sonnet-4-6@default:rawPredict',
    ],
    ['gemini-3.8-flash', 'google.vertex.chat', '/publishers/google/models/gemini-3.8-flash:generateContent'],
  ])('calls the endpoint that serves %s (#34235)', async (modelId, provider, path) => {
    // The auth library is a dependency of the Vertex package, not of this one.
    const vertexPackage = createRequire(import.meta.url).resolve('@ai-sdk/google-vertex');
    const { GoogleAuth } = createRequire(vertexPackage)('google-auth-library');
    const getClient = vi
      .spyOn(GoogleAuth.prototype, 'getClient')
      .mockResolvedValue({ getAccessToken: async () => ({ token: 'test-token' }) } as any);
    fetchMock.mockResolvedValue(jsonResponse({}, 400));

    const { createGoogleVertexGateway } = await import('../google-vertex-gateway.js');
    const model = createGoogleVertexGateway().resolveLanguageModel({
      modelId,
      providerId: 'google-vertex',
      apiKey: '',
      headers: { 'x-test': 'kept' },
    }) as any;
    await model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }).catch(() => {});
    getClient.mockRestore();

    expect(model.provider).toBe(provider);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/projects/test-project/locations/us-central1' + path);
    expect(new Headers(init.headers).get('x-test')).toBe('kept');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-token');
  });
});
