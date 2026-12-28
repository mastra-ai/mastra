import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Create mocks BEFORE vi.mock using vi.hoisted so they're available in the mock
const { mockPage, mockContext, mockStagehand, mockCdpSession, mockStagehandConstructor } = vi.hoisted(() => {
  const mockStagehandConstructor = vi.fn();
  const mockCdpSession = {
    send: vi.fn().mockResolvedValue({}),
    on: vi.fn(),
    off: vi.fn(),
    onTransportClosed: vi.fn(),
  };

  const mockPage = {
    targetId: 'page-target-123',
    url: vi.fn().mockReturnValue('https://example.com'),
    title: vi.fn().mockResolvedValue('Example Page'),
    goto: vi.fn().mockResolvedValue(undefined),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-png')),
    mainFrameId: vi.fn().mockReturnValue('main-frame-123'),
    getSessionForFrame: vi.fn().mockReturnValue(mockCdpSession),
  };

  const mockContext = {
    pages: vi.fn().mockReturnValue([mockPage]),
    activePage: vi.fn().mockReturnValue(mockPage),
    addCookies: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
  };

  const mockStagehand = {
    init: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    context: mockContext,
    ctx: { conn: mockCdpSession },
    act: vi.fn().mockResolvedValue({
      success: true,
      message: 'Clicked button',
      actionDescription: 'Clicked submit button',
      actions: [{ selector: '#submit', description: 'Submit button' }],
    }),
    extract: vi.fn().mockResolvedValue({
      title: 'Page Title',
      price: '$99.99',
    }),
    observe: vi.fn().mockResolvedValue([
      { selector: '#btn1', description: 'Button 1', method: 'click' },
      { selector: '#btn2', description: 'Button 2', method: 'click' },
    ]),
  };

  return { mockPage, mockContext, mockStagehand, mockCdpSession, mockStagehandConstructor };
});

vi.mock('@browserbasehq/stagehand', () => ({
  Stagehand: class MockStagehand {
    constructor(options: unknown) {
      mockStagehandConstructor(options);
    }

    init = mockStagehand.init;
    close = mockStagehand.close;
    context = mockStagehand.context;
    ctx = mockStagehand.ctx;
    act = mockStagehand.act;
    extract = mockStagehand.extract;
    observe = mockStagehand.observe;
    get state() {
      return (mockStagehand as any).state;
    }
  },
}));

// Import AFTER vi.mock
import { StagehandBrowser } from '../stagehand-browser';
import { createStagehandTools, STAGEHAND_TOOLS } from '../tools';
import type { StagehandBrowserConfig } from '../types';

