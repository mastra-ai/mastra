import { tmpdir } from 'node:os';

import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { MastraBrowser } from '../../browser';
import { BrowserContextProcessor } from '../../browser/processor';
import { MockMemory } from '../../memory/mock';
import { createTool } from '../../tools';
import { Workspace, LocalFilesystem } from '../../workspace';
import { Agent } from '../agent';

function createMockModel() {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop' as const,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      text: 'OK',
      content: [{ type: 'text' as const, text: 'OK' }],
      warnings: [],
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-delta', textDelta: 'OK' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 20 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
    }),
  });
}

function createMockBrowser(
  toolNames: string[] = ['browser_navigate', 'browser_snapshot'],
  options: { headless?: boolean; provider?: string; id?: string } = {},
): MastraBrowser {
  const tools: Record<string, any> = {};
  for (const name of toolNames) {
    tools[name] = createTool({
      id: name,
      description: `Mock ${name}`,
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      execute: async () => ({ ok: true }),
    });
  }

  const browserId = options.id ?? 'mock-browser-id';

  return {
    id: browserId,
    providerType: 'sdk' as const,
    provider: options.provider ?? 'mock',
    headless: options.headless ?? true,
    getTools: () => tools,
    getInputProcessors: vi.fn().mockReturnValue([]),
    isBrowserRunning: vi.fn().mockReturnValue(true),
    hasThreadSession: vi.fn().mockReturnValue(true),
    getSessionId: vi
      .fn()
      .mockImplementation((threadId?: string) => (threadId ? `${browserId}:${threadId}` : browserId)),
    getCurrentUrl: vi.fn().mockResolvedValue('https://example.com'),
    getBrowserState: vi.fn().mockResolvedValue({
      tabs: [{ url: 'https://example.com', title: 'Example' }],
      activeTabIndex: 0,
    }),
    startScreencast: vi.fn().mockResolvedValue({ on: vi.fn(), stop: vi.fn() }),
    startScreencastIfBrowserActive: vi.fn().mockResolvedValue(null),
    injectMouseEvent: vi.fn().mockResolvedValue(undefined),
    injectKeyboardEvent: vi.fn().mockResolvedValue(undefined),
  } as unknown as MastraBrowser;
}

