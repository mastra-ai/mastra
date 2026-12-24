import { mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTelemetryDistinctId, resetTelemetryIdentityForTests } from './identity';
import {
  __setTelemetryTransportForTests,
  captureEEEvent,
  captureProductEvent,
  captureProductEventImmediate,
  flushTelemetry,
  isProductFeatureEnabled,
  getTelemetrySetting,
  isTelemetryEnabled,
  setTelemetryEnabled,
  shutdownTelemetry,
} from './posthog';

interface SinkEvent {
  event: string;
  distinct_id?: string;
  properties?: Record<string, unknown>;
}

interface Sink {
  url: string;
  events: SinkEvent[];
  requests: string[];
  flagResponse: { status: number; body: unknown };
  waitForEvents(count: number): Promise<void>;
  close(): Promise<void>;
}

async function startSink(): Promise<Sink> {
  const events: SinkEvent[] = [];
  const requests: string[] = [];
  const flagResponse: Sink['flagResponse'] = {
    status: 200,
    body: { flags: { 'platform-workers': { enabled: true } } },
  };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const url = request.url ?? '';
      requests.push(`${request.method} ${url}`);
      if (url.startsWith('/flags')) {
        response.writeHead(flagResponse.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(flagResponse.body));
        return;
      }
      let raw = Buffer.concat(chunks);
      if (request.headers['content-encoding'] === 'gzip') {
        try {
          raw = gunzipSync(raw);
        } catch {
          // Older and newer posthog-node versions compress differently; both are handled below.
        }
      }
      try {
        const body = JSON.parse(raw.toString('utf-8')) as {
          batch?: SinkEvent[];
          event?: string;
          distinct_id?: string;
          properties?: Record<string, unknown>;
        };
        const batch = Array.isArray(body.batch) ? body.batch : body.event ? [body as SinkEvent] : [];
        for (const item of batch) {
          events.push({ event: item.event, distinct_id: item.distinct_id, properties: item.properties });
        }
      } catch {
        // Ignore bodies this sink cannot parse; tests assert on parsed events.
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"status":1}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    events,
    requests,
    flagResponse,
    async waitForEvents(count: number): Promise<void> {
      const deadline = Date.now() + 5000;
      while (events.length < count && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(events.length).toBeGreaterThanOrEqual(count);
    },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

let sink: Sink;
let home: string;

beforeEach(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), 'mastra-telemetry-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('MASTRA_CLI_DISTINCT_ID', '');
  vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '');
  vi.stubEnv('DO_NOT_TRACK', '');
  vi.stubEnv('MASTRA_TELEMETRY_DEBUG', '');
  vi.stubEnv('MASTRACODE_ANALYTICS_DEBUG', '');
  vi.stubEnv('MASTRA_ORGANIZATION_ID', '');
  vi.stubEnv('MASTRA_PROJECT_ID', '');
  vi.stubEnv('MASTRA_DEPLOYMENT_ID', '');
  sink = await startSink();
  __setTelemetryTransportForTests({ host: sink.url });
  resetTelemetryIdentityForTests();
});