describe('StagehandBrowser', () => {
  let browser: StagehandBrowser;

  beforeEach(() => {
    vi.clearAllMocks();
    // Use 'shared' scope to get simpler shared browser behavior for unit tests
    browser = new StagehandBrowser({ scope: 'shared' });
  });

  afterEach(async () => {
    if (browser.status === 'ready') {
      await browser.close();
    }
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should create instance with default config', () => {
      expect(browser.name).toBe('StagehandBrowser');
      expect(browser.provider).toBe('browserbase/stagehand');
      expect(browser.id).toMatch(/^stagehand-\d+$/);
    });

    it('should start in pending status', () => {
      expect(browser.status).toBe('pending');
    });

    it('defaults headless to true', () => {
      expect(browser.headless).toBe(true);
    });

    it('respects headless: false', () => {
      const visible = new StagehandBrowser({ headless: false });
      expect(visible.headless).toBe(false);
    });

    it('should create instance with custom config', () => {
      const customBrowser = new StagehandBrowser({
        env: 'LOCAL',
        model: 'openai/gpt-4o',
        headless: true,
        verbose: 0,
      });
      expect(customBrowser.name).toBe('StagehandBrowser');
    });

    it('should accept cdpUrl as string', () => {
      const customBrowser = new StagehandBrowser({
        cdpUrl: 'ws://localhost:9222',
      });
      expect(customBrowser.name).toBe('StagehandBrowser');
    });

    it('should accept cdpUrl as function', () => {
      const customBrowser = new StagehandBrowser({
        cdpUrl: async () => 'ws://localhost:9222',
      });
      expect(customBrowser.name).toBe('StagehandBrowser');
    });

    it('should accept Browserbase config', () => {
      const customBrowser = new StagehandBrowser({
        env: 'BROWSERBASE',
        apiKey: 'test-api-key',
        projectId: 'test-project-id',
      });
      expect(customBrowser.name).toBe('StagehandBrowser');
    });

    it('throws error when cdpUrl and scope: "thread" are both provided', () => {
      // cdpUrl and scope: 'thread' are mutually exclusive
      // TypeScript prevents this at compile time, but we test runtime validation
      expect(() => {
        new StagehandBrowser({
          cdpUrl: 'ws://localhost:9222',
          scope: 'thread',
        } as StagehandBrowserConfig);
      }).toThrow('Invalid browser configuration: "cdpUrl" and "scope: \'thread\'" cannot be used together');
    });

    it('allows cdpUrl with scope: "shared"', () => {
      // This should not throw
      const browserWithCdp = new StagehandBrowser({
        cdpUrl: 'ws://localhost:9222',
        scope: 'shared',
      });

      expect(browserWithCdp['threadManager'].getScope()).toBe('shared');
    });

    it('respects scope when no cdpUrl is provided', () => {
      const browserWithIsolation = new StagehandBrowser({
        scope: 'thread',
      });

      expect(browserWithIsolation['threadManager'].getScope()).toBe('thread');
    });

    it('defaults to shared scope when cdpUrl is provided without explicit scope', () => {
      // When cdpUrl is provided without scope, it should default to 'shared'
      // since cdpUrl connects to an existing browser that can't be isolated
      const browserWithCdp = new StagehandBrowser({
        cdpUrl: 'ws://localhost:9222',
      });

      expect(browserWithCdp['threadManager'].getScope()).toBe('shared');
    });
  });

  describe('lifecycle', () => {
    it('should launch successfully', async () => {
      await browser.launch();
      expect(browser.status).toBe('ready');
      expect(mockStagehand.init).toHaveBeenCalled();
    });

    it('creates Stagehand with TUI-safe logging defaults', async () => {
      await browser.launch();

      expect(mockStagehandConstructor).toHaveBeenCalledWith(
        expect.objectContaining({
          verbose: 0,
          disablePino: true,
          logger: expect.any(Function),
        }),
      );
    });

    it('preserves explicit verbose level and custom logger', async () => {
      const logger = vi.fn();
      const customBrowser = new StagehandBrowser({ scope: 'shared', verbose: 2, logger });
      await customBrowser.launch();
      await customBrowser.close();

      expect(mockStagehandConstructor).toHaveBeenLastCalledWith(
        expect.objectContaining({
          verbose: 2,
          disablePino: true,
          logger,
        }),
      );
    });

    it('preserves explicit disablePino override', async () => {
      const customBrowser = new StagehandBrowser({ scope: 'shared', disablePino: false });
      await customBrowser.launch();
      await customBrowser.close();

      expect(mockStagehandConstructor).toHaveBeenLastCalledWith(
        expect.objectContaining({
          disablePino: false,
        }),
      );
    });

    it('forwards local model execution options to Stagehand', async () => {
      const customBrowser = new StagehandBrowser({
        scope: 'shared',
        experimental: true,
        disableAPI: true,
      });
      await customBrowser.launch();
      await customBrowser.close();

      expect(mockStagehandConstructor).toHaveBeenLastCalledWith(
        expect.objectContaining({
          experimental: true,
          disableAPI: true,
        }),
      );
    });

    it('passes model configuration objects through to Stagehand', async () => {
      const model = {
        modelName: '__GATEWAY_OPENAI_MODEL__',
        apiKey: 'test-openai-compatible-key',
        baseURL: 'https://openai-compatible.example.com/v1',
      };
      const customBrowser = new StagehandBrowser({ scope: 'shared', model });
      await customBrowser.launch();
      await customBrowser.close();

      expect(mockStagehandConstructor).toHaveBeenLastCalledWith(
        expect.objectContaining({
          model,
        }),
      );
    });

    it('should close successfully', async () => {
      await browser.launch();
      await browser.close();
      expect(browser.status).toBe('closed');
      expect(mockStagehand.close).toHaveBeenCalled();
    });

    it('preserves agent close reason in the last browser state', async () => {
      await browser.launch();
      browser.markBrowserCloseReason('agent');

      await browser.close();

      expect(browser.getLastBrowserState()).toEqual(expect.objectContaining({ closeReason: 'agent' }));
    });

    it('preserves user close reason when the browser disconnects externally', async () => {
      await browser.launch();
      const targetDestroyedHandler = mockCdpSession.on.mock.calls.find(
        ([event]) => event === 'Target.targetDestroyed',
      )?.[1];

      targetDestroyedHandler?.({ targetId: 'page-target-123' });

      expect(browser.getLastBrowserState()).toEqual(expect.objectContaining({ closeReason: 'user' }));
    });

    it('does not reuse stale close reasons after relaunch', async () => {
      await browser.launch();
      browser.markBrowserCloseReason('agent');
      await browser.close();
      await browser.ensureReady();
      const targetDestroyedHandler = mockCdpSession.on.mock.calls.findLast(
        ([event]) => event === 'Target.targetDestroyed',
      )?.[1];

      targetDestroyedHandler?.({ targetId: 'page-target-123' });

      expect(browser.getLastBrowserState()).toEqual(expect.objectContaining({ closeReason: 'user' }));
    });

    it("keeps each thread's last state separate after close (#34368)", async () => {
      const threaded = new StagehandBrowser({ scope: 'thread' });
      threaded.setCurrentThread('thread-a');
      await threaded.ensureReady();
      await threaded.close();

      expect(threaded.getLastBrowserState('thread-a')?.tabs[0]?.url).toBe('https://example.com');
      expect(threaded.getLastBrowserState('thread-b')).toBeUndefined();
    });

    describe('when the CDP connection closes', () => {
      // Fires every transport-close handler the provider registered (none on a provider that never listened).
      const closeTransport = (why: string) => {
        for (const [handler] of mockCdpSession.onTransportClosed.mock.calls) handler(why);
      };

      it('treats Chrome killed outside Mastra as a disconnect', async () => {
        await browser.launch();
        const closed = vi.fn();
        browser.onBrowserClosed(closed);

        // Stagehand reacts to the lost socket first, with close({ force: true }).
        void (browser as any).sharedManager.close({ force: true });
        closeTransport('socket-close code=1006');

        expect(browser.status).toBe('closed');
        expect(browser.getLastBrowserState()?.closeReason).toBe('user');
        expect(closed).toHaveBeenCalledTimes(1);
      });

      it('does not treat its own close as an external disconnect', async () => {
        await browser.launch();
        const closed = vi.fn();
        browser.onBrowserClosed(closed);
        mockStagehand.close.mockImplementationOnce(async () => {
          closeTransport('socket-close code=1000');
        });
        browser.markBrowserCloseReason('agent');

        await browser.close();

        expect(browser.status).toBe('closed');
        expect(browser.getLastBrowserState()?.closeReason).toBe('agent');
        expect(closed).toHaveBeenCalledTimes(1);
      });
    });

    it('should handle close when not launched', async () => {
      await browser.close();
      expect(browser.status).toBe('closed');
    });

    it('should report isBrowserRunning correctly', async () => {
      expect(browser.isBrowserRunning()).toBe(false);
      await browser.launch();
      expect(browser.isBrowserRunning()).toBe(true);
      await browser.close();
      expect(browser.isBrowserRunning()).toBe(false);
    });

    it('should detect externally closed browser and re-launch', async () => {
      await browser.launch();
      expect(browser.status).toBe('ready');
      expect(mockStagehand.init).toHaveBeenCalledTimes(1);

      // Simulate browser being externally closed
      mockPage.url.mockImplementationOnce(() => {
        throw new Error('Target page, context or browser has been closed');
      });

      // ensureReady should detect disconnection and re-launch
      await browser.ensureReady();
      expect(browser.status).toBe('ready');
      expect(mockStagehand.init).toHaveBeenCalledTimes(2);
    });

    it('should handle "Target closed" error during status check', async () => {
      await browser.launch();

      // Simulate disconnect error
      mockPage.url.mockImplementationOnce(() => {
        throw new Error('Target closed');
      });

      await browser.ensureReady();
      // Should have re-launched
      expect(mockStagehand.init).toHaveBeenCalledTimes(2);
    });
  });

  describe('getTools', () => {
    it('should return 7 tools', () => {
      const tools = browser.getTools();
      expect(Object.keys(tools)).toHaveLength(7);
    });

    it('should include all expected tools', () => {
      const tools = browser.getTools();

      expect(tools[STAGEHAND_TOOLS.ACT]).toBeDefined();
      expect(tools[STAGEHAND_TOOLS.EXTRACT]).toBeDefined();
      expect(tools[STAGEHAND_TOOLS.OBSERVE]).toBeDefined();
      expect(tools[STAGEHAND_TOOLS.NAVIGATE]).toBeDefined();
      // Screenshot tool is currently disabled (see COR-761)
      // expect(tools[STAGEHAND_TOOLS.SCREENSHOT]).toBeDefined();
      expect(tools[STAGEHAND_TOOLS.TABS]).toBeDefined();
      expect(tools[STAGEHAND_TOOLS.CLOSE]).toBeDefined();
    });

    it('should include recording tools only when opted in', () => {
      expect(browser.getTools().browser_record).toBeUndefined();
      expect(browser.getTools().browser_record_caption).toBeUndefined();

      const recordingBrowser = new StagehandBrowser({ scope: 'shared', recording: { outputDir: '/tmp/recordings' } });
      const tools = recordingBrowser.getTools();

      expect(tools.browser_record).toBeDefined();
      expect(tools.browser_record_caption).toBeDefined();
      expect(tools[STAGEHAND_TOOLS.NAVIGATE]).toBeDefined();
    });
  });

  describe('act', () => {
    beforeEach(async () => {
      await browser.launch();
    });

    it('should execute an action successfully', async () => {
      const result = await browser.act({
        instruction: 'Click the submit button',
      });

      expect(result.success).toBe(true);
      expect(result.message).toBe('Clicked button');
      expect(result.action).toBe('Clicked submit button');
      expect(result.url).toBe('https://example.com');
      expect(mockStagehand.act).toHaveBeenCalledWith(
        'Click the submit button',
        expect.objectContaining({
          variables: undefined,
          timeout: undefined,
        }),
      );
    });

    it('should pass variables to act', async () => {
      await browser.act({
        instruction: 'Fill form with {{name}}',
        variables: { name: 'John' },
      });

      expect(mockStagehand.act).toHaveBeenCalledWith(
        'Fill form with {{name}}',
        expect.objectContaining({
          variables: { name: 'John' },
          timeout: undefined,
        }),
      );
    });

    it('should pass timeout to act', async () => {
      await browser.act({
        instruction: 'Click button',
        timeout: 5000,
      });

      expect(mockStagehand.act).toHaveBeenCalledWith(
        'Click button',
        expect.objectContaining({
          variables: undefined,
          timeout: 5000,
        }),
      );
    });

    it('should handle act failure gracefully', async () => {
      mockStagehand.act.mockRejectedValueOnce(new Error('Act failed: Element not found'));

      const result = await browser.act({
        instruction: 'Click missing button',
      });

      expect(result.success).toBe(false);
      expect((result as any).code).toBe('browser_error');
      expect((result as any).message).toContain('Act failed');
    });

    it('should detect browser disconnection during act and set status to closed', async () => {
      mockStagehand.act.mockRejectedValueOnce(new Error('Target page, context or browser has been closed'));

      const result = await browser.act({
        instruction: 'Click button',
      });

      expect(result.success).toBe(false);
      expect((result as any).code).toBe('browser_closed');
      expect(browser.status).toBe('closed');
    });

    it('should throw if browser not launched', async () => {
      await browser.close();
      const newBrowser = new StagehandBrowser();

      await expect(newBrowser.act({ instruction: 'Click button' })).rejects.toThrow('Browser not launched');
    });
  });

  describe('extract', () => {
    beforeEach(async () => {
      await browser.launch();
    });

    it('should extract data successfully', async () => {
      const result = await browser.extract({
        instruction: 'Get the product title and price',
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({
        title: 'Page Title',
        price: '$99.99',
      });
      expect(result.url).toBe('https://example.com');
    });

    it('should pass schema to extract', async () => {
      const schema = { type: 'object', properties: { title: { type: 'string' } } };

      await browser.extract({
        instruction: 'Get the title',
        schema,
      });

      expect(mockStagehand.extract).toHaveBeenCalledWith(
        'Get the title',
        schema,
        expect.objectContaining({ page: expect.anything() }),
      );
    });

    it('should handle extract failure gracefully', async () => {
      mockStagehand.extract.mockRejectedValueOnce(new Error('Extraction failed'));

      const result = await browser.extract({
        instruction: 'Get invalid data',
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('Extraction failed');
    });

    it('should detect browser disconnection during extract and set status to closed', async () => {
      mockStagehand.extract.mockRejectedValueOnce(new Error('Target closed'));

      const result = await browser.extract({
        instruction: 'Get data',
      });

      expect(result.success).toBe(false);
      expect((result as any).code).toBe('browser_closed');
      expect(browser.status).toBe('closed');
    });
  });

  describe('observe', () => {
    beforeEach(async () => {
      await browser.launch();
    });

    it('should observe actions successfully with instruction', async () => {
      const result = await browser.observe({
        instruction: 'Find all buttons',
      });

      expect(result.success).toBe(true);
      expect(result.actions).toHaveLength(2);
      expect(result.actions[0]).toEqual({
        selector: '#btn1',
        description: 'Button 1',
        method: 'click',
        arguments: undefined,
      });
      expect(mockStagehand.observe).toHaveBeenCalledWith(
        'Find all buttons',
        expect.objectContaining({ page: expect.anything() }),
      );
    });

    it('should observe without instruction', async () => {
      const result = await browser.observe({});

      expect(result.success).toBe(true);
      expect(mockStagehand.observe).toHaveBeenCalledWith(expect.objectContaining({ page: expect.anything() }));
    });

    it('should handle empty actions', async () => {
      mockStagehand.observe.mockResolvedValueOnce([]);

      const result = await browser.observe({
        instruction: 'Find buttons',
      });

      expect(result.success).toBe(true);
      expect(result.actions).toHaveLength(0);
      expect(result.hint).toContain('No actions found');
    });

    it('should handle observe failure gracefully', async () => {
      mockStagehand.observe.mockRejectedValueOnce(new Error('Observe failed'));

      const result = await browser.observe({
        instruction: 'Find buttons',
      });

      expect(result.success).toBe(false);
      expect((result as any).message).toContain('Observe failed');
    });

    it('should detect browser disconnection during observe and set status to closed', async () => {
      mockStagehand.observe.mockRejectedValueOnce(new Error('Browser has been closed'));

      const result = await browser.observe({
        instruction: 'Find buttons',
      });

      expect(result.success).toBe(false);
      expect((result as any).code).toBe('browser_closed');
      expect(browser.status).toBe('closed');
    });
  });

  describe('navigate', () => {
    beforeEach(async () => {
      await browser.launch();
    });

    it('should navigate to URL successfully', async () => {
      mockPage.title.mockResolvedValueOnce('New Page');
      mockPage.url.mockReturnValueOnce('https://example.com/new');

      const result = await browser.navigate({
        url: 'https://example.com/new',
      });

      expect(result.success).toBe(true);
      expect(result.url).toBe('https://example.com/new');
      expect(result.title).toBe('New Page');
      expect(mockPage.goto).toHaveBeenCalledWith('https://example.com/new', {
        waitUntil: 'domcontentloaded',
      });
    });

    it('should pass waitUntil option', async () => {
      await browser.navigate({
        url: 'https://example.com',
        waitUntil: 'networkidle',
      });

      expect(mockPage.goto).toHaveBeenCalledWith('https://example.com', {
        waitUntil: 'networkidle',
      });
    });

    it('should handle navigation failure', async () => {
      mockPage.goto.mockRejectedValueOnce(new Error('Navigation timeout'));

      const result = await browser.navigate({
        url: 'https://invalid.example',
      });

      expect(result.success).toBe(false);
      expect((result as any).message).toContain('timed out');
    });

    it('should detect browser disconnection during navigate and set status to closed', async () => {
      mockPage.goto.mockRejectedValueOnce(new Error('Target page, context or browser has been closed'));

      const result = await browser.navigate({
        url: 'https://example.com',
      });

      expect(result.success).toBe(false);
      expect((result as any).code).toBe('browser_closed');
      expect(browser.status).toBe('closed');
    });

    it('should handle no page available', async () => {
      mockContext.activePage.mockReturnValueOnce(null);
      mockContext.pages.mockReturnValueOnce([]);

      const result = await browser.navigate({
        url: 'https://example.com',
      });

      expect(result.success).toBe(false);
      expect((result as any).message).toContain('page not available');
    });
  });

  describe('getCurrentUrl', () => {
    it('should return null when not launched', async () => {
      expect(await browser.getCurrentUrl()).toBeNull();
    });

    it('should return current URL when launched', async () => {
      await browser.launch();
      expect(await browser.getCurrentUrl()).toBe('https://example.com');
    });

    it('should return null if page.url() throws', async () => {
      await browser.launch();
      mockPage.url.mockImplementationOnce(() => {
        throw new Error('URL error');
      });
      expect(await browser.getCurrentUrl()).toBeNull();
    });
  });

  describe('screencast', () => {
    beforeEach(async () => {
      await browser.launch();
    });

    it('should start screencast', async () => {
      const stream = await browser.startScreencast();

      expect(stream).toBeDefined();
      expect(mockCdpSession.send).toHaveBeenCalledWith('Page.startScreencast', expect.any(Object));
    });

    it('should start screencast with options', async () => {
      const stream = await browser.startScreencast({
        format: 'png',
        quality: 80,
        maxWidth: 1280,
        maxHeight: 720,
      });

      expect(stream).toBeDefined();
      expect(mockCdpSession.send).toHaveBeenCalledWith('Page.startScreencast', {
        format: 'png',
        quality: 80,
        maxWidth: 1280,
        maxHeight: 720,
        everyNthFrame: 1,
      });
    });

    it('should throw if no CDP session available', async () => {
      mockPage.getSessionForFrame.mockReturnValueOnce(null);

      await expect(browser.startScreencast()).rejects.toThrow('No CDP session available');
    });
  });

  describe('setCookies', () => {
    const cookie = { name: 'preview', value: 'v', domain: '.sbx.preview.test', path: '/' };

    it('adds cookies to the open browser', async () => {
      await browser.launch();
      await browser.setCookies([cookie]);

      expect(mockContext.addCookies).toHaveBeenCalledWith([cookie]);
    });

    it('adds cookies set before the browser opens once it does', async () => {
      await browser.setCookies([cookie]);
      expect(mockContext.addCookies).not.toHaveBeenCalled();

      await browser.ensureReady();

      expect(mockContext.addCookies).toHaveBeenCalledWith([cookie]);
    });

    it('adds a thread its cookies when its browser opens', async () => {
      const threaded = new StagehandBrowser({ scope: 'thread' });
      await threaded.launch();
      await threaded.setCookies([cookie], 'thread-1');
      expect(mockContext.addCookies).not.toHaveBeenCalled();

      await threaded.getManagerForThread('thread-1');

      expect(mockContext.addCookies).toHaveBeenCalledWith([cookie]);
      await threaded.close();
    });

    it("closes the thread's browser when adding its cookies fails", async () => {
      const threaded = new StagehandBrowser({ scope: 'thread' });
      await threaded.launch();
      await threaded.setCookies([cookie], 'thread-1');
      mockStagehand.close.mockClear();
      mockContext.addCookies.mockRejectedValueOnce(new Error('bad cookie'));

      await expect(threaded.getManagerForThread('thread-1')).rejects.toThrow('bad cookie');

      expect(mockStagehand.close).toHaveBeenCalled();
      expect(threaded['threadManager'].getExistingManagerForThread('thread-1')).toBeNull();
      await threaded.close();
    });

    it('adds cookies before restoring saved tabs', async () => {
      const threaded = new StagehandBrowser({ scope: 'thread' });
      await threaded.launch();
      threaded['threadManager'].updateBrowserState('thread-1', {
        tabs: [{ url: 'https://sbx.preview.test/' }],
        activeTabIndex: 0,
      });
      const order: string[] = [];
      mockContext.addCookies.mockImplementationOnce(async () => {
        order.push('cookies');
      });
      mockPage.goto.mockImplementationOnce(async () => {
        order.push('restore');
      });

      await threaded.setCookies([cookie], 'thread-1');
      await threaded.getManagerForThread('thread-1');

      expect(order).toEqual(['cookies', 'restore']);
      await threaded.close();
    });
  });

  describe('event injection', () => {
    beforeEach(async () => {
      await browser.launch();
    });

    describe('injectMouseEvent', () => {
      it('should inject mouse click', async () => {
        await browser.injectMouseEvent({
          type: 'mousePressed',
          x: 100,
          y: 200,
          button: 'left',
        });

        expect(mockCdpSession.send).toHaveBeenCalledWith('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: 100,
          y: 200,
          button: 'left',
          buttons: 1, // left button bitmask
          clickCount: 1,
          deltaX: 0,
          deltaY: 0,
          modifiers: 0,
        });
      });

      it('should inject mouse move', async () => {
        await browser.injectMouseEvent({
          type: 'mouseMoved',
          x: 150,
          y: 250,
        });

        expect(mockCdpSession.send).toHaveBeenCalledWith('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: 150,
          y: 250,
          button: 'none',
          buttons: 0,
          clickCount: 0, // move events use 0
          deltaX: 0,
          deltaY: 0,
          modifiers: 0,
        });
      });

      it('should inject mouse scroll', async () => {
        await browser.injectMouseEvent({
          type: 'mouseWheel',
          x: 100,
          y: 100,
          deltaX: 0,
          deltaY: -100,
        });

        expect(mockCdpSession.send).toHaveBeenCalledWith('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: 100,
          y: 100,
          button: 'none',
          buttons: 0,
          clickCount: 0, // wheel events use 0
          deltaX: 0,
          deltaY: -100,
          modifiers: 0,
        });
      });

      it('should throw if no CDP session', async () => {
        mockPage.getSessionForFrame.mockReturnValueOnce(null);

        await expect(browser.injectMouseEvent({ type: 'mousePressed', x: 0, y: 0 })).rejects.toThrow(
          'No CDP session available',
        );
      });
    });

    describe('injectKeyboardEvent', () => {
      it('should inject key press', async () => {
        await browser.injectKeyboardEvent({
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
        });

        expect(mockCdpSession.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          text: undefined,
          modifiers: 0,
        });
      });

      it('should inject key with text', async () => {
        await browser.injectKeyboardEvent({
          type: 'keyDown',
          key: 'a',
          code: 'KeyA',
          text: 'a',
        });

        expect(mockCdpSession.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'a',
          code: 'KeyA',
          text: 'a',
          modifiers: 0,
        });
      });

      it('should inject key with modifiers', async () => {
        await browser.injectKeyboardEvent({
          type: 'keyDown',
          key: 'c',
          code: 'KeyC',
          modifiers: 2, // Ctrl
        });

        expect(mockCdpSession.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'c',
          code: 'KeyC',
          text: undefined,
          modifiers: 2,
        });
      });

      it('should throw if no CDP session', async () => {
        mockPage.getSessionForFrame.mockReturnValueOnce(null);

        await expect(browser.injectKeyboardEvent({ type: 'keyDown', key: 'a', code: 'KeyA' })).rejects.toThrow(
          'No CDP session available',
        );
      });
    });
  });
});

