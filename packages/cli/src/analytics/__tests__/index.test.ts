import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  __setTelemetryTransportForTests,
  resetTelemetryIdentityForTests,
  shutdownTelemetry,
} from '@mastra/core/telemetry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../commands/utils.js', () => ({
  getPackageManager: () => 'pnpm',
}));

import { applyCliTelemetryFlags, PosthogAnalytics } from '../index.js';

interface SinkEvent {
  event: string;
  distinct_id?: string;
  properties?: Record<string, unknown>;
}

let events: SinkEvent[] = [];
let requests: string[] = [];
let flagRequests: Record<string, unknown>[] = [];
let server: Server;
let home: string;

async function startSink(): Promise<string> {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const url = request.url ?? '';
      requests.push(`${request.method} ${url}`);
      const raw = Buffer.concat(chunks);
      if (url.startsWith('/flags')) {
        try {
          flagRequests.push(JSON.parse(raw.toString('utf-8')) as Record<string, unknown>);
        } catch {
          flagRequests.push({});
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ flags: { 'platform-workers': { enabled: true } } }));
        return;
      }
      let decoded = raw;
      if (request.headers['content-encoding'] === 'gzip') {
        try {
          decoded = gunzipSync(raw);
        } catch {
          // Some posthog-node versions compress differently; parse whatever arrived.
        }
      }
      try {
        const body = JSON.parse(decoded.toString('utf-8')) as { batch?: SinkEvent[]; event?: string };
        const batch = Array.isArray(body.batch) ? body.batch : body.event ? [body as SinkEvent] : [];
        for (const item of batch) {
          events.push({ event: item.event, distinct_id: item.distinct_id, properties: item.properties });
        }
      } catch {
        // Ignore bodies this sink cannot parse.
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"status":1}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function findEvent(name: string): Promise<SinkEvent> {
  const deadline = Date.now() + 5000;
  while (!events.some(event => event.event === name) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const event = events.find(item => item.event === name);
  expect(event).toBeDefined();
  return event!;
}

beforeEach(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), 'mastra-cli-analytics-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '');
  vi.stubEnv('MASTRA_CLI_DISTINCT_ID', '');
  events = [];
  requests = [];
  flagRequests = [];
  const url = await startSink();
  __setTelemetryTransportForTests({ host: url });
  resetTelemetryIdentityForTests();
});

afterEach(async () => {
  await shutdownTelemetry(1000);
  __setTelemetryTransportForTests();
  resetTelemetryIdentityForTests();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs();
  delete process.env.MASTRA_TELEMETRY_DISABLED;
  rmSync(home, { recursive: true, force: true });
});

describe('PosthogAnalytics identity', () => {
  it('sends events with the shared anonymous install id, session id and CLI properties', async () => {
    const analytics = new PosthogAnalytics({ version: 'test-version' });
    const configPath = path.join(home, '.mastra', 'analytics.json');
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));

    expect(config.distinctId).toMatch(/^mastra-[0-9a-f-]{36}$/);
    expect(analytics.getDistinctId()).toBe(config.distinctId);

    const event = await findEvent('cli_session_start');
    expect(event.distinct_id).toBe(config.distinctId);
    expect(event.properties).toMatchObject({
      cli_version: 'test-version',
      package_manager: 'pnpm',
      session_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(event.properties).not.toHaveProperty('machine_id');
  });

  it('replaces a hostname-derived distinct id without aliasing collided users', async () => {
    const configPath = path.join(home, '.mastra', 'analytics.json');
    mkdirSync(path.dirname(configPath), { recursive: true });
    const oldDistinctId = `mastra-${os.hostname()}`;
    writeFileSync(configPath, JSON.stringify({ distinctId: oldDistinctId }));

    const analytics = new PosthogAnalytics({ version: 'test-version' });
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));

    expect(analytics.getDistinctId()).toMatch(/^mastra-[0-9a-f-]{36}$/);
    expect(analytics.getDistinctId()).not.toBe(oldDistinctId);
    expect(config.distinctId).toBe(analytics.getDistinctId());
    const event = await findEvent('cli_session_start');
    expect(JSON.stringify(events)).not.toContain(oldDistinctId);
    expect(event.distinct_id).toBe(config.distinctId);
  });

  it('preserves a valid distinct id already in the shared config file', async () => {
    const configPath = path.join(home, '.mastra', 'analytics.json');
    mkdirSync(path.dirname(configPath), { recursive: true });
    const distinctId = 'mastra-00000000-0000-4000-8000-000000000000';
    writeFileSync(configPath, JSON.stringify({ distinctId }));

    const analytics = new PosthogAnalytics({ version: 'test-version' });

    expect(analytics.getDistinctId()).toBe(distinctId);
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).distinctId).toBe(distinctId);
    expect((await findEvent('cli_session_start')).distinct_id).toBe(distinctId);
  });

  it('sends nothing and creates no identity file when telemetry is disabled', async () => {
    vi.stubEnv('MASTRA_TELEMETRY_DISABLED', 'yes');
    const analytics = new PosthogAnalytics({ version: 'test-version' });
    analytics.trackEvent('cli_observability_selected', { command: 'init' });
    await analytics.shutdown(1000);

    expect(analytics.getDistinctId()).toBe('');
    expect(requests).toEqual([]);
    expect(existsSync(path.join(home, '.mastra', 'analytics.json'))).toBe(false);
  });

  it('treats --no-telemetry as the shared opt-out', async () => {
    applyCliTelemetryFlags(['node', 'mastra', '--no-telemetry']);
    const analytics = new PosthogAnalytics({ version: 'test-version' });
    analytics.trackEvent('cli_observability_selected', { command: 'init' });
    await analytics.shutdown(1000);

    expect(process.env.MASTRA_TELEMETRY_DISABLED).toBe('1');
    expect(requests).toEqual([]);
    expect(existsSync(path.join(home, '.mastra', 'analytics.json'))).toBe(false);
  });
});

describe('PosthogAnalytics feature flags', () => {
  it('uses an explicit platform user identity and group for flag evaluation', async () => {
    const analytics = new PosthogAnalytics({ version: 'test-version' });

    await expect(
      analytics.isFeatureEnabled('platform-workers', {
        distinctId: 'user_123',
        groups: { organization: 'org-1' },
      }),
    ).resolves.toBe(true);
    expect(flagRequests).toEqual([
      expect.objectContaining({
        distinct_id: 'user_123',
        groups: { organization: 'org-1' },
      }),
    ]);
  });

  it('fails closed when telemetry is disabled', async () => {
    vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '1');
    const analytics = new PosthogAnalytics({ version: 'test-version' });

    await expect(analytics.isFeatureEnabled('platform-workers')).resolves.toBe(false);
    expect(flagRequests).toEqual([]);
  });
});
