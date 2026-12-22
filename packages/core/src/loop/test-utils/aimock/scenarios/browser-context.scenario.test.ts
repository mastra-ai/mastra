import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { MastraBrowser } from '../../../../browser';
import { MockMemory } from '../../../../memory/mock';
import { LocalFilesystem, Workspace } from '../../../../workspace';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

const CDP_URL = 'ws://127.0.0.1:9222/devtools/browser/session-1';

/** A CLI browser provider that is already running. Launching a real one needs Playwright. */
function runningCliBrowser(): MastraBrowser {
  const browser = {
    id: 'agent-browser-1',
    provider: 'agent-browser',
    providerType: 'cli',
    headless: true,
    getTools: () => ({}),
    isBrowserRunning: () => true,
    hasThreadSession: () => true,
    getSessionId: () => 'session-1',
    getCdpUrl: () => CDP_URL,
    getLastBrowserState: () => undefined,
    getBrowserState: async () => ({
      tabs: [{ url: 'https://example.com/pricing', title: 'Pricing' }],
      activeTabIndex: 0,
    }),
    getCurrentUrl: async () => 'https://example.com/pricing',
    close: async () => {},
  } as unknown as MastraBrowser;
  browser.getInputProcessors = (configured, options) =>
    MastraBrowser.prototype.getInputProcessors.call(browser, configured, options);
  return browser;
}

describe('AIMock loop scenario: browser context', () => {
  describeForAllEngines('agent with a browser on its workspace', engine => {
    const getMock = useLoopScenarioAimock();

    it.skipIf(engine === 'inngest')('tells the model about the browser and how to reach it', async () => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: 'The pricing page is open.' });
      const { agent } = await createSharedAgent(llm, {
        engine,
        workspace: new Workspace({
          filesystem: new LocalFilesystem({ basePath: tmpdir() }),
          browser: runningCliBrowser(),
        }),
      });

      const result = await agent.stream('Open the pricing page.');
      const output = 'output' in result ? (result.output as typeof result) : result;
      await output.consumeStream();

      const system = JSON.stringify(
        (llm.getRequests()[0]!.body as { messages: Array<{ role: string }> }).messages.filter(
          message => message.role === 'system',
        ),
      );
      expect(system).toContain('You have access to a browser (agent-browser).');
      expect(system).toContain(`CDP WebSocket URL: ${CDP_URL}`);
    });

    it.skipIf(engine === 'inngest')('tells the model the session through browser state on a thread', async () => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: 'The pricing page is open.' });
      const { agent } = await createSharedAgent(llm, {
        engine,
        memory: new MockMemory(),
        workspace: new Workspace({
          filesystem: new LocalFilesystem({ basePath: tmpdir() }),
          browser: runningCliBrowser(),
        }),
      });

      const result = await agent.stream('Open the pricing page.', {
        memory: { thread: 'browsing', resource: 'user-1' },
      });
      const output = 'output' in result ? (result.output as typeof result) : result;
      await output.consumeStream();

      const messages = (llm.getRequests()[0]!.body as { messages: Array<{ role: string }> }).messages;
      const system = JSON.stringify(messages.filter(message => message.role === 'system'));
      const conversation = JSON.stringify(messages.filter(message => message.role !== 'system'));
      expect(system).toContain('You have access to a browser (agent-browser).');
      expect(system).not.toContain('Session ID: session-1');
      expect(conversation).toContain('Session ID: session-1');
    });
  });
});