describe('StagehandBrowser thread scope on a profile', () => {
  let profileDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    profileDir = mkdtempSync(join(tmpdir(), 'stagehand-profile-'));
  });

  afterEach(() => {
    rmSync(profileDir, { recursive: true, force: true });
  });

  // Issue #28664: while another thread's Chrome is alive, a new thread's Chrome starts
  // without launch() running again. chrome-launcher would then read a dead port from the log.
  it('clears stale launcher logs before starting another thread browser', async () => {
    const browser = new StagehandBrowser({ scope: 'thread', profile: profileDir });
    browser.setCurrentThread('thread-1');
    await browser.ensureReady();
    const staleLog = join(profileDir, 'chrome-err.log');
    writeFileSync(staleLog, 'DevTools listening on ws://127.0.0.1:50047/devtools/browser/old\n');
    let logAtChromeStart: boolean | undefined;
    mockStagehand.init.mockImplementationOnce(async () => {
      logAtChromeStart = existsSync(staleLog);
    });

    browser.setCurrentThread('thread-2');
    await browser.ensureReady();

    expect(mockStagehandConstructor).toHaveBeenCalledTimes(2);
    expect(logAtChromeStart).toBe(false);
  });

  // A tool or screencast still holding a retired browser reaches getManagerForThread()
  // without ensureReady(), so it must not start a Chrome that nothing tracks.
  it('does not start a thread browser after retire()', async () => {
    const browser = new StagehandBrowser({ scope: 'thread', profile: profileDir });
    browser.setCurrentThread('thread-1');
    await browser.ensureReady();
    await browser.retire();
    mockStagehandConstructor.mockClear();
    mockStagehand.init.mockClear();

    await expect(browser.getManagerForThread('thread-2')).rejects.toThrow(/was retired/);

    expect(mockStagehandConstructor).not.toHaveBeenCalled();
    expect(mockStagehand.init).not.toHaveBeenCalled();
  });

  it('closes a thread browser whose Chrome finished starting after retire()', async () => {
    const browser = new StagehandBrowser({ scope: 'thread', profile: profileDir });
    browser.setCurrentThread('thread-1');
    await browser.ensureReady();
    let retiring: Promise<void> | undefined;
    mockStagehand.init.mockImplementationOnce(async () => {
      retiring = browser.retire();
    });
    mockStagehand.close.mockClear();

    await expect(browser.getManagerForThread('thread-2')).rejects.toThrow(/was retired/);
    await retiring;

    // thread-1's Chrome (closed by retire()) and thread-2's late one.
    expect(mockStagehand.close).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === 'win32')(
    'kills a Chrome that finished starting after retire() when closing it fails',
    async () => {
      const chrome = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
      });
      const exited = new Promise<NodeJS.Signals | null>(r => chrome.once('exit', (_code, signal) => r(signal)));
      const browser = new StagehandBrowser({ scope: 'thread', profile: profileDir });
      browser.setCurrentThread('thread-1');
      await browser.ensureReady();
      let retiring: Promise<void> | undefined;
      mockStagehand.init.mockImplementationOnce(async () => {
        // thread-2's local Chrome is up, but nothing has registered its PID yet.
        (mockStagehand as any).state = { kind: 'LOCAL', chrome: { pid: chrome.pid } };
        retiring = browser.retire();
        await retiring;
        mockStagehand.close.mockRejectedValueOnce(new Error('CDP gone'));
      });
      try {
        await expect(browser.getManagerForThread('thread-2')).rejects.toThrow(/was retired/);

        expect(await exited).toBe('SIGKILL');
      } finally {
        delete (mockStagehand as any).state;
        chrome.kill('SIGKILL');
      }
    },
    10_000,
  );
});

