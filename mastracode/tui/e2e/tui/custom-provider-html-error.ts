import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { McE2eScenario } from './types.js';

const errorPage = `<html><head><title data-note="x > y">Unavailable</title></head><body><p>Capacity < 10 and it's low.</p><p class='a>b'>Try again</p></body></html>`;

let server: ReturnType<typeof createServer> | undefined;

export const customProviderHtmlErrorScenario = {
  name: 'custom-provider-html-error',
  description: 'shows the readable text of an HTML 503 page when testing a custom provider connection',
  testName: 'shows HTML error page text without attribute fragments in /custom-providers test connection',
  async prepare({ appDataDir }) {
    server = createServer((_request, response) => {
      response.writeHead(503, { 'content-type': 'text/html' });
      response.end(errorPage);
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const settingsPath = join(appDataDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as any;
    settings.customProviders = [
      { name: 'Html Endpoint', url: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-html-error-e2e', models: ['m'] },
    ];
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  },
  async run({ terminal, runtime }) {
    try {
      runtime.startLiveOutput(terminal);
      await runtime.waitForScreenText(/Project:\s+mastra/i, terminal);
      terminal.submit('/custom-providers');
      await runtime.waitForScreenText(/Html Endpoint/i, terminal, 8_000);
      terminal.write('\x1b[B\r');
      await runtime.waitForScreenText(/Manage provider: Html Endpoint/i, terminal, 8_000);
      // Manage menu rows: Add model, Remove model, Edit provider, Delete provider, Test connection.
      terminal.write(`${'\x1b[B'.repeat(4)}\r`);
      await runtime.waitForScreenText(/Unavailable: Capacity < 10 and it's low\. Try again/, terminal, 8_000);
      await runtime.waitForScreenTextAbsent(/y">|b'>/, terminal, 2_000);
      terminal.keyCtrlC();
    } finally {
      await new Promise(resolve => server?.close(resolve));
    }
  },
} satisfies McE2eScenario;
