import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { fixtureMastraCode, renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = { escape: '\x1b', ctrlBackslash: '\x1c', shiftEnter: '\x1b[13;2u' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
// The caller's own Gateway settings would otherwise reach the Mastra Code under test, which checks the
// Workstation sets none of them.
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

async function open() {
  server = await startTestPlatform();
  const mastraCode = fixtureMastraCode();
  const app = renderApp(
    { platform: server.platform, resourceId, mastraCode: mastraCode.options },
    { columns: 140, rows: 40 },
  );
  apps.push(app);
  return { app, sent: mastraCode.sent };
}

describe('Mastra Code section', { timeout: 60_000 }, () => {
  it('starts Mastra Code for the project, and gives it every key, Shift+Enter included', async () => {
    const { app, sent } = await open();
    await see(app, 'Fixture Mastra Code');
    // The project, the person and the organization the Workstation has open.
    expect(frame(app)).toContain(`project ${projectId} org local-org resource ${resourceId}`);
    // Its models are its own to choose: the Workstation doesn't set a Gateway, a key or a model.
    expect(frame(app)).toContain('gateway - key -');
    expect(frame(app)).toContain('model -');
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

  it('explains that a launcher without a way to start Mastra Code can’t show it', async () => {
    server = await startTestPlatform();
    const app = renderApp({ platform: server.platform, resourceId });
    apps.push(app);
    await see(app, "This launcher doesn't say how to start Mastra Code");
    expect(frame(app)).not.toContain('Enter start Mastra Code');
  });
});