describe('createStagehandTools', () => {
  it('should return tools bound to browser instance', () => {
    const browser = new StagehandBrowser();
    const tools = createStagehandTools(browser);

    expect(Object.keys(tools)).toHaveLength(7);
    expect(tools[STAGEHAND_TOOLS.ACT].id).toBe('stagehand_act');
    expect(tools[STAGEHAND_TOOLS.EXTRACT].id).toBe('stagehand_extract');
    expect(tools[STAGEHAND_TOOLS.OBSERVE].id).toBe('stagehand_observe');
    expect(tools[STAGEHAND_TOOLS.NAVIGATE].id).toBe('stagehand_navigate');
    expect(tools[STAGEHAND_TOOLS.TABS].id).toBe('stagehand_tabs');
    expect(tools[STAGEHAND_TOOLS.CLOSE].id).toBe('stagehand_close');
    expect(tools[STAGEHAND_TOOLS.SCREENSHOT].id).toBe('stagehand_screenshot');
  });
});

describe('excludeTools', () => {
  it('should filter out excluded tools from getTools()', () => {
    const browser = new StagehandBrowser({
      scope: 'shared',
      excludeTools: ['stagehand_screenshot', 'stagehand_close'],
    });
    const tools = browser.getTools();

    expect(tools[STAGEHAND_TOOLS.SCREENSHOT]).toBeUndefined();
    expect(tools[STAGEHAND_TOOLS.CLOSE]).toBeUndefined();
    expect(tools[STAGEHAND_TOOLS.ACT].id).toBe('stagehand_act');
    expect(tools[STAGEHAND_TOOLS.EXTRACT].id).toBe('stagehand_extract');
    expect(tools[STAGEHAND_TOOLS.OBSERVE].id).toBe('stagehand_observe');
    expect(tools[STAGEHAND_TOOLS.NAVIGATE].id).toBe('stagehand_navigate');
    expect(tools[STAGEHAND_TOOLS.TABS].id).toBe('stagehand_tabs');
    expect(Object.keys(tools)).toHaveLength(5);
  });

  it('should return all tools when excludeTools is not set', () => {
    const browser = new StagehandBrowser({ scope: 'shared' });
    const tools = browser.getTools();
    expect(Object.keys(tools)).toHaveLength(7);
  });

  it('should return all tools when excludeTools is empty', () => {
    const browser = new StagehandBrowser({ scope: 'shared', excludeTools: [] });
    const tools = browser.getTools();
    expect(Object.keys(tools)).toHaveLength(7);
  });
});

describe('STAGEHAND_TOOLS', () => {
  it('should have correct tool names', () => {
    expect(STAGEHAND_TOOLS.ACT).toBe('stagehand_act');
    expect(STAGEHAND_TOOLS.EXTRACT).toBe('stagehand_extract');
    expect(STAGEHAND_TOOLS.OBSERVE).toBe('stagehand_observe');
    expect(STAGEHAND_TOOLS.NAVIGATE).toBe('stagehand_navigate');
    expect(STAGEHAND_TOOLS.SCREENSHOT).toBe('stagehand_screenshot');
    expect(STAGEHAND_TOOLS.CLOSE).toBe('stagehand_close');
  });
});
