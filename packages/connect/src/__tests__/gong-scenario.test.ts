import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runSmokeTests } from '../../scripts/smoke-test/runner.js';

// The Gong smoke scenario runs against a real HTTP server standing in for the
// Mastra platform, through the public `runSmokeTests` entry point. Gong has no
// sandbox accounts and several endpoints persist or erase data with no undo
// (call uploads, CRM entity uploads, account-wide settings, data-privacy
// erasure), so these tests pin the safety contract:
//
// - a default run sends NOTHING to those endpoints and reports each gated
//   tool as an explicit skip pointing at MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX;
// - a 405 from the beta-gated ask-entity endpoint surfaces as "not available
//   on this account", never as a fabricated answer;
// - under the sandbox opt-in, a delete that Gong refuses (401) fails the
//   cleanup step and logs the leaked integration instead of passing silently
//   (the upstream template resolved refused deletes with `{}`).

const connection = {
  id: 'gong_test',
  integrationId: 'gong',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: 'test',
  displayName: null,
  resourceId: null,
};

const integration = {
  id: 'gong',
  provider: 'gong',
  displayName: 'Gong',
  logoUrl: '',
  authType: 'OAUTH2',
  authFields: [],
  capabilities: { proxy: true, webhooks: false, mcp: false },
  surfaces: ['tools'],
  comingSoon: false,
  minConnectVersion: null,
};

const PROXY_PREFIX = `/v2/connections/${connection.id}/proxy`;

type Answer = { status: number; body: unknown };

/**
 * Endpoints that must succeed for the scenario's always-on reads. Everything
 * in Gong's list/read surface tolerates an empty account, so minimal bodies
 * are enough; every other request falls back to Gong's standard 404 body,
 * which the scenario's probes accept as "endpoint exercised".
 */
const read200s: Record<string, unknown> = {
  'GET /v2/workspaces': { requestId: 'req_r', workspaces: [] },
  'GET /v2/users': { requestId: 'req_r', users: [] },
  'GET /v2/call-outcomes': { requestId: 'req_r', outcomes: [] },
  'GET /v2/settings/trackers': { requestId: 'req_r', keywordTrackers: [] },
  'GET /v2/settings/scorecards': { requestId: 'req_r', scorecards: [] },
  'GET /v2/library/folders': { requestId: 'req_r', folders: [] },
  'GET /v2/integration-settings': { requestId: 'req_r', integrationSettings: { id: 'settings_1' } },
  'GET /v2/coaching': { requestId: 'req_r', coachingData: [] },
};

const gong404: Answer = {
  status: 404,
  body: { requestId: 'req_404', errors: ['No records found corresponding to the provided filters'] },
};

/** Writes that may only ever be sent under the disposable-sandbox opt-in. */
const sandboxOnlyRequests: ReadonlyArray<readonly [method: string, path: string]> = [
  ['PUT', '/v2/crm/integrations'], // register crm integration
  ['POST', '/v2/crm/entity-schema'], // upload crm entity schema
  ['POST', '/v2/crm/entities'], // upload crm entities
  ['POST', '/v2/meetings'], // create meeting
  ['POST', '/v2/permission-profile'], // create permission profile (PUT = update probe, allowed)
  ['POST', '/v2/integration-settings'], // update settings (GET = read, allowed)
  ['POST', '/v2/calls'], // upload call (GET /v2/calls = list, allowed)
  ['POST', '/v2/digital-interaction'],
  ['POST', '/v2/data-privacy/erase-data-for-email-address'],
  ['POST', '/v2/data-privacy/erase-data-for-phone-number'],
];

/** The gated tools a default run must report as explicit opt-in skips. */
const gatedSteps: ReadonlyArray<readonly [name: string, toolId: string]> = [
  ['register crm integration', 'gong_register_crm_integration'],
  ['upload crm entity schema', 'gong_upload_crm_entity_schema'],
  ['upload crm entities', 'gong_upload_crm_entities'],
  ['create meeting', 'gong_create_meeting'],
  ['create permission profile', 'gong_create_permission_profile'],
  ['update integration settings', 'gong_update_integration_settings'],
  ['post digital interaction', 'gong_post_digital_interaction'],
  ['upload call', 'gong_upload_call'],
  ['delete data for email', 'gong_delete_data_for_email'],
  ['delete data for phone', 'gong_delete_data_for_phone'],
];

