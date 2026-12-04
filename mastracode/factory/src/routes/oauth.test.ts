import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_OAUTH_ACCOUNTS_PER_PROVIDER } from '@internal/factory-contract';
import { AuthStorage } from '@mastra/code-sdk/auth/storage';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mocks ────────────────────────────────────────────────────────────────
// Mock the SDK flow primitives at the module boundary; the routes' session
// bookkeeping, tenancy scoping, and rate limiting are what's under test.

const {
  startAnthropicLogin,
  completeAnthropicLogin,
  startCodexDeviceLogin,
  pollCodexDeviceLogin,
  startGitHubCopilotDeviceLogin,
  pollGitHubCopilotDeviceLogin,
} = vi.hoisted(() => ({
  startAnthropicLogin: vi.fn(),
  completeAnthropicLogin: vi.fn(),
  startCodexDeviceLogin: vi.fn(),
  pollCodexDeviceLogin: vi.fn(),
  startGitHubCopilotDeviceLogin: vi.fn(),
  pollGitHubCopilotDeviceLogin: vi.fn(),
}));
vi.mock('@mastra/code-sdk/auth/providers/anthropic', async importOriginal => ({
  ...(await importOriginal<object>()),
  startAnthropicLogin: (...args: unknown[]) => startAnthropicLogin(...args),
  completeAnthropicLogin: (...args: unknown[]) => completeAnthropicLogin(...args),
}));
vi.mock('@mastra/code-sdk/auth/providers/openai-codex', async importOriginal => ({
  ...(await importOriginal<object>()),
  startCodexDeviceLogin: (...args: unknown[]) => startCodexDeviceLogin(...args),
  pollCodexDeviceLogin: (...args: unknown[]) => pollCodexDeviceLogin(...args),
}));
vi.mock('@mastra/code-sdk/auth/providers/github-copilot', async importOriginal => ({
  ...(await importOriginal<object>()),
  startGitHubCopilotDeviceLogin: (...args: unknown[]) => startGitHubCopilotDeviceLogin(...args),
  pollGitHubCopilotDeviceLogin: (...args: unknown[]) => pollGitHubCopilotDeviceLogin(...args),
}));

import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { OAuthRoutes } from './oauth.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

// ── Test harness ─────────────────────────────────────────────────────────

function makeAuthStorage() {
  return {
    addAccount: vi.fn(async () => undefined),
    logout: vi.fn(),
  } as unknown as AuthStorage & {
    addAccount: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
  };
}

let authStorage: ReturnType<typeof makeAuthStorage>;
let seed: FactoryStorageTestSeed;

function buildApp(
  user: { workosId: string; organizationId?: string } | null,
  opts?: {
    noCredentials?: boolean;
    enabled?: boolean;
    isOrganizationAdmin?: (organizationId: string, userId: string) => Promise<boolean>;
    authStorage?: AuthStorage;
  },
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (user) c.set('factoryAuthUser' as never, user as never);
    await next();
  });
  mountApiRoutes(
    app as any,
    new OAuthRoutes({
      auth: fakeRouteAuth({ enabled: opts?.enabled, isOrganizationAdmin: opts?.isOrganizationAdmin }),
      authStorage: opts?.authStorage ?? authStorage,
      modelCredentials: opts?.noCredentials ? undefined : seed.credentials,
    }).routes(),
  );
  return app;
}

const userA = { workosId: 'user-a', organizationId: 'org1' };
const userB = { workosId: 'user-b', organizationId: 'org1' };
const TENANT_A = { orgId: 'org1', userId: 'user-a' };

