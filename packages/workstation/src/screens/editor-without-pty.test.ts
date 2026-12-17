import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resourceId, startTestPlatform } from '../test-server.js';
import { fixtureMastraCode, renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

// What an install without this platform's prebuilt PTY binary sees: the binding throws on load.
vi.mock('@lydell/node-pty', () => {
  throw new Error("Cannot find module '@lydell/node-pty-darwin-arm64'");
});

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');
const see = (app: TestApp, text: string) => vi.waitFor(() => expect(frame(app)).toContain(text), { timeout: 15_000 });

describe('the editor without a PTY binding', () => {
  it('leaves the Workstation working and says why the editor is off', async () => {
    server = await startTestPlatform();
    const app = renderApp({ platform: server.platform, resourceId }, { columns: 120, rows: 40 });
    apps.push(app);
    await see(app, "doesn't say how to start Mastra Code");

    app.stdin.write('\x05');
    await see(app, `need a native terminal binding for ${process.platform}-${process.arch}`);
    // Nothing was made for an editor that can't open.
    expect(server.sandboxes.ids()).toEqual([]);

    app.stdin.write('\x1c');
    await see(app, "doesn't say how to start Mastra Code");
  });

  it('says why Mastra Code is off, and leaves the rest of the Workstation working', async () => {
    server = await startTestPlatform();
    const mastraCode = fixtureMastraCode(server.gateway);
    const app = renderApp(
      { platform: server.platform, resourceId, mastraCode: mastraCode.options },
      { columns: 120, rows: 40 },
    );
    apps.push(app);
    await see(
      app,
      `Terminal panes (Mastra Code and the editor) need a native terminal binding for ${process.platform}-${process.arch}`,
    );

    app.stdin.write('\x01');
    await see(app, 'Managed agents');
  });
});