afterEach(async () => {
  await shutdownTelemetry(1000);
  __setTelemetryTransportForTests();
  resetTelemetryIdentityForTests();
  await sink.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('shared telemetry client', () => {
  it.each(['1', 'true', 'yes', 'on', ' Yes '])(
    'sends nothing and creates no identity file when MASTRA_TELEMETRY_DISABLED=%s',
    async value => {
      vi.stubEnv('MASTRA_TELEMETRY_DISABLED', value);
      expect(isTelemetryEnabled()).toBe(false);

      captureProductEvent('cli_command', { command: 'dev' });
      await captureProductEventImmediate('cli_command', { command: 'dev' });

      expect(sink.requests).toEqual([]);
      expect(existsSync(path.join(home, '.mastra', 'analytics.json'))).toBe(false);
    },
  );

  it.each(['1', 'true', 'anything'])('sends nothing and creates no identity file when DO_NOT_TRACK=%s', async value => {
    vi.stubEnv('DO_NOT_TRACK', value);
    expect(getTelemetrySetting()).toEqual({ enabled: false, source: 'DO_NOT_TRACK' });

    captureProductEvent('cli_command', { command: 'dev' });
    await captureProductEventImmediate('cli_command', { command: 'dev' });

    expect(sink.requests).toEqual([]);
    expect(existsSync(path.join(home, '.mastra', 'analytics.json'))).toBe(false);
  });

  it('saves the choice in its own settings file without touching the install id file', async () => {
    const analyticsPath = path.join(home, '.mastra', 'analytics.json');
    const settingsPath = path.join(home, '.mastra', 'telemetry.json');
    mkdirSync(path.dirname(analyticsPath), { recursive: true });
    const analytics = JSON.stringify({ distinctId: 'mastra-00000000-0000-4000-8000-000000000000' });
    writeFileSync(analyticsPath, analytics);

    expect(setTelemetryEnabled(false)).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toEqual({ enabled: false });
    expect(readFileSync(analyticsPath, 'utf-8')).toBe(analytics);
    expect(getTelemetrySetting()).toEqual({ enabled: false, source: 'saved' });

    captureProductEvent('cli_command', { command: 'dev' });
    await captureProductEventImmediate('cli_command', { command: 'dev' });
    expect(sink.requests).toEqual([]);

    setTelemetryEnabled(true);
    expect(getTelemetrySetting()).toEqual({ enabled: true, source: 'saved' });
    captureProductEvent('cli_command', { command: 'dev' });
    await sink.waitForEvents(1);
  });

  it('keeps a saved opt-out when an older release rewrites the install id file', async () => {
    setTelemetryEnabled(false);
    // Older CLIs write only these keys, dropping anything else in analytics.json.
    writeFileSync(
      path.join(home, '.mastra', 'analytics.json'),
      JSON.stringify({ distinctId: 'mastra-00000000-0000-4000-8000-000000000000', sessionId: 'session' }),
    );
    resetTelemetryIdentityForTests();

    expect(getTelemetrySetting()).toEqual({ enabled: false, source: 'saved' });
    await captureProductEventImmediate('cli_command', { command: 'dev' });
    expect(sink.requests).toEqual([]);
  });

  it('reads a choice saved by another process', () => {
    const settingsPath = path.join(home, '.mastra', 'telemetry.json');
    mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ enabled: false }));

    expect(isTelemetryEnabled()).toBe(false);
  });

  it.each([
    ['is not JSON', '{broken'],
    ['has an unexpected value', JSON.stringify({ enabled: 'no' })],
  ])('treats a settings file that %s as opted out', (_case, contents) => {
    const settingsPath = path.join(home, '.mastra', 'telemetry.json');
    mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, contents);

    expect(getTelemetrySetting()).toEqual({ enabled: false, source: 'saved' });
  });

  it.each(['analytics.json', 'telemetry.json'])(
    'sends nothing and leaves %s in place when it exists but cannot be read',
    async fileName => {
      // A directory fails to read with EISDIR, like a root-owned 0600 file fails with EACCES,
      // and works the same when the tests run as root.
      const unreadablePath = path.join(home, '.mastra', fileName);
      mkdirSync(unreadablePath, { recursive: true });

      expect(getTelemetrySetting()).toEqual({ enabled: false, source: 'saved' });
      captureProductEvent('cli_command', { command: 'dev' });
      await captureProductEventImmediate('cli_command', { command: 'dev' });

      expect(sink.requests).toEqual([]);
      expect(getTelemetryDistinctId()).toMatch(/^mastra-/);
      expect(statSync(unreadablePath).isDirectory()).toBe(true);
    },
  );

  it('lets environment variables override the saved choice', () => {
    setTelemetryEnabled(false);
    vi.stubEnv('MASTRA_TELEMETRY_DISABLED', 'false');
    expect(getTelemetrySetting()).toEqual({ enabled: true, source: 'MASTRA_TELEMETRY_DISABLED' });

    setTelemetryEnabled(true);
    vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '');
    vi.stubEnv('DO_NOT_TRACK', '1');
    expect(getTelemetrySetting()).toEqual({ enabled: false, source: 'DO_NOT_TRACK' });
  });

  it.each(['0', 'false', 'no', 'off'])('sends events when MASTRA_TELEMETRY_DISABLED=%s', async value => {
    vi.stubEnv('MASTRA_TELEMETRY_DISABLED', value);

    captureProductEvent('cli_command', { command: 'dev' });
    await sink.waitForEvents(1);
    expect(sink.events[0]?.event).toBe('cli_command');
  });

  it('sends the shared anonymous id and common properties without machine_id', async () => {
    vi.stubEnv('MASTRA_ORGANIZATION_ID', 'org-1');
    vi.stubEnv('MASTRA_PROJECT_ID', 'project-1');
    vi.stubEnv('MASTRA_DEPLOYMENT_ID', 'deployment-1');

    captureProductEvent('cli_command', { command: 'dev' });
    await sink.waitForEvents(1);

    const [event] = sink.events;
    expect(event?.distinct_id).toMatch(/^mastra-[0-9a-f-]{36}$/);
    expect(event?.properties).toEqual(
      expect.objectContaining({
        command: 'dev',
        platform_org_id: 'org-1',
        platform_project_id: 'project-1',
        platform_hosted: true,
        $process_person_profile: false,
        os: process.platform,
        node_version: process.version,
        os_version: os.release(),
      }),
    );
    expect(event?.properties).not.toHaveProperty('machine_id');
    expect(event?.properties).not.toHaveProperty('$ip');
  });

  it('marks self-hosted processes as not hosted and omits unset org and project ids', async () => {
    captureProductEvent('mastracode_session_started');
    await sink.waitForEvents(1);

    const properties = sink.events[0]?.properties ?? {};
    expect(properties.platform_hosted).toBe(false);
    expect(properties).not.toHaveProperty('platform_org_id');
    expect(properties).not.toHaveProperty('platform_project_id');
  });

  it('lets a verified request org override MASTRA_ORGANIZATION_ID', async () => {
    vi.stubEnv('MASTRA_ORGANIZATION_ID', 'env-org');

    captureProductEvent('factory_web_activity', { activity: 'page_view' }, { orgId: 'verified-org' });
    await sink.waitForEvents(1);

    expect(sink.events[0]?.properties?.platform_org_id).toBe('verified-org');
  });

  it('resolves captureImmediate only after delivery and flushTelemetry drains', async () => {
    await captureProductEventImmediate('mastra_model_token_usage_v2', { input_tokens: 1 });
    expect(sink.events.map(event => event.event)).toEqual(['mastra_model_token_usage_v2']);

    captureProductEvent('cli_session_start');
    await flushTelemetry();
    expect(sink.events.map(event => event.event)).toEqual(['mastra_model_token_usage_v2', 'cli_session_start']);
  });

  it('exposes captureEEEvent as an alias that uses the shared identity', async () => {
    captureEEEvent('ee_license_check', { license_valid: true });
    await sink.waitForEvents(1);

    expect(sink.events[0]?.event).toBe('ee_license_check');
    expect(sink.events[0]?.distinct_id).toMatch(/^mastra-[0-9a-f-]{36}$/);
  });

  it('logs only the event name and outcome when debug is enabled', async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    vi.stubEnv('MASTRA_TELEMETRY_DEBUG', '1');

    captureProductEvent('cli_command', { secret: 'do-not-log' });
    await sink.waitForEvents(1);

    expect(writes.join('')).toContain('cli_command');
    expect(writes.join('')).not.toContain('do-not-log');
  });

  it('accepts MASTRACODE_ANALYTICS_DEBUG as a debug alias', () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    vi.stubEnv('MASTRACODE_ANALYTICS_DEBUG', '1');

    captureProductEvent('mastracode_session_started');

    expect(writes.join('')).toContain('mastracode_session_started');
  });

  it('swallows PostHog capture failures', () => {
    __setTelemetryTransportForTests({
      host: sink.url,
      fetch: () => {
        throw new Error('posthog unavailable');
      },
    });

    expect(() => captureProductEvent('cli_command', { command: 'dev' })).not.toThrow();
  });

  it('resolves captureProductEventImmediate when PostHog fails', async () => {
    __setTelemetryTransportForTests({
      host: sink.url,
      fetch: () => Promise.reject(new Error('posthog unavailable')),
    });

    await expect(captureProductEventImmediate('cli_command')).resolves.toBeUndefined();
  });
});

describe('isProductFeatureEnabled', () => {
  it('returns the flag value from the flags endpoint for the install id', async () => {
    await expect(isProductFeatureEnabled('platform-workers')).resolves.toBe(true);
    expect(sink.requests.some(request => request.includes('/flags'))).toBe(true);
  });

  it('evaluates the flag for an explicit platform identity and group', async () => {
    await expect(
      isProductFeatureEnabled('platform-workers', { distinctId: 'user_123', groups: { organization: 'org-1' } }),
    ).resolves.toBe(true);
  });

  it('fails closed when telemetry is disabled', async () => {
    vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '1');

    await expect(isProductFeatureEnabled('platform-workers')).resolves.toBe(false);
    expect(sink.requests).toEqual([]);
  });

  it('fails closed when the flags endpoint errors', async () => {
    sink.flagResponse.status = 500;
    sink.flagResponse.body = { error: 'unavailable' };

    await expect(isProductFeatureEnabled('platform-workers')).resolves.toBe(false);
  });
});