const post = (app: Hono, path: string, body?: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const ANTHROPIC_CREDS = { refresh: 'r-1', access: 'a-1', expires: Date.now() + 3_600_000 };
const CODEX_CREDS = { refresh: 'r-2', access: 'a-2', expires: Date.now() + 3_600_000 };

beforeEach(async () => {
  seed = await createFactoryStorageForTests();
  authStorage = makeAuthStorage();
  startAnthropicLogin.mockResolvedValue({ url: 'https://claude.ai/oauth/authorize?state=s', verifier: 'v-1' });
  completeAnthropicLogin.mockResolvedValue(ANTHROPIC_CREDS);
  startCodexDeviceLogin.mockResolvedValue({
    deviceAuthId: 'da-1',
    userCode: 'ABCD-1234',
    url: 'https://auth.openai.com/codex/device',
    instructions: 'Enter code: ABCD-1234',
    intervalMs: 5000,
    deadlineAt: Date.now() + 900_000,
  });
  pollCodexDeviceLogin.mockResolvedValue({ status: 'pending', nextPollMs: 5000 });
  startGitHubCopilotDeviceLogin.mockResolvedValue({
    domain: 'github.com',
    deviceCode: 'dc-1',
    userCode: 'WXYZ-5678',
    url: 'https://github.com/login/device',
    instructions: 'Enter code: WXYZ-5678',
    intervalMs: 5000,
    intervalMultiplier: 1,
    deadlineAt: Date.now() + 900_000,
  });
  pollGitHubCopilotDeviceLogin.mockResolvedValue({ status: 'pending', nextPollMs: 5000 });
});

afterEach(() => {
  vi.clearAllMocks();
});

/** Force a device session to be immediately pollable. */
async function makePollable(sessionId: string) {
  await seed.credentials.touchLoginSession(sessionId, { nextPollAt: new Date(Date.now() - 1) });
}

// ── Paste-code flow (Anthropic) ──────────────────────────────────────────

describe('paste-code flow (anthropic)', () => {
  it('start returns session metadata without leaking the verifier', async () => {
    const res = await post(buildApp(userA), '/web/config/providers/anthropic/oauth/start');
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.kind).toBe('paste-code');
    expect(json.sessionId).toBeTruthy();
    expect(json.url).toContain('https://claude.ai');
    expect(JSON.stringify(json)).not.toContain('v-1');
  });

  it('refuses an accountId that names no account before the sign-in starts', async () => {
    for (const accountId of ['', 42]) {
      const res = await post(buildApp(userA), '/web/config/providers/anthropic/oauth/start', { accountId });
      expect(res.status).toBe(400);
    }
    const both = { addAccount: true, accountId: 'acc-1' };
    expect((await post(buildApp(userA), '/web/config/providers/anthropic/oauth/start', both)).status).toBe(400);
  });

  it('complete exchanges the code and stores a user-scoped credential', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start')).json();

    const res = await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'code#state' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'complete' });
    expect(completeAnthropicLogin).toHaveBeenCalledWith('code#state', 'v-1');

    const cred = await seed.credentials.getCredential(TENANT_A, 'anthropic');
    expect(cred).toMatchObject({ type: 'oauth', access: 'a-1' });
    // Server-side only: never written to the local auth.json in tenant mode.
    expect(authStorage.addAccount).not.toHaveBeenCalled();
  });

  it("keeps user A's credential invisible to user B", async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start')).json();
    await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });

    expect(await seed.credentials.listCredentials('org1', 'user-b')).toEqual([]);
    expect(await seed.credentials.resolveCredential('org1', 'user-b', 'anthropic', 'user')).toBeUndefined();
  });

  it('deletes the session after completion (replay returns 404)', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start')).json();
    await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });

    const replay = await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });
    expect(replay.status).toBe(404);
  });

  it('400s when the exchange rejects the pasted code', async () => {
    completeAnthropicLogin.mockRejectedValue(new Error('Invalid authorization code'));
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start')).json();

    const res = await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'bad' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('Invalid authorization code');
    // Session survives a bad paste so the user can retry.
    const retry = await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'bad' });
    expect(retry.status).toBe(400);
  });
});

// ── Device-code flow (OpenAI Codex) ──────────────────────────────────────

describe('device-code flow (openai)', () => {
  it('start returns the user code and initial poll delay', async () => {
    const res = await post(buildApp(userA), '/web/config/providers/openai/oauth/start');
    const json = await res.json();
    expect(json).toMatchObject({ kind: 'device-code', userCode: 'ABCD-1234', nextPollMs: 5000 });
    expect(json.url).toContain('device');
  });

  it('rate-limits polls server-side without hitting the provider', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start')).json();

    const res = await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    const json = await res.json();
    expect(json.status).toBe('pending');
    expect(json.nextPollMs).toBeGreaterThan(0);
    expect(pollCodexDeviceLogin).not.toHaveBeenCalled();
  });

  it('performs one upstream poll when due and reschedules', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start')).json();
    await makePollable(sessionId);

    const res = await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(await res.json()).toMatchObject({ status: 'pending', nextPollMs: 5000 });
    expect(pollCodexDeviceLogin).toHaveBeenCalledTimes(1);

    // Immediately polling again is rate-limited — still one upstream call.
    await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(pollCodexDeviceLogin).toHaveBeenCalledTimes(1);
  });

  it('tells a poll that arrives while another poll holds the session to retry shortly', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start')).json();
    await makePollable(sessionId);

    let releaseUpstream!: () => void;
    pollCodexDeviceLogin.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseUpstream = () => resolve({ status: 'pending', nextPollMs: 5000 });
        }),
    );

    // Poll A claims the session and waits on the provider.
    const first = post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    await vi.waitFor(() => expect(pollCodexDeviceLogin).toHaveBeenCalledTimes(1));

    // Poll B arrives while A still holds the claim.
    const second = await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(await second.json()).toEqual({ status: 'pending', nextPollMs: 250 });
    expect(pollCodexDeviceLogin).toHaveBeenCalledTimes(1);

    releaseUpstream();
    expect(await (await first).json()).toMatchObject({ status: 'pending', nextPollMs: 5000 });
  });

  it('stores the credential under the openai-codex auth id on completion', async () => {
    pollCodexDeviceLogin.mockResolvedValue({ status: 'complete', credentials: CODEX_CREDS });
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start')).json();
    await makePollable(sessionId);

    const res = await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(await res.json()).toMatchObject({ status: 'complete' });
    expect(await seed.credentials.getCredential(TENANT_A, 'openai-codex')).toMatchObject({
      type: 'oauth',
      access: 'a-2',
    });
    // Session is gone.
    expect((await post(app, '/web/config/providers/openai/oauth/poll', { sessionId })).status).toBe(404);
  });

  it('deletes the session and reports failure when the flow fails', async () => {
    pollCodexDeviceLogin.mockResolvedValue({ status: 'failed', error: 'Device flow timed out' });
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start')).json();
    await makePollable(sessionId);

    const res = await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(await res.json()).toMatchObject({ status: 'failed', error: 'Device flow timed out' });
    expect((await post(app, '/web/config/providers/openai/oauth/poll', { sessionId })).status).toBe(404);
  });

  it("404s when another user polls someone else's session", async () => {
    const { sessionId } = await (await post(buildApp(userA), '/web/config/providers/openai/oauth/start')).json();
    await makePollable(sessionId);

    const res = await post(buildApp(userB), '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(res.status).toBe(404);
    expect(pollCodexDeviceLogin).not.toHaveBeenCalled();
  });
});

