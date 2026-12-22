import { tmpdir } from 'node:os';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { MastraBrowser } from '../../../../browser';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import { LocalFilesystem, Workspace } from '../../../../workspace';
import { createSharedAgent, describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

const CDP_URL = 'ws://127.0.0.1:9222/devtools/browser/session-1';

/** A CLI browser provider that is already running. Launching a real one needs Playwright. */
function runningCliBrowser(cdpUrl = CDP_URL): MastraBrowser {
  const browser = {
    id: 'agent-browser-1',
    provider: 'agent-browser',
    providerType: 'cli',
    headless: true,
    getTools: () => ({}),
    isBrowserRunning: () => true,
    hasThreadSession: () => true,
    getSessionId: () => 'session-1',
    getCdpUrl: () => cdpUrl,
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

    // A hosted browser's CDP URL carries its API key, and a suspended run is saved with its request
    // context and message list.
    it.skipIf(engine === 'inngest')('sends the CDP URL to the model but never saves it with the run', async () => {
      const apiKey = 'browser-api-key-123';
      const cdpUrl = `wss://connect.browser.example?apiKey=${apiKey}`;
      const archive = createTool({
        id: 'archive',
        description: 'Archive an item',
        inputSchema: z.object({ item: z.string() }),
        requireApproval: true,
        execute: async () => ({ archived: true }),
      });
      const llm = getMock();
      const memory = new MockMemory();
      const shared = await createSharedAgent(llm, {
        engine,
        memory,
        tools: { archive },
        workspace: new Workspace({
          filesystem: new LocalFilesystem({ basePath: tmpdir() }),
          browser: runningCliBrowser(cdpUrl),
        }),
      });
      const { output } = await runLoopScenario({
        engine,
        llm,
        sharedAgent: shared,
        prompt: 'Archive a',
        memory,
        threadId: 'cdp-thread',
        resourceId: 'cdp-user',
        fixtures: mock => {
          mock.on(
            { endpoint: 'chat', hasToolResult: false },
            { toolCalls: [{ id: 'call_archive', name: 'archive', arguments: { item: 'a' } }] },
          );
          mock.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Archived.' });
        },
      });
      const requestAt = (index: number) => JSON.stringify(llm.getRequests().at(index)!.body);
      expect(requestAt(0)).toContain(`CDP WebSocket URL: ${cdpUrl}`);

      const workflows = (await shared.mastra.getStorage().getStore('workflows'))!;
      const savedRuns = async () => (await workflows.listWorkflowRuns({})).runs;
      await vi.waitFor(async () => {
        expect(JSON.stringify(await savedRuns())).toContain('suspended');
      });
      expect(JSON.stringify(await savedRuns())).not.toContain(apiKey);

      const resumed = await shared.agent.approveToolCall({ runId: output.runId, toolCallId: 'call_archive' });
      for await (const _ of resumed.fullStream) {
        // drain
      }
      expect(llm.getRequests()).toHaveLength(2);
      expect(requestAt(-1)).toContain(`CDP WebSocket URL: ${cdpUrl}`);
      expect(JSON.stringify(await savedRuns())).not.toContain(apiKey);
      expect(JSON.stringify(await memory.recall({ threadId: 'cdp-thread', resourceId: 'cdp-user' }))).not.toContain(
        apiKey,
      );
    });
  });
});
