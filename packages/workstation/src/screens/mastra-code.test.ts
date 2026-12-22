import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { fixtureMastraCode, renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = { escape: '\x1b', ctrlBackslash: '\x1c', shiftEnter: '\x1b[13;2u' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
// The caller's own Gateway settings would otherwise reach the Mastra Code under test.
const gatewayEnv = ['MASTRA_GATEWAY_API_KEY', 'MASTRA_GATEWAY_URL', 'MASTRACODE_MODEL_ID'];
const savedEnv = Object.fromEntries(gatewayEnv.map(name => [name, process.env[name]]));
beforeEach(() => {
  for (const name of gatewayEnv) delete process.env[name];
});
afterEach(async () => {
  for (const name of gatewayEnv) if (savedEnv[name] !== undefined) process.env[name] = savedEnv[name];
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');

async function see(app: TestApp, expected: string | RegExp) {
  try {
    await vi.waitFor(() => expect(frame(app)).toMatch(expected), { timeout: 15_000 });
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function open(gateway?: { gatewayUrl: string; gatewayApiKey?: string }, keyStore?: Record<string, string>) {
  server = await startTestPlatform();
  const mastraCode = fixtureMastraCode(gateway ?? server.gateway);
  const saved: Record<string, { keyId: string; apiKey: string }> = {};
  const app = renderApp(
    {
      platform: server.platform,
      resourceId,
      mastraCode: {
        ...mastraCode.options,
        ...(keyStore
          ? {
              keyStore: {
                load: id => keyStore[id],
                save: (id, key) => {
                  saved[id] = key;
                },
              },
            }
          : {}),
      },
    },
    { columns: 140, rows: 40 },
  );
  apps.push(app);
  return { app, sent: mastraCode.sent, saved };
}

describe('Mastra Code section', { timeout: 60_000 }, () => {
  it('starts Mastra Code for the project on its Gateway, and gives it every key, Shift+Enter included', async () => {
    const { app, sent } = await open();
    await see(app, 'Fixture Mastra Code');
    // The project, the person and the organization the Workstation has open, the Gateway and its model.
    expect(frame(app)).toContain(`project ${projectId} org local-org resource ${resourceId}`);
    expect(frame(app)).toContain(`gateway ${server!.gateway.gatewayUrl} key gateway-key`);
    expect(frame(app)).toContain('model mastra/openai/gpt-5-mini');
    expect(frame(app)).toMatch(/ ▸ Mastra Code +│/);
    // Where it runs: the directory the Workstation started in.
    expect(frame(app)).toMatch(new RegExp(`│ This machine · \\S*${basename(process.cwd())}$`, 'm'));
    expect(frame(app)).toContain('Ctrl+\\ navigation · Ctrl+Q quit');

    // Keys the Workstation would otherwise act on reach Mastra Code: 2 jumps to Traces from the rail.
    app.stdin.write('2 and a');
    app.stdin.write(keys.shiftEnter);
    app.stdin.write('second line');
    await see(app, 'second line');
    app.stdin.write('\r');
    await see(app, 'sent "2 and a\\nsecond line"');
    expect(sent()).toEqual(['2 and a\nsecond line']);
  });

  it('hands the keys back on Ctrl+\\ and keeps Mastra Code running while you go elsewhere', async () => {
    const { app, sent } = await open();
    await see(app, 'Fixture Mastra Code');
    app.stdin.write('first\r');
    await see(app, 'sent "first"');

    app.stdin.write(keys.ctrlBackslash);
    await see(app, '↑↓ move · Enter open');
    expect(frame(app)).toContain('Ctrl+E editor · Ctrl+D diff');
    app.stdin.write('2');
    await see(app, '│ Traces');

    // Back on the section (8), the same Mastra Code is there, with what it showed.
    app.stdin.write('8');
    await see(app, 'sent "first"');
    // From the rail, Enter gives Mastra Code the keys again.
    app.stdin.write('\r');
    await see(app, 'Ctrl+\\ navigation');
    app.stdin.write('second\r');
    await see(app, 'sent "second"');
    expect(sent()).toEqual(['first', 'second']);
  });

  it('says when Mastra Code stops, and Enter starts it again', async () => {
    const { app, sent } = await open();
    await see(app, 'Fixture Mastra Code');
    app.stdin.write('/crash\r');
    await see(app, 'Mastra Code stopped (exit 3). Enter starts it again.');
    expect(frame(app)).toContain('Enter start Mastra Code');

    app.stdin.write('\r');
    await see(app, 'Fixture Mastra Code');
    app.stdin.write('/exit\r');
    await see(app, 'Mastra Code exited. Enter starts it again.');
    expect(sent()).toEqual(['/crash', '/exit']);
  });

  it('creates a Gateway key for itself once, and keeps it for the project', async () => {
    const { app, saved } = await open({ gatewayUrl: 'http://127.0.0.1:1/gateway' }, {});
    // No key configured or stored: one is created for the project and handed to Mastra Code.
    await see(app, 'key created-gateway-key-1');
    expect(frame(app)).toContain('Created the "Mastra Workstation" Gateway key');
    expect(server!.gatewayKeys.created).toEqual([
      {
        projectId,
        body: expect.objectContaining({
          label: 'Mastra Workstation',
          spendLimit: { limitUsd: '25', reset: { every: 1, unit: 'month' } },
        }),
      },
    ]);
    expect(saved).toEqual({ [projectId]: { keyId: 'wk-1', apiKey: 'created-gateway-key-1' } });

    // A restart reuses it.
    app.stdin.write('/exit\r');
    await see(app, 'Enter starts it again');
    app.stdin.write('\r');
    await see(app, 'key created-gateway-key-1');
    expect(server!.gatewayKeys.created).toHaveLength(1);
  });

  it('uses the key it kept for the project instead of creating another', async () => {
    const { app } = await open({ gatewayUrl: 'http://127.0.0.1:1/gateway' }, { [projectId]: 'kept-key' });
    await see(app, 'key kept-key');
    expect(server!.gatewayKeys.created).toEqual([]);
  });

  it('says why Mastra Code can’t start when creating its key fails, and Enter tries again', async () => {
    server = await startTestPlatform();
    server.gatewayKeys.failNextCreate = 403;
    const mastraCode = fixtureMastraCode({ gatewayUrl: 'http://127.0.0.1:1/gateway' });
    const app = renderApp({ platform: server.platform, resourceId, mastraCode: mastraCode.options });
    apps.push(app);
    await see(app, 'No Gateway key is configured and creating one failed');
    expect(frame(app)).toContain('Set MASTRA_GATEWAY_API_KEY');
    app.stdin.write('\r');
    await see(app, 'key created-gateway-key-1');
  });

  it('explains that a launcher without a way to start Mastra Code can’t show it', async () => {
    server = await startTestPlatform();
    const app = renderApp({ platform: server.platform, resourceId });
    apps.push(app);
    await see(app, "This launcher doesn't say how to start Mastra Code");
    expect(frame(app)).not.toContain('Enter start Mastra Code');
  });
});
