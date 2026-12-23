import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod/v3';
import { createGlobalPatchScope } from './global-patches.js';
import { startMcpOAuthFixtureServer } from './mcp-oauth-fixture.js';
import type { McE2eInProcessApp, McE2eScenario, McE2eTerminal } from './types.js';

let busyCallbackPort: number;

function extractAuthorizationUrl(terminal: McE2eTerminal): string {
  const view = terminal.serialize().view;
  const match = view.match(/http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+/);
  if (!match) {
    throw new Error(`authorization URL not found on screen:\n${view}`);
  }
  return match[0];
}

export const mcpOauthRegistrationScenario = {
  name: 'mcp-oauth-registration',
  description:
    'Registers a client with an OAuth server that has no metadata document support, while the preferred callback port is busy.',
  testName: 'registers an OAuth client and signs in on a fallback callback port',
  projectFixture: 'long-branch',
  prepare({ projectDir }) {
    mkdirSync(join(projectDir, '.mastracode'), { recursive: true });
  },
  async inProcessApp({ projectDir, startMastraCodeApp }): Promise<McE2eInProcessApp> {
    const patches = createGlobalPatchScope();
    // Never spawn a real browser from the e2e run — the harness fetches the URL.
    patches.setEnv('MASTRA_MCP_OAUTH_NO_BROWSER', '1');
    const fixtureServer = await startMcpOAuthFixtureServer({
      name: 'mc-e2e-oauth-registration-mcp',
      dynamicRegistration: true,
      registerTools: server => {
        server.tool(
          'oauth_probe',
          'Return the deterministic MCP OAuth e2e probe payload.',
          { label: z.string().default('oauth') },
          input => ({
            content: [{ type: 'text', text: `MC_MCP_OAUTH_TOOL:${String(input.label)}:ok` }],
          }),
        );
      },
    });

    // Keep the preferred callback port busy so the flow uses a fallback URL,
    // which the server only accepts if it was registered.
    const portBlocker = createServer();
    busyCallbackPort = await new Promise<number>((resolve, reject) => {
      portBlocker.once('error', reject);
      portBlocker.listen(0, '127.0.0.1', () => resolve((portBlocker.address() as { port: number }).port));
    });
    const closeServers = async () => {
      await new Promise(resolve => portBlocker.close(resolve));
      await fixtureServer.close();
    };
    writeFileSync(
      join(projectDir, '.mastracode', 'mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            oauth_server: {
              url: fixtureServer.url,
              oauth: { redirectUrl: `http://127.0.0.1:${busyCallbackPort}/callback` },
            },
          },
        },
        null,
        2,
      ),
    );

    try {
      const app = await startMastraCodeApp({
        config: {
          disableHooks: true,
          disableMcp: false,
          unixSocketPubSub: false,
        },
      });

      return {
        stop: async () => {
          try {
            await patches.stopApp(app.stop);
          } finally {
            await closeServers();
          }
        },
      };
    } catch (error) {
      await closeServers();
      patches.restore();
      throw error;
    }
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);

    // Wide terminal so the authorization URL renders unwrapped on one line.
    terminal.resize(400, 50);

    // A server that only needs OAuth is a notification, not an error: the
    // startup line names the server and points at /mcp instead of dumping the
    // raw connect failure.
    await runtime.waitForScreenText(
      /MCP: .*"oauth_server" needs authentication .* run \/mcp to authenticate/i,
      terminal,
      15_000,
    );
    await runtime.waitForScreenTextAbsent(/MCP: Failed to connect to "oauth_server"/i, terminal, 2_000);

    terminal.submit('/mcp');
    await runtime.waitForScreenText(/Manage MCP servers/i, terminal, 8_000);
    await runtime.waitForScreenText(/oauth_server\s+\S+ needs auth \[http\]/i, terminal, 8_000);

    // Open the sub-menu; Authenticate is the first action.
    terminal.write('\r');
    await runtime.waitForScreenText(/Authenticate/i, terminal, 8_000);
    terminal.write('\r');

    // Starting the flow auto-opens the "Cancel authentication" sub-menu; the
    // first Esc closes that sub-menu, the second closes the selector overlay so
    // the printed authorization URL is visible on screen.
    await runtime.waitForScreenText(/Cancel authentication/i, terminal, 8_000);
    terminal.write('\x1b');
    terminal.write('\x1b');
    await runtime.waitForScreenTextAbsent(/Manage MCP servers/i, terminal, 8_000);
    await runtime.waitForScreenText(/MCP: To authenticate "oauth_server", open:/i, terminal, 15_000);

    // Act as the browser: follow the authorize redirect back to the loopback
    // callback server started by the client's OAuth flow.
    const authorizationUrl = extractAuthorizationUrl(terminal);

    const params = new URL(authorizationUrl).searchParams;
    const clientId = params.get('client_id');
    if (!clientId?.startsWith('mc-e2e-client-')) {
      throw new Error(`expected a registered client_id, got: ${clientId}`);
    }
    const redirectUri = params.get('redirect_uri');
    if (!redirectUri || new URL(redirectUri).port === String(busyCallbackPort)) {
      throw new Error(`expected a fallback redirect_uri, got: ${redirectUri}`);
    }

    const callbackResponse = await fetch(authorizationUrl, { redirect: 'follow' });
    if (!callbackResponse.ok) {
      throw new Error(`OAuth callback failed: HTTP ${callbackResponse.status}`);
    }

    await runtime.waitForScreenText(/MCP: Authenticated "oauth_server" — 1 tool\(s\)/i, terminal, 15_000);

    terminal.submit('/mcp');
    await runtime.waitForScreenText(/oauth_server\s+\S+ connected \[http\].*1 tools/i, terminal, 8_000);
    runtime.printScreen('mcp selector after oauth registration', terminal);
    terminal.write('\x1b');
    await runtime.waitForScreenTextAbsent(/Manage MCP servers/i, terminal, 8_000);
    terminal.keyCtrlC();
  },
} satisfies McE2eScenario;