describe('Gong smoke scenario', () => {
  let server: Server;
  let baseUrl: string;
  let requests: Array<{ method: string; path: string; body: unknown }>;
  /** One-shot scripted answers keyed by `METHOD /vendor/path`, consumed in order. */
  let scripted: Map<string, Answer[]>;
  let warnings: string[];
  let errors: string[];
  let projects = 0;

  const script = (method: string, path: string, answer: Answer) => {
    const key = `${method} ${path}`;
    scripted.set(key, [...(scripted.get(key) ?? []), answer]);
  };

  beforeAll(async () => {
    server = createServer((request, response) => {
      const target = request.url ?? '/';
      let raw = '';
      request.on('data', chunk => (raw += chunk));
      request.on('end', () => {
        const send = ({ status, body }: Answer) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        // The proxy branch must come first: proxied Gong paths like
        // /v2/crm/integrations also end with "/integrations".
        if (target.startsWith(PROXY_PREFIX)) {
          const method = request.method ?? 'GET';
          const path = target.slice(PROXY_PREFIX.length).split('?')[0]!;
          let body: unknown;
          try {
            body = raw ? JSON.parse(raw) : undefined;
          } catch {
            body = raw; // non-JSON payloads (e.g. media uploads) recorded verbatim
          }
          requests.push({ method, path, body });
          const key = `${method} ${path}`;
          const queued = scripted.get(key)?.shift();
          if (queued) return send(queued);
          if (key in read200s) return send({ status: 200, body: read200s[key] });
          return send(gong404);
        }
        if (target.endsWith('/connections')) return send({ status: 200, body: { connections: [connection] } });
        if (target.endsWith('/integrations')) return send({ status: 200, body: { integrations: [integration] } });
        return send({ status: 404, body: { error: `unexpected ${target}` } });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests = [];
    scripted = new Map();
    warnings = [];
    errors = [];
    // The beta-gated AI endpoint answers 405 on accounts without the feature.
    script('POST', '/v2/entities/ask-entity', {
      status: 405,
      body: { requestId: 'req_405', errors: ['Method Not Allowed'] },
    });
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', baseUrl);
    vi.stubEnv('MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });
  });

  async function runScenario() {
    const result = await runSmokeTests({
      providers: ['gong'],
      projectId: `proj_${++projects}`,
      accessToken: 'test-platform-token',
    });
    return result.outcomes[0]!;
  }

  it('sends nothing to persisting/erasing endpoints and skips each gated tool by default', async () => {
    const outcome = await runScenario();

    // Not a single request may reach an endpoint that persists, mutates, or
    // erases account data — the fictional smoke phone number could still be
    // referenced by real stored records, and "empty settings" is not a
    // guaranteed no-op.
    const sent = new Set(requests.map(request => `${request.method} ${request.path}`));
    for (const [method, path] of sandboxOnlyRequests) {
      expect(sent, `${method} ${path} must not be sent without the sandbox opt-in`).not.toContain(`${method} ${path}`);
    }
    // Erasure endpoints are off-limits for every method, not just POST.
    expect(requests.filter(request => request.path.includes('/data-privacy/erase-'))).toEqual([]);

    // Each gated tool is an explicit, attributable skip — not silently absent.
    for (const [name, toolId] of gatedSteps) {
      expect(outcome.steps).toContainEqual(
        expect.objectContaining({
          name,
          toolId,
          status: 'skip',
          detail: expect.stringContaining('MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX'),
        }),
      );
    }
    expect(warnings.some(warning => warning.includes('MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX'))).toBe(true);

    // Everything that does run passes against an empty account: reads get
    // empty 200s, probes get Gong's 404 and count as exercised endpoints.
    expect(outcome.steps.filter(step => step.status === 'fail')).toEqual([]);
    expect(outcome.status).toBe('pass');
  });

  it('surfaces the beta-gated ask-entity 405 as "not available", never as an answer', async () => {
    const outcome = await runScenario();

    const askStep = outcome.steps.find(step => step.toolId === 'gong_ask_entity');
    // A pass with the typed-unavailable detail proves the tool threw and the
    // probe accepted it — a canned-answer success would have an empty detail.
    expect(askStep).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('not available on this account'),
    });
  });

  it('reports the returned call ID for manual cleanup after a sandbox upload succeeds', async () => {
    vi.stubEnv('MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX', '1');
    script('POST', '/v2/calls', {
      status: 201,
      body: { callId: '987654321', requestId: 'req_upload' },
    });

    const outcome = await runScenario();

    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        name: 'delete uploaded call (cleanup)',
        status: 'skip',
        detail: expect.stringContaining('987654321'),
      }),
    );
    expect(errors.some(error => error.includes('987654321') && error.includes('Manual cleanup'))).toBe(true);
  });

  it('fails cleanup and reports the leak when Gong refuses to delete the smoke CRM integration', async () => {
    vi.stubEnv('MASTRA_SMOKE_GONG_DISPOSABLE_SANDBOX', '1');
    script('PUT', '/v2/crm/integrations', {
      status: 200,
      body: { requestId: 'req_reg', integrationId: 7654321 },
    });
    // First DELETE is the lifecycle cleanup: Gong refuses it. (The later
    // synthetic-id delete probe falls through to the default 404.)
    script('DELETE', '/v2/crm/integrations', {
      status: 401,
      body: { requestId: 'req_401', errors: ['Missing required scope'] },
    });

    const outcome = await runScenario();

    // The opt-in actually opens the gates: the register write went out.
    expect(requests).toContainEqual(expect.objectContaining({ method: 'PUT', path: '/v2/crm/integrations' }));
    expect(requests).toContainEqual(
      expect.objectContaining({ method: 'POST', path: '/v2/data-privacy/erase-data-for-email-address' }),
    );

    // The refused delete is a recorded failure + logged leak, not a silent
    // pass (the upstream template resolved 401/404/409 deletes with `{}`).
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        name: 'delete crm integration (cleanup)',
        toolId: 'gong_delete_crm_integration',
        status: 'fail',
        detail: expect.stringContaining('did not delete CRM integration 7654321'),
      }),
    );
    expect(errors.some(error => error.includes('Leaked smoke CRM integration 7654321'))).toBe(true);
    expect(outcome.status).toBe('fail');
  });
});
