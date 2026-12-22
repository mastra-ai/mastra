import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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

import { createMastraCodeAnalytics } from '../analytics.js';

interface SinkEvent {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
}

let server: Server;
let events: SinkEvent[];
let requests: string[];
let home: string;

async function startSink(): Promise<string> {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      requests.push(`${request.method} ${request.url ?? ''}`);
      let decoded = Buffer.concat(chunks);
      if (request.headers['content-encoding'] === 'gzip') {
        try {
          decoded = gunzipSync(decoded);
        } catch {
          // Parse whatever arrived if the body was not gzip.
        }
      }
      try {
        const body = JSON.parse(decoded.toString('utf-8')) as { batch?: SinkEvent[]; event?: string };
        const batch = Array.isArray(body.batch) ? body.batch : body.event ? [body as unknown as SinkEvent] : [];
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
  home = mkdtempSync(path.join(os.tmpdir(), 'mastracode-analytics-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '');
  vi.stubEnv('MASTRA_CLI_DISTINCT_ID', '');
  events = [];
  requests = [];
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
  rmSync(home, { recursive: true, force: true });
});

describe('createMastraCodeAnalytics', () => {
  it('sends events through the shared core client with the install id', async () => {
    const analytics = createMastraCodeAnalytics({ version: 'test-version' });
    analytics.capture('mastracode_session_started', { mode: 'interactive' });

    const event = await findEvent('mastracode_session_started');
    expect(event.distinct_id).toMatch(/^mastra-[0-9a-f-]{36}$/);
    expect(event.properties).toMatchObject({
      mastraSource: 'mastracode',
      version: 'test-version',
      mode: 'interactive',
      sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      $process_person_profile: false,
      platform_hosted: false,
    });
    expect(event.properties).not.toHaveProperty('machineId');
    expect(event.properties).not.toHaveProperty('machine_id');
  });

  it('routes command and prompt helpers to their event names', async () => {
    const analytics = createMastraCodeAnalytics({ version: 'test-version' });
    analytics.trackCommand('models');
    analytics.trackInteractivePrompt('ask_user');

    expect((await findEvent('mastracode_command_used')).properties).toMatchObject({ command: 'models' });
    expect((await findEvent('mastracode_interactive_prompt_shown')).properties).toMatchObject({
      promptType: 'ask_user',
    });
  });

  it('returns a noop client and sends nothing when telemetry is disabled', async () => {
    vi.stubEnv('MASTRA_TELEMETRY_DISABLED', 'true');
    const analytics = createMastraCodeAnalytics({ version: 'test-version' });

    expect(analytics.isEnabled()).toBe(false);
    expect(() => analytics.capture('mastracode_session_started')).not.toThrow();
    expect(() => analytics.trackCommand('models')).not.toThrow();
    expect(() => analytics.trackInteractivePrompt('ask_user')).not.toThrow();
    await expect(analytics.shutdown()).resolves.toBeUndefined();

    expect(requests).toEqual([]);
    expect(existsSync(path.join(home, '.mastra', 'analytics.json'))).toBe(false);
  });

  it('flushes pending events on shutdown', async () => {
    const analytics = createMastraCodeAnalytics({ version: 'test-version' });
    analytics.capture('mastracode_model_changed', { model: 'test-model' });
    await analytics.shutdown();

    expect(await findEvent('mastracode_model_changed')).toBeDefined();
  });
});
