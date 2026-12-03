import { describe, it, expect, vi } from 'vitest';
import type { MastraDBMessage } from '../agent/message-list';
import { createSignal } from '../agent/signals';
import type { ProcessInputArgs } from '../processors';
import { RequestContext } from '../request-context';
import { BrowserContextProcessor } from './processor';
import type { BrowserContext } from './processor';

describe('BrowserContextProcessor', () => {
  const processor = new BrowserContextProcessor();

  describe('stateSignal option', () => {
    it('exposes computeStateSignal by default', () => {
      expect(typeof processor.computeStateSignal).toBe('function');
    });

    it('omits computeStateSignal when stateSignal is false but still injects context', () => {
      const stateless = new BrowserContextProcessor({ stateSignal: false });
      expect(stateless.computeStateSignal).toBeUndefined();

      const requestContext = new RequestContext();
      requestContext.set('browser', { provider: 'test' } as BrowserContext);
      const result = stateless.processInput(createInputArgs({ requestContext })) as any;
      expect(result.systemMessages).toHaveLength(1);
    });
  });

  // Helper to create minimal args for processInput
  const createInputArgs = (overrides: Partial<ProcessInputArgs> = {}): ProcessInputArgs => ({
    messages: [],
    systemMessages: [],
    messageList: {} as any,
    requestContext: new RequestContext(),
    state: {},
    abort: vi.fn() as any,
    retryCount: 0,
    ...overrides,
  });

  // A thread and resource in the request context let the state signal carry per-process values.
  const threadContext = () => {
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: 'thread-1' }, resourceId: 'resource-1' });
    return requestContext;
  };

  // Helper to create a mock messageList
  const createMockMessageList = (existingMessages: MastraDBMessage[] = []) => {
    const messages = [...existingMessages];
    return {
      get: {
        all: {
          db: () => messages,
        },
      },
      add: vi.fn((msg: MastraDBMessage) => {
        messages.push(msg);
      }),
    };
  };

  describe('processInput', () => {
    it('should return messageList unchanged when no browser context', () => {
      const messageList = { foo: 'bar' } as any;
      const result = processor.processInput(createInputArgs({ messageList }));

      expect(result).toBe(messageList);
    });

    it('should add system message with browser info', () => {
      const requestContext = threadContext();
      const browserCtx: BrowserContext = {
        provider: 'agent-browser',
        sessionId: 'test-session-123',
        headless: false,
      };
      requestContext.set('browser', browserCtx);

      const result = processor.processInput(createInputArgs({ requestContext }));

      expect(result).toHaveProperty('systemMessages');
      const systemMessages = (result as any).systemMessages;
      expect(systemMessages).toHaveLength(1);
      expect(systemMessages[0].role).toBe('system');
      expect(systemMessages[0].content).toContain('agent-browser');
      expect(systemMessages[0].content).toContain('not headless');
      expect(systemMessages[0].content).not.toContain('test-session-123');
    });

    it('keeps the system text identical when the session id changes', () => {
      const contentFor = (sessionId: string) => {
        const requestContext = threadContext();
        requestContext.set('browser', {
          provider: 'agent-browser',
          providerType: 'cli',
          sessionId,
          cdpUrl: 'ws://127.0.0.1:9222/a',
          headless: false,
        });
        return (processor.processInput(createInputArgs({ requestContext })) as any).systemMessages[0].content;
      };

      const first = contentFor('agent-browser-1');
      const second = contentFor('agent-browser-2');
      expect(first === second, 'browser system text changed with the session id').toBe(true);
      // The CDP URL can carry credentials, so it never moves into persisted, client-visible state.
      expect(first.includes('CDP WebSocket URL: ws://127.0.0.1:9222/a'), 'CDP URL missing from system text').toBe(true);
    });

    it('keeps the session id and CDP URL in system text when no thread can carry the state', () => {
      const requestContext = new RequestContext();
      requestContext.set('browser', {
        provider: 'agent-browser',
        providerType: 'cli',
        sessionId: 'agent-browser-1',
        cdpUrl: 'ws://127.0.0.1:9222/a',
      });
      const content = (processor.processInput(createInputArgs({ requestContext })) as any).systemMessages[0].content;
      expect(content).toContain('Session ID: agent-browser-1');
      expect(content).toContain('CDP WebSocket URL: ws://127.0.0.1:9222/a');
    });

    it('keeps the session id and CDP URL in system text when there is no state signal', () => {
      const stateless = new BrowserContextProcessor({ stateSignal: false });
      const requestContext = new RequestContext();
      requestContext.set('browser', {
        provider: 'agent-browser',
        providerType: 'cli',
        sessionId: 'agent-browser-1',
        cdpUrl: 'ws://127.0.0.1:9222/a',
      });
      const content = (stateless.processInput(createInputArgs({ requestContext })) as any).systemMessages[0].content;
      expect(content).toContain('Session ID: agent-browser-1');
      expect(content).toContain('CDP WebSocket URL: ws://127.0.0.1:9222/a');
    });

    it('should not mention headless mode when headless is true', () => {
      const requestContext = new RequestContext();
      const browserCtx: BrowserContext = {
        provider: 'stagehand',
        headless: true,
      };
      requestContext.set('browser', browserCtx);

      const result = processor.processInput(createInputArgs({ requestContext }));

      const systemMessages = (result as any).systemMessages;
      expect(systemMessages[0].content).not.toContain('headless');
    });
  });

  describe('computeStateSignal', () => {
    const createStateArgs = (
      browserCtx?: BrowserContext,
      activeStateSignals: any[] = [],
      options: {
        contextWindow?: { hasSnapshot?: boolean };
        lastSnapshot?: any;
        steps?: any[];
        messageListMessages?: MastraDBMessage[];
      } = {},
    ) => {
      const requestContext = new RequestContext();
      if (browserCtx) requestContext.set('browser', browserCtx);
      return {
        messages: [],
        messageList: createMockMessageList(options.messageListMessages) as any,
        requestContext,
        state: {},
        abort: vi.fn() as any,
        retryCount: 0,
        stepNumber: 0,
        steps: options.steps ?? [],
        resourceId: 'resource-1',
        threadId: 'thread-1',
        activeStateSignals,
        contextWindow: {
          hasSnapshot:
            options.contextWindow?.hasSnapshot ??
            activeStateSignals.some(signal => signal.metadata?.state?.mode === 'snapshot'),
        },
        lastSnapshot:
          options.lastSnapshot ?? activeStateSignals.findLast(signal => signal.metadata?.state?.mode === 'snapshot'),
        deltasSinceSnapshot: activeStateSignals.filter(signal => signal.metadata?.state?.mode === 'delta'),
      };
    };

    it('returns an aggregate browser state snapshot', async () => {
      const result = await processor.computeStateSignal(
        createStateArgs({
          provider: 'agent-browser',
          currentUrl: 'https://example.com',
          pageTitle: 'Example',
          isOpen: true,
          tabCount: 3,
          pageMetadata: { ready: true },
        }),
      );

      expect(result).toEqual(
        expect.objectContaining({
          tagName: 'state',
          contents: expect.stringContaining('Active tab URL: https://example.com'),
          id: 'browser',
          cacheKey: expect.any(String),
          mode: 'snapshot',
          value: expect.objectContaining({ open: true, activeUrl: 'https://example.com', tabCount: 3 }),
          attributes: expect.objectContaining({ type: 'browser' }),
          metadata: expect.objectContaining({
            browser: expect.objectContaining({ open: true, activeUrl: 'https://example.com', tabCount: 3 }),
          }),
        }),
      );
    });

    it('returns metadata-backed deltas when active state exists', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open. 2 open tabs.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, activeUrl: 'https://example.com', pageTitle: 'Example', tabCount: 2 },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            currentUrl: 'https://example.com',
            pageTitle: 'Example',
            isOpen: true,
            tabCount: 3,
          },
          [activeSignal as any],
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          id: 'browser',
          mode: 'delta',
          contents: 'changed: 3 open tabs',
          delta: { tabCount: 3 },
          value: expect.objectContaining({ tabCount: 3 }),
          metadata: expect.objectContaining({
            browser: expect.objectContaining({ tabCount: 3 }),
          }),
        }),
      );
    });

    it('names the session id in the open browser snapshot and keeps the CDP URL out of the state', async () => {
      const result = await processor.computeStateSignal(
        createStateArgs({
          provider: 'agent-browser',
          providerType: 'cli',
          sessionId: 'agent-browser-1',
          cdpUrl: 'wss://connect.example.test/?apiKey=secret-token',
          isOpen: true,
        }),
      );

      expect(result?.contents).toContain('Session ID: agent-browser-1.');
      expect(result?.value).toEqual(expect.objectContaining({ sessionId: 'agent-browser-1' }));
      const serialized = JSON.stringify(result);
      expect(serialized.includes('secret-token'), 'CDP URL reached the persisted state signal').toBe(false);
      expect(serialized.includes('connect.example.test'), 'CDP URL reached the persisted state signal').toBe(false);
    });

    it('does not emit again while the session id and CDP URL stay the same', async () => {
      const ctx: BrowserContext = {
        provider: 'agent-browser',
        providerType: 'cli',
        sessionId: 'agent-browser-1',
        cdpUrl: 'ws://127.0.0.1:9222/a',
        isOpen: true,
      };
      const first = await processor.computeStateSignal(createStateArgs(ctx));
      const active = createSignal({
        type: 'state',
        contents: first!.contents as string,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: first!.cacheKey, mode: 'snapshot', version: 1 },
          browser: first!.value,
        },
      });

      expect(await processor.computeStateSignal(createStateArgs(ctx, [active as any]))).toBeUndefined();
    });

    it('sends no update when only the CDP URL changes', async () => {
      const ctx = (cdpUrl: string): BrowserContext => ({
        provider: 'agent-browser',
        providerType: 'cli',
        sessionId: 'agent-browser-1',
        cdpUrl,
        isOpen: true,
      });
      const first = await processor.computeStateSignal(createStateArgs(ctx('ws://127.0.0.1:9222/a')));
      const active = createSignal({
        type: 'state',
        contents: first!.contents as string,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: first!.cacheKey, mode: 'snapshot', version: 1 },
          browser: first!.value,
        },
      });

      expect(
        await processor.computeStateSignal(createStateArgs(ctx('ws://127.0.0.1:9333/b'), [active as any])),
      ).toBeUndefined();
    });

    it('sends a delta when the session id changes', async () => {
      const active = createSignal({
        type: 'state',
        contents: 'Browser is open.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, sessionId: 'agent-browser-1' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', sessionId: 'agent-browser-2', isOpen: true }, [active as any]),
      );

      expect(result).toEqual(
        expect.objectContaining({ mode: 'delta', contents: 'changed: session ID changed to agent-browser-2' }),
      );
    });

    it('says the session id is gone when an open browser loses it', async () => {
      const active = createSignal({
        type: 'state',
        contents: 'Browser is open.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, sessionId: 'agent-browser-1' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true }, [active as any]),
      );

      expect(result).toEqual(
        expect.objectContaining({ mode: 'delta', contents: 'changed: session ID is no longer available' }),
      );
    });

    it('withdraws the session id when the browser closes, so a reopen without one leaves no stale id', async () => {
      const open = createSignal({
        type: 'state',
        contents: 'Browser is open. Session ID: agent-browser-1.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'open', mode: 'snapshot', version: 1 },
          browser: { open: true, sessionId: 'agent-browser-1' },
        },
      });

      const closed = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false, closeReason: 'agent' }, [open as any]),
      );
      expect(closed).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: browser closed; session ID is no longer available',
        }),
      );

      const closedSignal = createSignal({
        type: 'state',
        contents: closed!.contents as string,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: closed!.cacheKey, version: 2 },
          browser: closed!.value,
        },
      });
      const reopened = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true }, [open as any, closedSignal as any]),
      );
      expect(reopened).toEqual(expect.objectContaining({ mode: 'delta', contents: 'changed: browser opened' }));
      expect((reopened!.value as { sessionId?: string }).sessionId).toBeUndefined();
    });

    it('leaves the session id out of a closed browser state', async () => {
      const closed = createSignal({
        type: 'state',
        contents: 'The browser was closed because the chat process restarted.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { processId: 'old-process', open: false, closeReason: 'process_restart' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          { provider: 'agent-browser', sessionId: 'agent-browser-2', isOpen: false, closeReason: 'process_restart' },
          [closed as any],
        ),
      );
      expect(result).toBeUndefined();
    });

    it('names the session id when the browser opens from a closed state', async () => {
      const closed = createSignal({
        type: 'state',
        contents: 'Browser is closed.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: false, closeReason: 'agent' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', sessionId: 'agent-browser-2', isOpen: true }, [closed as any]),
      );
      expect(result?.contents).toBe('changed: browser opened; session ID changed to agent-browser-2');
    });

    it('refreshes browser state before computing the signal', async () => {
      const result = await processor.computeStateSignal(
        createStateArgs({
          provider: 'agent-browser',
          currentUrl: 'https://stale.example.com',
          pageTitle: 'Stale',
          isOpen: true,
          getState: vi.fn(async () => ({
            currentUrl: 'https://fresh.example.com',
            pageTitle: 'Fresh',
            tabCount: 2,
          })),
        }),
      );

      expect(result).toEqual(
        expect.objectContaining({
          contents: expect.stringContaining('Active tab URL: https://fresh.example.com'),
          value: expect.objectContaining({ activeUrl: 'https://fresh.example.com', pageTitle: 'Fresh', tabCount: 2 }),
        }),
      );
    });

    it('emits a fresh snapshot when the previous snapshot is no longer active', async () => {
      const evictedSnapshot = createSignal({
        type: 'state',
        contents: 'Browser is open. Active tab URL: https://example.com.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, activeUrl: 'https://example.com' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          { provider: 'agent-browser', currentUrl: 'https://example.com', isOpen: true },
          [evictedSnapshot as any],
          { contextWindow: { hasSnapshot: false } },
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'snapshot',
          contents: expect.stringContaining('Browser is open.'),
          value: expect.objectContaining({ activeUrl: 'https://example.com' }),
        }),
      );
    });

    it('does not emit when browser state has not changed', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, activeUrl: 'https://example.com' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', currentUrl: 'https://example.com', isOpen: true }, [
          activeSignal as any,
        ]),
      );

      expect(result).toBeUndefined();
    });

    it('includes active URL when browser opens from a remembered closed state', async () => {
      const closedSignal = createSignal({
        type: 'state',
        contents:
          'The browser was closed because the chat process restarted. Active tab URL: https://example.com/. 1 open tab.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'closed', mode: 'snapshot', version: 1 },
          value: { processId: 'previous-process', open: false, activeUrl: 'https://example.com/', tabCount: 1 },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://example.com/',
            activeUrlChangeSource: 'agent',
            tabCount: 1,
          },
          [closedSignal as any],
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: browser opened; agent changed active tab URL to https://example.com/; 1 open tab',
          delta: expect.objectContaining({
            open: true,
            activeUrl: 'https://example.com/',
            activeUrlChangeSource: 'agent',
            tabCount: 1,
          }),
        }),
      );
    });

    it('emits a fresh snapshot when only a delta is left in the window', async () => {
      const remainingDelta = createSignal({
        type: 'state',
        contents: 'Active tab URL: https://example.com.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'delta', version: 2 },
          value: { open: true, activeUrl: 'https://example.com', tabCount: 1 },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          { provider: 'agent-browser', isOpen: true, currentUrl: 'https://next.example.com', tabCount: 1 },
          [remainingDelta as any],
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'snapshot',
          contents: expect.stringContaining('Browser is open.'),
          value: expect.objectContaining({ activeUrl: 'https://next.example.com' }),
        }),
      );
    });

    it('tells the model the browser closed after a restart when only a delta is left in the window', async () => {
      const remainingDelta = createSignal({
        type: 'state',
        contents: 'Active tab URL: https://example.com.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'delta', version: 2 },
          value: { processId: 'previous-process', open: true, activeUrl: 'https://example.com', tabCount: 1 },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false }, [remainingDelta as any]),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'snapshot',
          contents: expect.stringContaining('The browser was closed because the chat process restarted.'),
          value: expect.objectContaining({ open: false, closeReason: 'process_restart' }),
        }),
      );
    });

    it('does not emit when browser was never opened (no previous state and currently closed)', async () => {
      const result = await processor.computeStateSignal(createStateArgs({ provider: 'agent-browser', isOpen: false }));

      expect(result).toBeUndefined();
    });

    it('does not refresh a bare closed browser snapshot after restart', async () => {
      const evictedSnapshot = createSignal({
        type: 'state',
        contents: 'Browser is open. Active tab URL: https://example.com.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, activeUrl: 'https://example.com' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false }, [evictedSnapshot as any], {
          contextWindow: { hasSnapshot: false },
        }),
      );

      expect(result).toBeUndefined();
    });

    it('does not emit an ambiguous bare closed delta without process attribution', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, activeUrl: 'https://example.com' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false }, [activeSignal as any]),
      );

      expect(result).toBeUndefined();
    });

    it('attributes a bare closed delta to process restart when process id changed', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          value: { processId: 'previous-process', open: true, activeUrl: 'https://example.com' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false }, [activeSignal as any]),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: expect.stringContaining('browser was closed because the chat process restarted'),
          delta: expect.objectContaining({ open: false, closeReason: 'process_restart' }),
        }),
      );
    });

    it('attributes a same-process bare closed delta to the user', async () => {
      const snapshot = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true, currentUrl: 'https://example.com' }),
      );
      expect(snapshot).toBeDefined();
      const activeSignal = createSignal({
        type: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, mode: 'snapshot', version: 1 },
          browser: snapshot!.metadata!.browser,
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false }, [activeSignal as any]),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: expect.stringContaining('browser was closed externally, maybe by the user'),
          delta: expect.objectContaining({ open: false, closeReason: 'user' }),
        }),
      );
    });

    it('attributes a same-process remembered closed state to the user', async () => {
      const snapshot = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true, currentUrl: 'https://example.com', tabCount: 1 }),
      );
      expect(snapshot).toBeDefined();
      const activeSignal = createSignal({
        type: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, mode: 'snapshot', version: 1 },
          browser: snapshot!.metadata!.browser,
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false, currentUrl: 'https://example.com', tabCount: 1 }, [
          activeSignal as any,
        ]),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: expect.stringContaining('browser was closed externally, maybe by the user'),
          delta: expect.objectContaining({ open: false, closeReason: 'user' }),
        }),
      );
    });

    it('attributes a remembered closed state to process restart when process id changed', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open. Active tab URL: https://example.com. 1 open tab.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          value: { processId: 'previous-process', open: true, activeUrl: 'https://example.com', tabCount: 1 },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false, currentUrl: 'https://example.com', tabCount: 1 }, [
          activeSignal as any,
        ]),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: expect.stringContaining('browser was closed because the chat process restarted'),
          delta: expect.objectContaining({ open: false, closeReason: 'process_restart' }),
        }),
      );
    });

    it('attributes snapshot refresh close to process restart from last snapshot when active copies are empty', async () => {
      const lastSnapshot = createSignal({
        type: 'state',
        contents: 'Browser is open. Active tab URL: https://example.com. 1 open tab.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          value: { processId: 'previous-process', open: true, activeUrl: 'https://example.com', tabCount: 1 },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          { provider: 'agent-browser', isOpen: false, currentUrl: 'https://example.com', tabCount: 1 },
          [],
          { contextWindow: { hasSnapshot: false }, lastSnapshot },
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'snapshot',
          contents: expect.stringContaining('The browser was closed because the chat process restarted.'),
          value: expect.objectContaining({ closeReason: 'process_restart' }),
        }),
      );
    });

    it.each([
      [
        'includes process_restart close reason in delta',
        'process_restart',
        'browser was closed because the chat process restarted',
      ],
      ['includes user close reason in delta', 'user', 'browser was closed externally, maybe by the user'],
      ['includes error close reason in delta', 'error', 'closed unexpectedly due to an error'],
    ] as const)('%s', async (_title, closeReason, input) => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: false, closeReason }, [activeSignal as any]),
      );

      expect(result).toBeDefined();
      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: expect.stringContaining(input),
        }),
      );
    });

    it('attributes active URL changes to the user when provided', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open. Active tab URL: https://example.com.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, activeUrl: 'https://example.com' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://www.google.com/',
            activeUrlChangeSource: 'user',
          },
          [activeSignal as any],
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: user changed active tab URL to https://www.google.com/',
          delta: { activeUrl: 'https://www.google.com/', activeUrlChangeSource: 'user' },
        }),
      );
    });

    it('attributes same-process active URL changes to the user when source is missing', async () => {
      const snapshot = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true, currentUrl: 'https://example.com' }),
      );
      expect(snapshot).toBeDefined();
      const activeSignal = createSignal({
        type: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, mode: 'snapshot', version: 1 },
          browser: snapshot!.metadata!.browser,
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://www.google.com/',
          },
          [activeSignal as any],
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: user changed active tab URL to https://www.google.com/',
          delta: { activeUrl: 'https://www.google.com/', activeUrlChangeSource: 'user' },
        }),
      );
    });

    it('attributes active URL changes to the agent when the latest browser click returned that URL', async () => {
      const snapshot = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true, currentUrl: 'https://example.com' }),
      );
      expect(snapshot).toBeDefined();
      const activeSignal = createSignal({
        type: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, mode: 'snapshot', version: 1 },
          browser: snapshot!.metadata!.browser,
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://example.com/review-trip',
          },
          [activeSignal as any],
          {
            steps: [
              {
                toolResults: [
                  {
                    type: 'tool-result',
                    toolName: 'browser_click',
                    output: { success: true, url: 'https://example.com/review-trip' },
                  },
                ],
              },
            ],
          },
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: agent changed active tab URL to https://example.com/review-trip',
          delta: { activeUrl: 'https://example.com/review-trip', activeUrlChangeSource: 'agent' },
        }),
      );
    });

    it('overrides user attribution when the latest browser click in message history returned the active URL', async () => {
      const snapshot = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true, currentUrl: 'https://example.com' }),
      );
      expect(snapshot).toBeDefined();
      const activeSignal = createSignal({
        type: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, mode: 'snapshot', version: 1 },
          browser: snapshot!.metadata!.browser,
        },
      });
      const latestBrowserStateMessage = createSignal({
        type: 'state',
        tagName: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, version: 1, mode: 'snapshot' },
        },
      }).toDBMessage({ threadId: 'thread-1', resourceId: 'resource-1' });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://example.com/pricing',
            activeUrlChangeSource: 'user',
          },
          [activeSignal as any],
          {
            messageListMessages: [
              latestBrowserStateMessage,
              {
                id: 'assistant-1',
                role: 'assistant',
                content: {
                  format: 2,
                  parts: [
                    {
                      type: 'tool-invocation',
                      toolInvocation: {
                        state: 'result',
                        toolName: 'browser_click',
                        result: { success: true, url: 'https://example.com/pricing' },
                      },
                    },
                  ],
                },
              } as any,
            ],
          },
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: agent changed active tab URL to https://example.com/pricing',
          delta: { activeUrl: 'https://example.com/pricing', activeUrlChangeSource: 'agent' },
        }),
      );
    });

    it('does not use stale browser click history before the latest browser state signal', async () => {
      const snapshot = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true, currentUrl: 'https://example.com' }),
      );
      expect(snapshot).toBeDefined();
      const activeSignal = createSignal({
        type: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, mode: 'snapshot', version: 1 },
          browser: snapshot!.metadata!.browser,
        },
      });
      const latestBrowserStateMessage = createSignal({
        type: 'state',
        tagName: 'state',
        contents: 'changed: agent changed active tab URL to https://example.com/docs',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'latest-browser-state', version: 2, mode: 'delta' },
        },
      }).toDBMessage({ threadId: 'thread-1', resourceId: 'resource-1' });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://example.com/pricing',
            activeUrlChangeSource: 'user',
          },
          [activeSignal as any],
          {
            messageListMessages: [
              {
                id: 'assistant-1',
                role: 'assistant',
                content: {
                  format: 2,
                  parts: [
                    {
                      type: 'tool-invocation',
                      toolInvocation: {
                        state: 'result',
                        toolName: 'browser_click',
                        result: { success: true, url: 'https://example.com/pricing' },
                      },
                    },
                  ],
                },
              } as any,
              latestBrowserStateMessage,
            ],
          },
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: user changed active tab URL to https://example.com/pricing',
          delta: { activeUrl: 'https://example.com/pricing', activeUrlChangeSource: 'user' },
        }),
      );
    });

    it('keeps user attribution when the latest browser click returned a different URL', async () => {
      const snapshot = await processor.computeStateSignal(
        createStateArgs({ provider: 'agent-browser', isOpen: true, currentUrl: 'https://example.com' }),
      );
      expect(snapshot).toBeDefined();
      const activeSignal = createSignal({
        type: 'state',
        contents: snapshot!.contents,
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: snapshot!.cacheKey, mode: 'snapshot', version: 1 },
          browser: snapshot!.metadata!.browser,
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://www.google.com/',
          },
          [activeSignal as any],
          {
            steps: [
              {
                toolResults: [
                  {
                    type: 'tool-result',
                    toolName: 'browser_click',
                    output: { success: true, url: 'https://example.com' },
                  },
                ],
              },
            ],
          },
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: user changed active tab URL to https://www.google.com/',
          delta: { activeUrl: 'https://www.google.com/', activeUrlChangeSource: 'user' },
        }),
      );
    });

    it('includes active URL change source when the URL changes but source stays the same', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open. Active tab URL: https://example.com.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: {
            processId: 'browser-process',
            open: true,
            activeUrl: 'https://example.com',
            activeUrlChangeSource: 'agent',
          },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://example.com/pricing',
            activeUrlChangeSource: 'agent',
          },
          [activeSignal as any],
        ),
      );

      expect(result).toEqual(
        expect.objectContaining({
          mode: 'delta',
          contents: 'changed: agent changed active tab URL to https://example.com/pricing',
          delta: { activeUrl: 'https://example.com/pricing', activeUrlChangeSource: 'agent' },
        }),
      );
    });

    it('does not emit when only the active URL change source changes', async () => {
      const activeSignal = createSignal({
        type: 'state',
        contents: 'Browser is open. Active tab URL: https://example.com.',
        metadata: {
          state: { id: 'browser', threadId: 'thread-1', cacheKey: 'old', mode: 'snapshot', version: 1 },
          browser: { open: true, activeUrl: 'https://example.com' },
        },
      });

      const result = await processor.computeStateSignal(
        createStateArgs(
          {
            provider: 'agent-browser',
            isOpen: true,
            currentUrl: 'https://example.com',
            activeUrlChangeSource: 'user',
          },
          [activeSignal as any],
        ),
      );

      expect(result).toBeUndefined();
    });
  });
});