// ── Device-code flow (GitHub Copilot) ────────────────────────────────────

describe('device-code flow (github-copilot)', () => {
  it('polls github.com sessions normally', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/github-copilot/oauth/start')).json();
    await makePollable(sessionId);

    const res = await post(app, '/web/config/providers/github-copilot/oauth/poll', { sessionId });
    expect(await res.json()).toMatchObject({ status: 'pending' });
    expect(pollGitHubCopilotDeviceLogin).toHaveBeenCalledTimes(1);
  });

  it('refuses to poll a session whose stored state points at a non-github.com host', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/github-copilot/oauth/start')).json();
    const session = await seed.credentials.getLoginSession(sessionId);
    await seed.credentials.touchLoginSession(sessionId, {
      pending: { ...session!.pending, domain: 'evil.example.com' },
      nextPollAt: new Date(Date.now() - 1),
    });

    const res = await post(app, '/web/config/providers/github-copilot/oauth/poll', { sessionId });
    expect(await res.json()).toMatchObject({ status: 'failed', error: 'Unsupported GitHub host' });
    expect(pollGitHubCopilotDeviceLogin).not.toHaveBeenCalled();
  });

  it('refuses to poll a session whose stored state carries an enterprise domain', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/github-copilot/oauth/start')).json();
    const session = await seed.credentials.getLoginSession(sessionId);
    await seed.credentials.touchLoginSession(sessionId, {
      pending: { ...session!.pending, enterpriseDomain: 'company.ghe.com' },
      nextPollAt: new Date(Date.now() - 1),
    });

    const res = await post(app, '/web/config/providers/github-copilot/oauth/poll', { sessionId });
    expect(await res.json()).toMatchObject({ status: 'failed', error: 'Unsupported GitHub host' });
    expect(pollGitHubCopilotDeviceLogin).not.toHaveBeenCalled();
  });
});

// ── Session cancel + sign-out ────────────────────────────────────────────