describe('Agent browser integration', () => {
  describe('browser getter', () => {
    it('returns undefined when no browser is configured', () => {
      const agent = new Agent({
        id: 'test-agent' as const,
        name: 'test-agent',
        instructions: 'test',
        model: createMockModel(),
      });
      expect(agent.browser).toBeUndefined();
    });

    it('returns the configured browser toolset', () => {
      const browser = createMockBrowser();
      const agent = new Agent({
        id: 'test-agent' as const,
        name: 'test-agent',
        instructions: 'test',
        model: createMockModel(),
        browser,
      });
      expect(agent.browser).toBe(browser);
    });
  });

  describe('listTools', () => {
    it('does not include browser tools (they are added at execution time)', async () => {
      const agentTool = createTool({
        id: 'my_tool',
        description: 'Custom tool',
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        execute: async () => ({ ok: true }),
      });

      const browser = createMockBrowser(['browser_navigate', 'browser_click']);
      const agent = new Agent({
        id: 'test-agent' as const,
        name: 'test-agent',
        instructions: 'test',
        model: createMockModel(),
        tools: { my_tool: agentTool },
        browser,
      });

      const tools = (await agent.listTools()) as Record<string, any>;
      // listTools only returns agent-configured tools
      expect(Object.keys(tools)).toContain('my_tool');
      // Browser tools are NOT included in listTools - they're added at execution time
      expect(Object.keys(tools)).not.toContain('browser_navigate');
      expect(Object.keys(tools)).not.toContain('browser_click');
    });
  });

  describe('headless getter', () => {
    it('exposes headless as a typed property', () => {
      const browser = createMockBrowser([], { headless: false });
      expect(browser.headless).toBe(false);

      const headlessBrowser = createMockBrowser([], { headless: true });
      expect(headlessBrowser.headless).toBe(true);
    });
  });

  describe('browser context population', () => {
    it('populates browser context with provider info', () => {
      const browser = createMockBrowser(['browser_navigate'], {
        headless: true,
        provider: 'playwright',
        id: 'test-session-123',
      });

      // Verify the mock browser has the expected properties
      expect(browser.provider).toBe('playwright');
      expect(browser.id).toBe('test-session-123');
      expect(browser.headless).toBe(true);
      expect(browser.isBrowserRunning()).toBe(true);
    });

    it('injects browser context during agent execution', async () => {
      const browser = createMockBrowser(['browser_navigate'], {
        headless: false,
        provider: 'playwright',
        id: 'session-abc',
      });

      const agent = new Agent({
        id: 'browser-agent' as const,
        name: 'browser-agent',
        instructions: 'test',
        model: createMockModel(),
        browser,
      });

      // Execute a generate call - this should inject browser context
      const result = await agent.generate('Hello');

      // Without a threadId, browser context injection calls isBrowserRunning and getBrowserState
      // hasThreadSession is only called when a threadId is provided
      expect(browser.isBrowserRunning).toHaveBeenCalled();
      expect(browser.getBrowserState).toHaveBeenCalled();
      expect(browser.getSessionId).toHaveBeenCalled();

      // Verify the result completed successfully
      expect(result.text).toBe('OK');
    });

    it('runs a memory-less agent with the real browser-context processor', async () => {
      const browser = createMockBrowser(['browser_navigate']);
      const getInputProcessors = vi.fn((configured, options) =>
        MastraBrowser.prototype.getInputProcessors.call(browser, configured, options),
      );
      browser.getInputProcessors = getInputProcessors;

      const model = createMockModel();
      const agent = new Agent({
        id: 'stateless-browser-agent' as const,
        name: 'stateless-browser-agent',
        instructions: 'test',
        model,
        browser,
      });

      // Previously threw: computeStateSignal requires Mastra memory
      const result = await agent.generate('Hello');
      expect(result.text).toBe('OK');
      expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain('You have access to a browser (mock).');

      const [browserProcessor] = getInputProcessors.mock.results[0]!.value;
      expect(browserProcessor.id).toBe('browser-context');
      expect(browserProcessor.computeStateSignal).toBeUndefined();
    });

    it('keeps the browser state signal when the agent has memory', async () => {
      const browser = createMockBrowser(['browser_navigate']);
      const getInputProcessors = vi.fn((configured, options) =>
        MastraBrowser.prototype.getInputProcessors.call(browser, configured, options),
      );
      browser.getInputProcessors = getInputProcessors;

      const agent = new Agent({
        id: 'memory-browser-agent' as const,
        name: 'memory-browser-agent',
        instructions: 'test',
        model: createMockModel(),
        memory: new MockMemory(),
        browser,
      });

      await agent.listInputProcessors();
      const [browserProcessor] = getInputProcessors.mock.results[0]!.value;
      expect(typeof browserProcessor.computeStateSignal).toBe('function');
    });

    it('uses thread-aware browser context when threadId is provided', async () => {
      const browser = createMockBrowser(['browser_navigate'], {
        headless: false,
        provider: 'playwright',
        id: 'session-abc',
      });

      const agent = new Agent({
        id: 'browser-agent' as const,
        name: 'browser-agent',
        instructions: 'test',
        model: createMockModel(),
        browser,
      });

      // Execute with a threadId in memory options
      const result = await agent.generate('Hello', {
        memory: { thread: 'test-thread-123' },
      });

      // With a threadId, browser context injection should also check hasThreadSession
      expect(browser.isBrowserRunning).toHaveBeenCalled();
      expect(browser.hasThreadSession).toHaveBeenCalledWith('test-thread-123');
      expect(browser.getBrowserState).toHaveBeenCalledWith('test-thread-123');
      expect(browser.getSessionId).toHaveBeenCalledWith('test-thread-123');

      // Verify the result completed successfully
      expect(result.text).toBe('OK');
    });

    it('uses thread-aware session ID', () => {
      const browser = createMockBrowser([], { id: 'browser-123' });

      // Without threadId, returns browser ID
      expect(browser.getSessionId()).toBe('browser-123');

      // With threadId, returns composite ID
      expect(browser.getSessionId('thread-456')).toBe('browser-123:thread-456');
    });

    it('continues when browser state lookup fails', async () => {
      const browser = createMockBrowser();
      browser.isBrowserRunning = vi.fn().mockReturnValue(true);
      browser.getBrowserState = vi.fn().mockRejectedValue(new Error('CDP connection lost'));

      const agent = new Agent({
        id: 'test-agent' as const,
        name: 'test-agent',
        instructions: 'test',
        model: createMockModel(),
        browser,
      });

      const result = await agent.generate('Hello');

      // Should not throw, returns degraded state instead of aborting
      expect(result.text).toBe('OK');
      expect(browser.getBrowserState).toHaveBeenCalled();
    });
  });

  describe('prompt-cache stability across processes', () => {
    // Each process gives its browser a new id (agent-browser uses `agent-browser-${Date.now()}`).
    // A new process must send the same system text, or the provider cache after it is lost.
    async function promptFor(options: {
      id: string;
      providerType: 'sdk' | 'cli';
      cdpUrl?: string;
      withThread?: boolean;
    }) {
      const browser = createMockBrowser(['browser_navigate'], {
        id: options.id,
        provider: 'agent-browser',
        headless: false,
      });
      (browser as any).providerType = options.providerType;
      (browser as any).getCdpUrl = vi.fn().mockReturnValue(options.cdpUrl ?? null);
      browser.getInputProcessors = (configured, processorOptions) =>
        MastraBrowser.prototype.getInputProcessors.call(browser, configured, processorOptions);

      // Agent.browser takes SDK providers only. A CLI provider sits on the workspace, and its
      // browser-context processor is registered by hand.
      const browserConfig =
        options.providerType === 'cli'
          ? {
              workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: tmpdir() }), browser }),
              inputProcessors: [new BrowserContextProcessor()],
            }
          : { browser };

      const model = createMockModel();
      const agent = new Agent({
        id: 'cache-browser-agent' as const,
        name: 'cache-browser-agent',
        instructions: 'test',
        model,
        memory: new MockMemory(),
        ...browserConfig,
      });
      await agent.generate(
        'Hello',
        options.withThread === false ? {} : { memory: { thread: 'thread-1', resource: 'resource-1' } },
      );

      const prompt = model.doGenerateCalls[0]!.prompt as Array<{ role: string; content: unknown }>;
      const system = prompt.filter(message => message.role === 'system').map(message => JSON.stringify(message));
      const rest = prompt.filter(message => message.role !== 'system').map(message => JSON.stringify(message));
      return { system: system.join('\n'), rest: rest.join('\n') };
    }

    it('sends identical system text when only the browser session id differs', async () => {
      const first = await promptFor({ id: 'agent-browser-1000', providerType: 'sdk' });
      const second = await promptFor({ id: 'agent-browser-2000', providerType: 'sdk' });

      expect(first.system.includes('agent-browser-1000'), 'session id leaked into system text').toBe(false);
      expect(first.system === second.system, 'system text differs between processes').toBe(true);
      expect(first.rest.includes('Session ID: agent-browser-1000:thread-1'), 'session id missing from state').toBe(
        true,
      );
    });

    it('keeps the session id in the prompt when memory has no thread to carry the state', async () => {
      // Memory is configured but this call names no thread, so the runner skips the state signal.
      const { system } = await promptFor({ id: 'agent-browser-1000', providerType: 'sdk', withThread: false });
      expect(system.includes('Session ID: agent-browser-1000'), 'session id missing from the prompt').toBe(true);
    });

    it('keeps the CLI CDP URL in system text and out of the thread state', async () => {
      // A CDP URL can carry credentials. State signals are stored on the thread and streamed to
      // clients, so the URL stays in the system message only.
      const cdpUrl = 'wss://connect.example.test/?apiKey=secret-token';
      const first = await promptFor({ id: 'agent-browser-1000', providerType: 'cli', cdpUrl });
      const second = await promptFor({ id: 'agent-browser-2000', providerType: 'cli', cdpUrl });

      expect(first.system.includes(`CDP WebSocket URL: ${cdpUrl}`), 'CDP URL missing from system text').toBe(true);
      expect(first.system === second.system, 'system text differs between processes').toBe(true);
      expect(first.rest.includes('secret-token'), 'CDP URL reached the thread state').toBe(false);
    });
  });
});