describe('session cancel and sign-out', () => {
  it('cancels a pending session', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start')).json();

    const res = await app.request(`/web/config/providers/openai/oauth/session/${sessionId}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect((await post(app, '/web/config/providers/openai/oauth/poll', { sessionId })).status).toBe(404);
  });

  it("sign-out removes only the caller's user-scoped credential", async () => {
    await seed.credentials.setCredential(TENANT_A, 'anthropic', { type: 'oauth', ...ANTHROPIC_CREDS });
    await seed.credentials.setCredential({ orgId: 'org1', userId: 'user-b' }, 'anthropic', {
      type: 'oauth',
      ...ANTHROPIC_CREDS,
    });
    await seed.credentials.setCredential({ orgId: 'org1' }, 'anthropic', { type: 'api_key', key: 'org-key' });

    const res = await buildApp(userA).request('/web/config/providers/anthropic/oauth', { method: 'DELETE' });
    expect(res.status).toBe(200);

    expect(await seed.credentials.getCredential(TENANT_A, 'anthropic')).toBeUndefined();
    expect(await seed.credentials.getCredential({ orgId: 'org1', userId: 'user-b' }, 'anthropic')).toBeDefined();
    expect(await seed.credentials.getCredential({ orgId: 'org1' }, 'anthropic')).toBeDefined();
    expect(authStorage.logout).not.toHaveBeenCalled();
  });
});

// ── Org-scoped sign-in ───────────────────────────────────────────────────

describe('provider login preserves OM selection intent', () => {
  it('leaves automatic roles unset after paste-code completion', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start')).json();
    await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });

    expect(await seed.memorySettings.get(TENANT_A)).toBeNull();
    expect(await seed.memorySettings.get({ orgId: 'org1', userId: 'user-b' })).toBeNull();
  });

  it('leaves automatic roles unset after device-code completion', async () => {
    pollCodexDeviceLogin.mockResolvedValue({ status: 'complete', credentials: CODEX_CREDS });
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start')).json();
    await makePollable(sessionId);
    await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });

    expect(await seed.memorySettings.get(TENANT_A)).toBeNull();
  });

  it('keeps an explicit role pinned without materializing the automatic sibling', async () => {
    await seed.memorySettings.patch({ ...TENANT_A, patch: { observerModelId: 'openai/gpt-5.4-mini' } });
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start')).json();
    await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });

    expect(await seed.memorySettings.get(TENANT_A)).toMatchObject({
      observerModelId: 'openai/gpt-5.4-mini',
      reflectorModelId: null,
    });
  });
});

describe('org-scoped sign-in', () => {
  it('complete stores an org-scoped credential when the flow was started with scope org', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (
      await post(app, '/web/config/providers/anthropic/oauth/start', { scope: 'org' })
    ).json();

    const res = await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });
    expect(res.status).toBe(200);

    // Written to the org row, not the caller's user row.
    expect(await seed.credentials.getCredential(TENANT_A, 'anthropic')).toBeUndefined();
    expect(await seed.credentials.getCredential({ orgId: 'org1' }, 'anthropic')).toMatchObject({
      type: 'oauth',
      access: 'a-1',
    });
    // Visible to other org members through factory-scoped resolution.
    expect(await seed.credentials.resolveCredential('org1', 'user-b', 'anthropic', 'org')).toBeDefined();
  });

  it('device-code poll stores an org-scoped credential when started with scope org', async () => {
    const app = buildApp(userA);
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start', { scope: 'org' })).json();
    pollCodexDeviceLogin.mockResolvedValue({ status: 'complete', credentials: CODEX_CREDS });
    await makePollable(sessionId);

    const res = await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'complete' });

    expect(await seed.credentials.getCredential(TENANT_A, 'openai-codex')).toBeUndefined();
    expect(await seed.credentials.getCredential({ orgId: 'org1' }, 'openai-codex')).toMatchObject({ type: 'oauth' });
  });

  it('403s complete when admin access was revoked after the org-scoped flow started', async () => {
    const { sessionId } = await (
      await post(buildApp(userA), '/web/config/providers/anthropic/oauth/start', { scope: 'org' })
    ).json();

    // Admin at start, revoked before completion.
    const revoked = buildApp(userA, { isOrganizationAdmin: async () => false });
    const res = await post(revoked, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });
    expect(res.status).toBe(403);
    expect(await seed.credentials.getCredential({ orgId: 'org1' }, 'anthropic')).toBeUndefined();
  });

  it('403s device-code poll when admin access was revoked after the org-scoped flow started', async () => {
    const { sessionId } = await (
      await post(buildApp(userA), '/web/config/providers/openai/oauth/start', { scope: 'org' })
    ).json();
    pollCodexDeviceLogin.mockResolvedValue({ status: 'complete', credentials: CODEX_CREDS });
    await makePollable(sessionId);

    const revoked = buildApp(userA, { isOrganizationAdmin: async () => false });
    const res = await post(revoked, '/web/config/providers/openai/oauth/poll', { sessionId });
    expect(res.status).toBe(403);
    expect(await seed.credentials.getCredential({ orgId: 'org1' }, 'openai-codex')).toBeUndefined();
  });

  it('403s a non-admin starting an org-scoped flow', async () => {
    const app = buildApp(userA, { isOrganizationAdmin: async () => false });
    const res = await post(app, '/web/config/providers/anthropic/oauth/start', { scope: 'org' });
    expect(res.status).toBe(403);
  });

  it('sign-out with scope=org removes the shared org credential (admin only)', async () => {
    await seed.credentials.setCredential({ orgId: 'org1' }, 'anthropic', { type: 'oauth', ...ANTHROPIC_CREDS });
    await seed.credentials.setCredential(TENANT_A, 'anthropic', { type: 'oauth', ...ANTHROPIC_CREDS });

    const forbidden = await buildApp(userA, { isOrganizationAdmin: async () => false }).request(
      '/web/config/providers/anthropic/oauth?scope=org',
      { method: 'DELETE' },
    );
    expect(forbidden.status).toBe(403);

    const res = await buildApp(userA).request('/web/config/providers/anthropic/oauth?scope=org', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await seed.credentials.getCredential({ orgId: 'org1' }, 'anthropic')).toBeUndefined();
    // Personal credential untouched.
    expect(await seed.credentials.getCredential(TENANT_A, 'anthropic')).toBeDefined();
  });
});

// ── Gating ───────────────────────────────────────────────────────────────

describe('gating', () => {
  it('404s for a provider without a web OAuth flow', async () => {
    const res = await post(buildApp(userA), '/web/config/providers/google/oauth/start');
    expect(res.status).toBe(404);
  });

  it('401s unauthenticated requests when an auth provider is active', async () => {
    const res = await post(buildApp(null), '/web/config/providers/anthropic/oauth/start');
    expect(res.status).toBe(401);
  });

  it('503s tenant writes when the credentials domain is unavailable', async () => {
    // Auth active + user present, but no credentials domain handle at all.
    const res = await post(buildApp(userA, { noCredentials: true }), '/web/config/providers/anthropic/oauth/start');
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('credentials_unavailable');
  });
});

// ── Local mode (no auth adapter, no tenant) ──────────────────────────────

describe('local mode', () => {
  // No auth enabled and no tenant user: requests fall back to AuthStorage.
  it('completes a paste-code flow into the file-backed AuthStorage', async () => {
    const app = buildApp(null, { enabled: false });
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start')).json();

    const res = await post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });
    expect(res.status).toBe(200);
    expect(authStorage.addAccount).toHaveBeenCalledWith('anthropic', ANTHROPIC_CREDS);
  });

  it('signs out via AuthStorage using the auth provider id', async () => {
    const res = await buildApp(null, { enabled: false }).request('/web/config/providers/openai/oauth', {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    expect(authStorage.logout).toHaveBeenCalledWith('openai-codex');
  });
});

// ── Several subscriptions of one provider ────────────────────────────────

describe('several subscriptions of one provider', () => {
  const del = (app: Hono, path: string) => app.request(path, { method: 'DELETE' });
  const rename = (app: Hono, accountId: string, label: unknown) =>
    app.request(`/web/config/providers/anthropic/oauth/accounts/${accountId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label }),
    });

  async function signInClaude(app: Hono, creds: typeof ANTHROPIC_CREDS, body?: Record<string, unknown>) {
    completeAnthropicLogin.mockResolvedValueOnce(creds);
    const { sessionId } = await (await post(app, '/web/config/providers/anthropic/oauth/start', body)).json();
    return post(app, '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });
  }

  const claudeAccounts = async (tenant: { orgId: string; userId: string } = TENANT_A) =>
    (await seed.credentials.listAccounts(tenant.orgId, tenant.userId)).filter(a => a.provider === 'anthropic');

  async function signInChatGPT(app: Hono, creds: typeof CODEX_CREDS, body?: Record<string, unknown>) {
    const { sessionId } = await (await post(app, '/web/config/providers/openai/oauth/start', body)).json();
    pollCodexDeviceLogin.mockResolvedValueOnce({ status: 'complete', credentials: creds });
    await makePollable(sessionId);
    return post(app, '/web/config/providers/openai/oauth/poll', { sessionId });
  }

  const chatGPTAccounts = async () =>
    (await seed.credentials.listAccounts('org1', 'user-a')).filter(a => a.provider === 'openai-codex');

  const WORK = { refresh: 'r-work', access: 'a-work', expires: Date.now() + 3_600_000 };
  const HOME = { refresh: 'r-home', access: 'a-home', expires: Date.now() + 3_600_000 };
  const CODEX_WORK = { ...CODEX_CREDS, accountId: 'acct-work', email: 'work@example.com' };
  const CODEX_HOME = {
    ...CODEX_CREDS,
    refresh: 'r-3',
    access: 'a-3',
    accountId: 'acct-home',
    email: 'home@example.com',
  };

  it('adds a second Claude subscription after the first', async () => {
    const app = buildApp(userA);
    await signInClaude(app, WORK);
    expect((await signInClaude(app, HOME, { addAccount: true })).status).toBe(200);

    expect((await claudeAccounts()).map(a => a.credential.access)).toEqual(['a-work', 'a-home']);
  });

  it('keeps one subscription when an older client signs in again without saying which', async () => {
    const app = buildApp(userA);
    await signInClaude(app, WORK);
    await signInClaude(app, HOME);

    expect((await claudeAccounts()).map(a => a.credential.access)).toEqual(['a-home']);
  });

  it('signs in again to the chosen subscription and leaves the other one alone', async () => {
    const app = buildApp(userA);
    await signInClaude(app, WORK);
    await signInClaude(app, HOME, { addAccount: true });
    const [, home] = await claudeAccounts();

    const again = await signInClaude(
      app,
      { ...HOME, refresh: 'r-home-2', access: 'a-home-2' },
      { accountId: home!.id },
    );

    // Signing in again to the account aimed at is no surprise: nothing to report.
    expect(await again.json()).toEqual({ status: 'complete', ok: true });
    expect((await claudeAccounts()).map(a => a.credential.access)).toEqual(['a-work', 'a-home-2']);
  });

  it('adds a second ChatGPT subscription through the device flow, labelled with its email', async () => {
    const app = buildApp(userA);
    expect(await (await signInChatGPT(app, CODEX_WORK)).json()).toMatchObject({ status: 'complete' });
    expect(await (await signInChatGPT(app, CODEX_HOME, { addAccount: true })).json()).toMatchObject({
      status: 'complete',
    });

    expect((await chatGPTAccounts()).map(a => a.label)).toEqual(['work@example.com', 'home@example.com']);
  });

  it('renews the subscription the browser is signed in to, whichever one the sign-in was started for', async () => {
    const app = buildApp(userA);
    await signInChatGPT(app, CODEX_WORK);
    await signInChatGPT(app, CODEX_HOME, { addAccount: true });
    const [work] = await chatGPTAccounts();

    await signInChatGPT(app, { ...CODEX_HOME, access: 'a-home-2' });
    await signInChatGPT(app, { ...CODEX_HOME, access: 'a-home-3' }, { accountId: work!.id });

    expect((await chatGPTAccounts()).map(a => [a.label, a.credential.access])).toEqual([
      ['work@example.com', 'a-2'],
      ['home@example.com', 'a-home-3'],
    ]);
  });

  describe('when a provider holds as many subscriptions as it can', () => {
    beforeEach(async () => {
      for (let n = 1; n <= MAX_OAUTH_ACCOUNTS_PER_PROVIDER; n++) {
        const held = { refresh: `r-${n}`, access: `a-${n}`, expires: Date.now() + 3_600_000 };
        await seed.credentials.addAccount(TENANT_A, 'anthropic', { type: 'oauth', ...held });
        await seed.credentials.addAccount(TENANT_A, 'openai-codex', { type: 'oauth', ...held, accountId: `acct-${n}` });
      }
    });

    it('refuses one more through the paste-code flow and says why', async () => {
      const refused = await signInClaude(buildApp(userA), HOME, { addAccount: true });

      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        error: 'account_limit_reached',
        message: `Anthropic already holds ${MAX_OAUTH_ACCOUNTS_PER_PROVIDER} accounts. Remove one to add another.`,
      });
      expect((await claudeAccounts()).map(a => a.credential.access)).not.toContain('a-home');
      expect(await claudeAccounts()).toHaveLength(MAX_OAUTH_ACCOUNTS_PER_PROVIDER);
    });

    it('refuses one more through the device flow and ends the sign-in', async () => {
      const app = buildApp(userA);
      const { sessionId } = await (
        await post(app, '/web/config/providers/openai/oauth/start', { addAccount: true })
      ).json();
      pollCodexDeviceLogin.mockResolvedValueOnce({ status: 'complete', credentials: CODEX_HOME });
      await makePollable(sessionId);

      const refused = await post(app, '/web/config/providers/openai/oauth/poll', { sessionId });

      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        error: 'account_limit_reached',
        message: `OpenAI already holds ${MAX_OAUTH_ACCOUNTS_PER_PROVIDER} accounts. Remove one to add another.`,
      });
      expect(await chatGPTAccounts()).toHaveLength(MAX_OAUTH_ACCOUNTS_PER_PROVIDER);
      expect((await post(app, '/web/config/providers/openai/oauth/poll', { sessionId })).status).toBe(404);
    });

    it('still signs in again to a subscription it holds', async () => {
      const app = buildApp(userA);
      const last = (await claudeAccounts()).at(-1)!;

      expect((await signInClaude(app, HOME, { accountId: last.id })).status).toBe(200);
      expect((await signInChatGPT(app, { ...CODEX_HOME, accountId: 'acct-1' }, { addAccount: true })).status).toBe(200);

      expect((await claudeAccounts()).at(-1)!.credential.access).toBe('a-home');
      expect((await chatGPTAccounts()).map(a => a.credential.access)).toEqual([
        'a-3',
        ...Array.from({ length: MAX_OAUTH_ACCOUNTS_PER_PROVIDER - 1 }, (_, n) => `a-${n + 2}`),
      ]);
    });
  });

  it('removes one subscription and keeps the provider connected on the other', async () => {
    const app = buildApp(userA);
    await signInClaude(app, WORK);
    await signInClaude(app, HOME, { addAccount: true });
    const [work] = await claudeAccounts();

    expect((await del(app, `/web/config/providers/anthropic/oauth/accounts/${work!.id}`)).status).toBe(200);

    expect((await claudeAccounts()).map(a => a.credential.access)).toEqual(['a-home']);
  });

  it('updates a Claude account signed in again, keeping its name, and adds a different one named by email', async () => {
    const app = buildApp(userA);
    const me = { accountId: 'claude-me', email: 'me@example.com' };
    await signInClaude(app, { ...WORK, ...me });
    const added = await signInClaude(
      app,
      { ...HOME, accountId: 'claude-other', email: 'other@example.com' },
      { addAccount: true },
    );
    const [mine] = await claudeAccounts();
    await rename(app, mine!.id, 'Work');
    const again = await signInClaude(app, { ...HOME, ...me }, { addAccount: true });

    // Adding a subscription already held says so, naming the account that took the sign-in.
    expect(await added.json()).toEqual({ status: 'complete', ok: true });
    expect(await again.json()).toEqual({ status: 'complete', ok: true, alreadySignedIn: { label: 'Work' } });
    // Signing in again updates the account and keeps the name a person gave it.
    expect((await claudeAccounts()).map(a => [a.label, a.credential.access])).toEqual([
      ['Work', 'a-home'],
      ['other@example.com', 'a-home'],
    ]);
  });

  it('names each subscription, the first one and the ones added after it', async () => {
    const app = buildApp(userA);
    await signInClaude(app, WORK);
    await signInClaude(app, HOME, { addAccount: true });
    const [work, home] = await claudeAccounts();

    expect((await rename(app, work!.id, '  Work  ')).status).toBe(200);
    expect((await rename(app, home!.id, 'Home')).status).toBe(200);
    expect((await rename(app, home!.id, '  ')).status).toBe(400);
    expect((await rename(buildApp(userB), home!.id, 'Mine')).status).toBe(404);

    expect((await claudeAccounts()).map(a => a.label)).toEqual(['Work', 'Home']);
  });

  it('takes any name the rename dialog accepts, counting as the dialog does', async () => {
    const app = buildApp(userA);
    await signInClaude(app, WORK);
    await signInClaude(app, HOME, { addAccount: true });
    const [work, home] = await claudeAccounts();

    expect((await rename(app, work!.id, '🔑'.repeat(80))).status).toBe(200);
    expect((await rename(app, home!.id, `a${' '.repeat(80)}b`)).status).toBe(200);
    expect((await rename(app, home!.id, '🔑'.repeat(81))).status).toBe(400);

    expect((await claudeAccounts()).map(a => a.label)).toEqual(['🔑'.repeat(80), 'a b']);
  });

  it("never removes another member's subscription", async () => {
    await signInClaude(buildApp(userA), WORK);
    const [work] = await claudeAccounts();

    expect((await del(buildApp(userB), `/web/config/providers/anthropic/oauth/accounts/${work!.id}`)).status).toBe(404);
    expect(await claudeAccounts()).toHaveLength(1);
  });

  it('lets only org admins remove a shared subscription', async () => {
    await signInClaude(buildApp(userA), WORK, { scope: 'org' });
    const [work] = await claudeAccounts();
    const path = `/web/config/providers/anthropic/oauth/accounts/${work!.id}?scope=org`;

    expect((await del(buildApp(userB, { isOrganizationAdmin: async () => false }), path)).status).toBe(403);
    expect((await del(buildApp(userA), path)).status).toBe(200);
    expect(await claudeAccounts()).toEqual([]);
  });

  describe('in local mode', () => {
    let dir: string;
    let fileStorage: AuthStorage;
    const localApp = () => buildApp(null, { enabled: false, authStorage: fileStorage });

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'factory-oauth-'));
      fileStorage = new AuthStorage(join(dir, 'auth.json'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('adds a second subscription without switching away from the one in use', async () => {
      await signInClaude(localApp(), WORK);
      await signInClaude(localApp(), HOME, { addAccount: true });

      const accounts = fileStorage.listAccounts('anthropic');
      expect(accounts.map(a => a.access)).toEqual(['a-work', 'a-home']);
      expect(fileStorage.getActiveAccount('anthropic')?.access).toBe('a-work');
    });

    it('says a subscription added again was already signed in, and adds nothing', async () => {
      await signInClaude(localApp(), WORK);
      const again = await signInClaude(localApp(), { ...WORK, access: 'a-work-2' }, { addAccount: true });

      expect(await again.json()).toEqual({
        status: 'complete',
        ok: true,
        alreadySignedIn: { label: expect.any(String) },
      });
      expect(fileStorage.listAccounts('anthropic').map(a => a.access)).toEqual(['a-work-2']);
    });

    it('signing in again to one subscription with another held one renews that one and keeps both', async () => {
      await signInClaude(localApp(), WORK);
      await signInClaude(localApp(), HOME, { addAccount: true });
      const [work] = fileStorage.listAccounts('anthropic');

      const again = await signInClaude(localApp(), { ...HOME, access: 'a-home-2' }, { accountId: work!.id });

      expect(await again.json()).toMatchObject({ status: 'complete', alreadySignedIn: expect.any(Object) });
      expect(fileStorage.listAccounts('anthropic').map(a => a.access)).toEqual(['a-work', 'a-home-2']);
    });

    it('renews a subscription another instance added since this one read the file', async () => {
      await signInClaude(localApp(), WORK);
      const [work] = fileStorage.listAccounts('anthropic');
      await new AuthStorage(join(dir, 'auth.json')).addAccount('anthropic', HOME, { label: 'Home', activate: false });

      const again = await signInClaude(localApp(), { ...HOME, access: 'a-home-2' }, { accountId: work!.id });

      expect(await again.json()).toEqual({ status: 'complete', ok: true, alreadySignedIn: { label: 'Home' } });
      expect(fileStorage.listAccounts('anthropic').map(a => a.access)).toEqual(['a-work', 'a-home-2']);
    });

    it('keeps the aimed subscription when another instance adds the held one right after the route reads', async () => {
      await signInClaude(localApp(), WORK);
      const [work] = fileStorage.listAccounts('anthropic');
      const listAccounts = fileStorage.listAccounts.bind(fileStorage);
      vi.spyOn(fileStorage, 'listAccounts').mockImplementationOnce(providerId => {
        const listed = listAccounts(providerId);
        new AuthStorage(join(dir, 'auth.json')).addAccount('anthropic', HOME, { label: 'Home', activate: false });
        return listed;
      });

      const again = await signInClaude(localApp(), { ...HOME, access: 'a-home-2' }, { accountId: work!.id });

      expect(await again.json()).toEqual({ status: 'complete', ok: true, alreadySignedIn: { label: 'Home' } });
      expect(fileStorage.listAccounts('anthropic').map(a => a.access)).toEqual(['a-work', 'a-home-2']);
    });

    it('recognizes a held subscription by its pre-A13 id once its token has rotated', async () => {
      const legacyId = (refresh: string) =>
        `anthropic:${createHash('sha256').update(refresh).digest('hex').slice(0, 8)}`;
      const entry = (refresh: string, label: string, active: boolean) => ({
        type: 'oauth-account',
        id: legacyId(refresh),
        label,
        addedAt: '2026-01-01T00:00:00.000Z',
        active,
        access: `a-${label.toLowerCase()}`,
        expires: WORK.expires,
      });
      await writeFile(
        join(dir, 'auth.json'),
        JSON.stringify({
          anthropic: { type: 'oauth', ...WORK },
          [`accounts:${legacyId('r-work')}`]: { ...entry('r-work', 'Work', true), refresh: 'r-work' },
          [`accounts:${legacyId('r-home')}`]: { ...entry('r-home', 'Home', false), refresh: 'r-home-rotated' },
        }),
      );
      fileStorage = new AuthStorage(join(dir, 'auth.json'));

      const again = await signInClaude(localApp(), { ...HOME, access: 'a-home-2' }, { accountId: legacyId('r-work') });

      expect(await again.json()).toEqual({ status: 'complete', ok: true, alreadySignedIn: { label: 'Home' } });
      expect(fileStorage.listAccounts('anthropic').map(a => [a.label, a.access])).toEqual([
        ['Work', 'a-work'],
        ['Home', 'a-home-2'],
      ]);
    });

    it('removes one subscription', async () => {
      await signInClaude(localApp(), WORK);
      await signInClaude(localApp(), HOME, { addAccount: true });
      const [work] = fileStorage.listAccounts('anthropic');

      expect((await del(localApp(), `/web/config/providers/anthropic/oauth/accounts/${work!.id}`)).status).toBe(200);
      expect(fileStorage.listAccounts('anthropic').map(a => a.access)).toEqual(['a-home']);
    });

    it('names one subscription', async () => {
      await signInClaude(localApp(), WORK);
      await signInClaude(localApp(), HOME, { addAccount: true });
      const [, home] = fileStorage.listAccounts('anthropic');

      expect((await rename(localApp(), home!.id, 'Home')).status).toBe(200);
      expect(fileStorage.listAccounts('anthropic').map(a => a.label)).toEqual([expect.anything(), 'Home']);
    });

    it('keeps a sign-in to a subscription that was removed while it was in progress', async () => {
      await signInClaude(localApp(), WORK);
      const [work] = fileStorage.listAccounts('anthropic');
      completeAnthropicLogin.mockResolvedValueOnce(HOME);
      const start = await post(localApp(), '/web/config/providers/anthropic/oauth/start', { accountId: work!.id });
      const { sessionId } = await start.json();
      fileStorage.removeAccount('anthropic', work!.id);

      const done = await post(localApp(), '/web/config/providers/anthropic/oauth/complete', { sessionId, code: 'c' });

      expect(done.status).toBe(200);
      expect(fileStorage.listAccounts('anthropic').map(a => a.access)).toEqual(['a-home']);
    });
  });
});
