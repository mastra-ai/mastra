import type { BrowserConfig } from '@mastra/core/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Create mocks BEFORE vi.mock using vi.hoisted so they're available in the mock
const { mockPage, mockLocator, mockContext, mockManager } = vi.hoisted(() => {
  const mockContext = {
    on: vi.fn(),
    off: vi.fn(),
    pages: vi.fn().mockReturnValue([]),
  };

  const mockPage = {
    url: vi.fn().mockReturnValue('https://example.com'),
    title: vi.fn().mockResolvedValue('Example'),
    goto: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    close: vi.fn(),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-png')),
    evaluate: vi.fn(),
    viewportSize: () => ({ width: 1280, height: 720 }),
    content: vi.fn().mockResolvedValue('<html></html>'),
    waitForTimeout: vi.fn(),
    waitForNavigation: vi.fn(),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    keyboard: {
      press: vi.fn(),
      type: vi.fn(),
      down: vi.fn(),
      up: vi.fn(),
    },
    mouse: {
      click: vi.fn(),
      dblclick: vi.fn(),
      move: vi.fn(),
    },
    locator: vi.fn().mockReturnValue({
      click: vi.fn(),
      fill: vi.fn(),
      selectOption: vi.fn(),
      check: vi.fn(),
      uncheck: vi.fn(),
      isVisible: vi.fn().mockResolvedValue(true),
      isEnabled: vi.fn().mockResolvedValue(true),
      textContent: vi.fn().mockResolvedValue('text'),
      inputValue: vi.fn().mockResolvedValue('value'),
    }),
    frames: vi.fn().mockReturnValue([]),
    context: vi.fn().mockReturnValue({
      pages: vi.fn().mockReturnValue([]),
      newPage: vi.fn(),
      cookies: vi.fn().mockResolvedValue([]),
      addCookies: vi.fn(),
      clearCookies: vi.fn(),
      storageState: vi.fn().mockResolvedValue({}),
      newCDPSession: vi.fn().mockResolvedValue({
        send: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
      }),
    }),
    on: vi.fn(),
    off: vi.fn(),
    once: vi.fn(),
  };

  const mockLocator = {
    click: vi.fn(),
    dblclick: vi.fn(),
    fill: vi.fn(),
    focus: vi.fn(),
    hover: vi.fn(),
    press: vi.fn(),
    selectOption: vi.fn().mockResolvedValue(['value1']),
    check: vi.fn(),
    uncheck: vi.fn(),
    isVisible: vi.fn().mockResolvedValue(true),
    isEnabled: vi.fn().mockResolvedValue(true),
    textContent: vi.fn().mockResolvedValue('text'),
    inputValue: vi.fn().mockResolvedValue('value'),
    scrollIntoViewIfNeeded: vi.fn(),
    setInputFiles: vi.fn(),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-png')),
    dragTo: vi.fn(),
    waitFor: vi.fn(),
  };

  const mockManager = {
    launch: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    isLaunched: vi.fn().mockReturnValue(true),
    getPage: vi.fn().mockReturnValue(mockPage),
    getActiveIndex: vi.fn().mockReturnValue(0),
    getLocatorFromRef: vi.fn().mockReturnValue(mockLocator),
    getRefMap: vi.fn().mockResolvedValue(
      new Map([
        ['@e1', mockLocator],
        ['@e2', mockLocator],
      ]),
    ),
    getCDPSession: vi.fn().mockResolvedValue({
      send: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
    }),
    getSnapshot: vi.fn().mockResolvedValue({ snapshot: '- @e1 button "Click"', tree: '- @e1 button "Click"' }),
    startScreencast: vi.fn().mockResolvedValue(undefined),
    stopScreencast: vi.fn().mockResolvedValue(undefined),
    injectMouseEvent: vi.fn().mockResolvedValue(undefined),
    injectKeyboardEvent: vi.fn().mockResolvedValue(undefined),
    getContext: vi.fn().mockReturnValue(mockContext),
    getPages: vi.fn().mockReturnValue([mockPage]),
  };

  return { mockPage, mockLocator, mockContext, mockManager };
});

vi.mock('../browser-manager', () => ({
  BrowserManager: class {
    launch = mockManager.launch;
    close = mockManager.close;
    isLaunched = mockManager.isLaunched;
    getPage = mockManager.getPage;
    getActiveIndex = mockManager.getActiveIndex;
    getLocatorFromRef = mockManager.getLocatorFromRef;
    getRefMap = mockManager.getRefMap;
    getCDPSession = mockManager.getCDPSession;
    getSnapshot = mockManager.getSnapshot;
    startScreencast = mockManager.startScreencast;
    stopScreencast = mockManager.stopScreencast;
    injectMouseEvent = mockManager.injectMouseEvent;
    injectKeyboardEvent = mockManager.injectKeyboardEvent;
    newTab = vi.fn().mockResolvedValue({ index: 0, total: 1 });
    newWindow = vi.fn().mockResolvedValue({ index: 0, total: 1 });
    switchTo = vi.fn().mockResolvedValue({ index: 0, url: 'https://example.com', title: 'Example' });
    closeTab = vi.fn().mockResolvedValue({ closed: 1, remaining: 0 });
    listTabs = vi.fn().mockResolvedValue([{ index: 0, url: 'https://example.com', title: 'Example', active: true }]);
    getContext = mockManager.getContext;
    getPages = mockManager.getPages;
  },
}));

// Import AFTER vi.mock
import { AgentBrowser } from '../agent-browser';
import { BROWSER_TOOLS } from '../tools/constants';

describe('AgentBrowser', () => {
  let browser: AgentBrowser;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPage.url.mockReturnValue('https://example.com');
    mockManager.getPages.mockReturnValue([mockPage]);
    // Use 'shared' scope to get simpler shared browser behavior for unit tests
    browser = new AgentBrowser({ scope: 'shared' });
  });

  afterEach(async () => {
    await browser.close();
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('sets id starting with agent-browser', () => {
      expect(browser.id).toMatch(/^agent-browser-/);
    });

    it('sets name to AgentBrowser', () => {
      expect(browser.name).toBe('AgentBrowser');
    });

    it('sets provider to vercel-labs/agent-browser', () => {
      expect(browser.provider).toBe('vercel-labs/agent-browser');
    });

    it('starts in pending status', () => {
      expect(browser.status).toBe('pending');
    });

    it('defaults headless to true', () => {
      expect(browser.headless).toBe(true);
    });

    it('respects headless: false', () => {
      const visible = new AgentBrowser({ headless: false });
      expect(visible.headless).toBe(false);
    });

    it('accepts custom config', () => {
      const custom = new AgentBrowser({ headless: false, timeout: 5000 });
      expect(custom.status).toBe('pending');
    });

    it('throws error when cdpUrl and scope: "thread" are both provided', () => {
      // cdpUrl and scope: 'thread' are mutually exclusive
      // TypeScript prevents this at compile time, but we test runtime validation
      expect(() => {
        new AgentBrowser({
          cdpUrl: 'ws://localhost:9222',
          scope: 'thread',
        } as BrowserConfig);
      }).toThrow('Invalid browser configuration: "cdpUrl" and "scope: \'thread\'" cannot be used together');
    });

    it('allows cdpUrl with scope: "shared"', () => {
      // This should not throw
      const browserWithCdp = new AgentBrowser({
        cdpUrl: 'ws://localhost:9222',
        scope: 'shared',
      });

      expect(browserWithCdp['threadManager'].getScope()).toBe('shared');
    });

    it('respects scope when no cdpUrl is provided', () => {
      const browserWithIsolation = new AgentBrowser({
        scope: 'thread',
      });

      expect(browserWithIsolation['threadManager'].getScope()).toBe('thread');
    });

    it('defaults to shared scope when cdpUrl is provided without explicit scope', () => {
      // When cdpUrl is provided without scope, it should default to 'shared'
      // since cdpUrl connects to an existing browser that can't be isolated
      const browserWithCdp = new AgentBrowser({
        cdpUrl: 'ws://localhost:9222',
      });

      expect(browserWithCdp['threadManager'].getScope()).toBe('shared');
    });
  });

  describe('getTools', () => {
    it('returns provider tools without recording tools by default', () => {
      const tools = browser.getTools();

      expect(Object.keys(tools).sort()).toEqual(Object.values(BROWSER_TOOLS).sort());
      expect(tools.browser_record).toBeUndefined();
      expect(tools.browser_record_caption).toBeUndefined();
    });

    it('includes recording tools when opted in', () => {
      const recordingBrowser = new AgentBrowser({ scope: 'shared', recording: { outputDir: '/tmp/recordings' } });
      const tools = recordingBrowser.getTools();

      expect(tools[BROWSER_TOOLS.GOTO]).toBeDefined();
      expect(tools.browser_record).toBeDefined();
      expect(tools.browser_record_caption).toBeDefined();
      expect(Object.keys(tools).sort()).toEqual(
        [...Object.values(BROWSER_TOOLS), 'browser_record', 'browser_record_caption'].sort(),
      );
    });
  });

  describe('status lifecycle', () => {
    it('starts in pending state', () => {
      expect(browser.status).toBe('pending');
    });

    it('transitions to ready after ensureReady', async () => {
      await browser.ensureReady();
      expect(browser.status).toBe('ready');
    });

    it('transitions to closed after close', async () => {
      await browser.ensureReady();
      await browser.close();
      expect(browser.status).toBe('closed');
    });
  });

  describe('ensureReady', () => {
    it('launches browser if not running', async () => {
      expect(browser.status).toBe('pending');
      await browser.ensureReady();
      expect(browser.status).toBe('ready');
      expect(mockManager.launch).toHaveBeenCalledOnce();
    });

    it('does not relaunch if already ready', async () => {
      await browser.ensureReady();
      await browser.ensureReady();
      expect(mockManager.launch).toHaveBeenCalledOnce();
    });

    it('detects externally closed browser and re-launches', async () => {
      await browser.ensureReady();
      expect(browser.status).toBe('ready');
      expect(mockManager.launch).toHaveBeenCalledOnce();

      // Simulate browser being externally closed
      mockPage.url.mockImplementationOnce(() => {
        throw new Error('Target page, context or browser has been closed');
      });

      // ensureReady should detect disconnection and re-launch
      await browser.ensureReady();
      expect(browser.status).toBe('ready');
      expect(mockManager.launch).toHaveBeenCalledTimes(2);
    });

    it('handles "Target closed" error during status check', async () => {
      await browser.ensureReady();

      // Simulate disconnect error
      mockPage.url.mockImplementationOnce(() => {
        throw new Error('Target closed');
      });

      await browser.ensureReady();
      // Should have re-launched
      expect(mockManager.launch).toHaveBeenCalledTimes(2);
    });

    it('forwards cdpUrl and cdpHeaders to BrowserManager.launch', async () => {
      const cdpHeaders = { Authorization: 'Bearer test-token' };
      const browserWithCdp = new AgentBrowser({
        scope: 'shared',
        cdpUrl: 'wss://example.com/cdp',
        cdpHeaders,
      });

      try {
        await browserWithCdp.ensureReady();
        expect(mockManager.launch).toHaveBeenCalledWith(
          expect.objectContaining({
            cdpUrl: 'wss://example.com/cdp',
            cdpHeaders,
          }),
        );
      } finally {
        await browserWithCdp.close();
      }
    });

    it('omits cdpHeaders from launch options when not configured', async () => {
      await browser.ensureReady();
      const launchOptions = mockManager.launch.mock.calls[0]?.[0];
      expect(launchOptions).toBeDefined();
      expect(launchOptions).not.toHaveProperty('cdpHeaders');
    });
  });

  describe('isBrowserRunning', () => {
    it('returns false before any operations', () => {
      expect(browser.isBrowserRunning()).toBe(false);
    });

    it('returns true after browser is launched', async () => {
      await browser.ensureReady();
      expect(browser.isBrowserRunning()).toBe(true);
    });
  });

  describe('close', () => {
    it('is a no-op when browser has not been launched', async () => {
      await browser.close();
      expect(mockManager.close).not.toHaveBeenCalled();
    });

    it('closes the browser and updates status', async () => {
      await browser.ensureReady();
      expect(browser.status).toBe('ready');

      await browser.close();
      expect(mockManager.close).toHaveBeenCalledOnce();
      expect(browser.status).toBe('closed');
    });

    it('is safe to call multiple times', async () => {
      await browser.ensureReady();
      await browser.close();
      await browser.close();
      // close on the manager should only be called once
      expect(mockManager.close).toHaveBeenCalledOnce();
    });

    it('preserves agent close reason in the last browser state', async () => {
      await browser.ensureReady();
      browser.markBrowserCloseReason('agent');

      await browser.close();

      expect(browser.getLastBrowserState()).toEqual(expect.objectContaining({ closeReason: 'agent' }));
    });

    it('preserves user close reason when the browser disconnects externally', async () => {
      await browser.ensureReady();
      const closeHandler = mockContext.on.mock.calls.find(([event]) => event === 'close')?.[1];

      closeHandler?.();

      expect(browser.getLastBrowserState()).toEqual(expect.objectContaining({ closeReason: 'user' }));
    });

    it('does not reuse stale close reasons after relaunch', async () => {
      await browser.ensureReady();
      browser.markBrowserCloseReason('agent');
      await browser.close();
      await browser.ensureReady();
      const closeHandler = mockContext.on.mock.calls.findLast(([event]) => event === 'close')?.[1];

      closeHandler?.();

      expect(browser.getLastBrowserState()).toEqual(expect.objectContaining({ closeReason: 'user' }));
    });
  });

  // =============================================================================
  // Core Tools (9)
  // =============================================================================

  describe('goto', () => {
    beforeEach(async () => {
      await browser.ensureReady();
    });

    it('navigates to a URL', async () => {
      const result = await browser.goto({ url: 'https://example.com' });

      expect(result.success).toBe(true);
      expect(result.url).toBe('https://example.com');
      expect(mockPage.goto).toHaveBeenCalled();
    });

    it('supports waitUntil option', async () => {
      await browser.goto({ url: 'https://example.com', waitUntil: 'networkidle' });

      expect(mockPage.goto).toHaveBeenCalledWith(
        'https://example.com',
        expect.objectContaining({ waitUntil: 'networkidle' }),
      );
    });

    it('marks tool-driven navigation as agent initiated', async () => {
      await browser.goto({ url: 'https://example.com' });

      await expect(browser.getBrowserState()).resolves.toEqual(
        expect.objectContaining({ activeUrlChangeSource: 'agent' }),
      );
    });

    it('does not reuse a stale agent navigation source for user URL changes', async () => {
      await browser.goto({ url: 'https://example.com' });
      await browser.getBrowserState();
      mockPage.url.mockReturnValue('https://www.google.com/');

      await expect(browser.getBrowserState()).resolves.toEqual(
        expect.objectContaining({ activeUrlChangeSource: 'user' }),
      );
    });
  });

  describe('snapshot', () => {
    beforeEach(async () => {
      await browser.ensureReady();
    });

    it('returns accessibility tree snapshot', async () => {
      const result = await browser.snapshot({});

      expect(result.success).toBe(true);
      expect(result.snapshot).toContain('@e1');
      expect(result.title).toBe('Example');
      expect(result.url).toBe('https://example.com');
    });
  });

  describe('click', () => {
    beforeEach(async () => {
      await browser.ensureReady();
      // Populate refMap by calling snapshot first
      await browser.snapshot({});
    });

    it('clicks an element by ref', async () => {
      const result = await browser.click({ ref: '@e1' });

      expect(result.success).toBe(true);
      expect(mockLocator.click).toHaveBeenCalled();
    });

    it('supports double-click via clickCount', async () => {
      await browser.click({ ref: '@e1', clickCount: 2 });

      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ clickCount: 2 }));
    });

    it('supports button option', async () => {
      await browser.click({ ref: '@e1', button: 'right' });

      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ button: 'right' }));
    });

    it('waits for load state when waitUntil is set', async () => {
      await browser.click({ ref: '@e1', waitUntil: 'networkidle', timeout: 1234 });

      expect(mockPage.waitForNavigation).toHaveBeenCalledWith(
        expect.objectContaining({ waitUntil: 'networkidle', timeout: 1234 }),
      );
      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ timeout: 1234 }));
    });

    it('does not wait for load state when waitUntil is omitted', async () => {
      await browser.click({ ref: '@e1' });

      expect(mockPage.waitForNavigation).not.toHaveBeenCalled();
    });

    it('does not leave an unhandled rejection when the navigation wait rejects while the click is still pending', async () => {
      // The navigation wait is started before the click and shares its timeout,
      // so when the click is slow or blocked the navigation timer always fires
      // first — while `await navigation` has not been reached yet. Without a
      // pre-attached handler that rejection is unhandled and kills the process.
      //
      // Note: waitForNavigation must be a plain function here, not a vi.fn() —
      // vitest attaches handlers to promises returned from mocks (to track
      // `mock.settledResults`), which would mask the unhandled rejection.
      let rejectNavigation!: (error: Error) => void;
      const navigationPromise = new Promise((_resolve, reject) => {
        rejectNavigation = reject;
      });
      const originalWaitForNavigation = mockPage.waitForNavigation;
      mockPage.waitForNavigation = (() => navigationPromise) as unknown as typeof mockPage.waitForNavigation;

      mockLocator.click.mockImplementation(async () => {
        rejectNavigation(new Error('page.waitForNavigation: Timeout 100ms exceeded.'));
        // Let the navigation rejection settle while the click is still pending
        await new Promise(resolve => setTimeout(resolve, 20));
        throw new Error('locator.click: Timeout 100ms exceeded.');
      });

      const onUnhandledRejection = vi.fn();
      process.on('unhandledRejection', onUnhandledRejection);
      try {
        const result = await browser.click({ ref: '@e1', waitUntil: 'domcontentloaded' });

        expect(result.success).toBe(false);
        // unhandledRejection fires on a later macrotask — flush before asserting
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(onUnhandledRejection).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
        mockPage.waitForNavigation = originalWaitForNavigation;
      }
    });
  });

  describe('type', () => {
    beforeEach(async () => {
      await browser.ensureReady();
      await browser.snapshot({});
    });

    it('types text into an element', async () => {
      const result = await browser.type({ ref: '@e1', text: 'Hello World' });

      expect(result.success).toBe(true);
      expect(mockLocator.fill).toHaveBeenCalledWith('Hello World', expect.any(Object));
    });

    it('clears before typing when clear option is set', async () => {
      await browser.type({ ref: '@e1', text: 'New text', clear: true });

      // Should fill with empty string first to clear
      expect(mockLocator.fill).toHaveBeenCalledWith('', expect.any(Object));
      expect(mockLocator.fill).toHaveBeenCalledWith('New text', expect.any(Object));
    });
  });

  describe('press', () => {
    beforeEach(async () => {
      await browser.ensureReady();
    });

    it('presses a keyboard key', async () => {
      const result = await browser.press({ key: 'Enter' });

      expect(result.success).toBe(true);
      expect(mockPage.keyboard.press).toHaveBeenCalledWith('Enter');
    });

    it('supports key combinations', async () => {
      await browser.press({ key: 'Control+a' });

      expect(mockPage.keyboard.press).toHaveBeenCalledWith('Control+a');
    });

    it('waits for load state when waitUntil is set', async () => {
      await browser.press({ key: 'Enter', waitUntil: 'load', timeout: 1234 });

      expect(mockPage.waitForNavigation).toHaveBeenCalledWith(
        expect.objectContaining({ waitUntil: 'load', timeout: 1234 }),
      );
    });

    it('does not wait for load state when waitUntil is omitted', async () => {
      await browser.press({ key: 'Enter' });

      expect(mockPage.waitForNavigation).not.toHaveBeenCalled();
    });

    it('does not leave an unhandled rejection when the navigation wait rejects while the key press is still pending', async () => {
      // Same dangling-navigation pattern as the click regression test.
      let rejectNavigation!: (error: Error) => void;
      const navigationPromise = new Promise((_resolve, reject) => {
        rejectNavigation = reject;
      });
      const originalWaitForNavigation = mockPage.waitForNavigation;
      mockPage.waitForNavigation = (() => navigationPromise) as unknown as typeof mockPage.waitForNavigation;

      mockPage.keyboard.press.mockImplementation(async () => {
        rejectNavigation(new Error('page.waitForNavigation: Timeout 100ms exceeded.'));
        await new Promise(resolve => setTimeout(resolve, 20));
        throw new Error('keyboard.press: Timeout 100ms exceeded.');
      });

      const onUnhandledRejection = vi.fn();
      process.on('unhandledRejection', onUnhandledRejection);
      try {
        const result = await browser.press({ key: 'Enter', waitUntil: 'domcontentloaded' });

        expect(result.success).toBe(false);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(onUnhandledRejection).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
        mockPage.waitForNavigation = originalWaitForNavigation;
      }
    });
  });

  describe('select', () => {
    beforeEach(async () => {
      await browser.ensureReady();
      await browser.snapshot({});
    });

    it('selects a dropdown option by value', async () => {
      const result = await browser.select({ ref: '@e1', value: 'option1' });

      expect(result.success).toBe(true);
      expect(result.selected).toEqual(['value1']);
      expect(mockLocator.selectOption).toHaveBeenCalled();
    });

    it('waits for load state when waitUntil is set', async () => {
      await browser.select({ ref: '@e1', value: 'option1', waitUntil: 'domcontentloaded', timeout: 1234 });

      expect(mockPage.waitForNavigation).toHaveBeenCalledWith(
        expect.objectContaining({ waitUntil: 'domcontentloaded', timeout: 1234 }),
      );
      expect(mockLocator.selectOption).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ timeout: 1234 }),
      );
    });

    it('does not wait for load state when waitUntil is omitted', async () => {
      await browser.select({ ref: '@e1', value: 'option1' });

      expect(mockPage.waitForNavigation).not.toHaveBeenCalled();
    });

    it('does not leave an unhandled rejection when the navigation wait rejects while the selection is still pending', async () => {
      // Same dangling-navigation pattern as the click regression test.
      let rejectNavigation!: (error: Error) => void;
      const navigationPromise = new Promise((_resolve, reject) => {
        rejectNavigation = reject;
      });
      const originalWaitForNavigation = mockPage.waitForNavigation;
      mockPage.waitForNavigation = (() => navigationPromise) as unknown as typeof mockPage.waitForNavigation;

      mockLocator.selectOption.mockImplementation(async () => {
        rejectNavigation(new Error('page.waitForNavigation: Timeout 100ms exceeded.'));
        await new Promise(resolve => setTimeout(resolve, 20));
        throw new Error('locator.selectOption: Timeout 100ms exceeded.');
      });

      const onUnhandledRejection = vi.fn();
      process.on('unhandledRejection', onUnhandledRejection);
      try {
        const result = await browser.select({ ref: '@e1', value: 'option1', waitUntil: 'domcontentloaded' });

        expect(result.success).toBe(false);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(onUnhandledRejection).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
        mockPage.waitForNavigation = originalWaitForNavigation;
      }
    });
  });

  describe('scroll', () => {
    beforeEach(async () => {
      await browser.ensureReady();
      await browser.snapshot({});
    });

    it('scrolls down', async () => {
      const result = await browser.scroll({ direction: 'down' });

      expect(result.success).toBe(true);
      expect(mockPage.evaluate).toHaveBeenCalled();
    });

    it('scrolls element into view by ref', async () => {
      const result = await browser.scroll({ direction: 'down', ref: '@e1' });

      expect(result.success).toBe(true);
      expect(mockLocator.scrollIntoViewIfNeeded).toHaveBeenCalled();
    });
  });

  // =============================================================================
  // Extended Tools
  // =============================================================================

  describe('hover', () => {
    beforeEach(async () => {
      await browser.ensureReady();
      await browser.snapshot({});
    });

    it('hovers over an element', async () => {
      const result = await browser.hover({ ref: '@e1' });

      expect(result.success).toBe(true);
      expect(mockLocator.hover).toHaveBeenCalled();
    });
  });

  describe('back', () => {
    beforeEach(async () => {
      await browser.ensureReady();
    });

    it('navigates back', async () => {
      const result = await browser.back();

      expect(result.success).toBe(true);
      expect(mockPage.goBack).toHaveBeenCalled();
    });
  });

  // Tool tests (dialog, drag, evaluate) are in __tests__/*.test.ts

  // =============================================================================
  // Screencast
  // =============================================================================

  describe('screencast', () => {
    it('starts screencast when browser is ready', async () => {
      await browser.ensureReady();
      const stream = await browser.startScreencast();

      expect(stream).toBeDefined();
    });

    it('returns null when starting screencast if browser is not active', async () => {
      const stream = await browser.startScreencastIfBrowserActive();
      expect(stream).toBeNull();
    });
  });

  // =============================================================================
  // Lazy Initialization
  // =============================================================================

  describe('lazy initialization', () => {
    it('does not launch browser at construction time', () => {
      expect(mockManager.launch).not.toHaveBeenCalled();
    });

    it('launches browser only once for concurrent ensureReady calls', async () => {
      await Promise.all([browser.ensureReady(), browser.ensureReady()]);
      expect(mockManager.launch).toHaveBeenCalledOnce();
    });
  });

  // Earlier tests leave failing click/press implementations on the shared mocks.
  const resetActionMocks = () => {
    mockLocator.click.mockReset();
    mockPage.keyboard.press.mockReset();
    mockManager.getLocatorFromRef.mockReturnValue(mockLocator);
  };

  describe('snapshot after action', () => {
    const runTool = async (name: string, input: Record<string, unknown>, target: AgentBrowser = browser) => {
      const tool = target.getTools()[name]!;
      return (await tool.execute!(input as never, { agent: {} } as never)) as Record<string, unknown>;
    };

    beforeEach(async () => {
      resetActionMocks();
      await browser.ensureReady();
      await browser.snapshot({});
      mockManager.getSnapshot.mockClear();
    });

    it('returns a fresh snapshot in the result of an action tool', async () => {
      const result = await runTool(BROWSER_TOOLS.CLICK, { ref: '@e1' });

      expect(result.success).toBe(true);
      expect(result.snapshot).toContain('@e1');
      expect(result.elementCount).toBe(1);
      expect(result.title).toBe('Example');
      expect(result.hint).toContain('no need to call browser_snapshot');
      expect(mockManager.getSnapshot).toHaveBeenCalledWith(expect.objectContaining({ interactive: true }));
    });

    it('adds a snapshot to goto, type and press results too', async () => {
      for (const [name, input] of [
        [BROWSER_TOOLS.GOTO, { url: 'https://example.com/next' }],
        [BROWSER_TOOLS.TYPE, { ref: '@e1', text: 'hello' }],
        [BROWSER_TOOLS.PRESS, { key: 'Enter' }],
      ] as const) {
        const result = await runTool(name, input);
        expect(result.snapshot, name).toContain('@e1');
      }
    });

    it('leaves a failed action unchanged', async () => {
      mockManager.getLocatorFromRef.mockReturnValueOnce(null);

      const result = await runTool(BROWSER_TOOLS.CLICK, { ref: '@missing' });

      expect(result.success).toBe(false);
      expect(result.snapshot).toBeUndefined();
      expect(mockManager.getSnapshot).not.toHaveBeenCalled();
    });

    it('keeps the previous behavior when snapshotAfterAction is false', async () => {
      const plain = new AgentBrowser({ scope: 'shared', snapshotAfterAction: false });
      await plain.ensureReady();

      const result = await runTool(BROWSER_TOOLS.CLICK, { ref: '@e1' }, plain);

      expect(result.success).toBe(true);
      expect(result.snapshot).toBeUndefined();
      expect(result.hint).toContain('Take a new snapshot');
      await plain.close();
    });
  });

  describe('timeouts', () => {
    beforeEach(async () => {
      resetActionMocks();
      await browser.ensureReady();
      await browser.snapshot({});
    });

    it('uses a short default timeout for element actions', async () => {
      await browser.click({ ref: '@e1' });

      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ timeout: 5000 }));
    });

    it('keeps a longer default timeout for navigation', async () => {
      await browser.goto({ url: 'https://example.com' });
      await browser.click({ ref: '@e1', waitUntil: 'load' });

      expect(mockPage.goto).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ timeout: 30000 }));
      expect(mockPage.waitForNavigation).toHaveBeenCalledWith(expect.objectContaining({ timeout: 30000 }));
    });

    it('applies the timeout and navigationTimeout config options', async () => {
      const custom = new AgentBrowser({ scope: 'shared', timeout: 2000, navigationTimeout: 9000 });
      await custom.ensureReady();
      await custom.snapshot({});

      await custom.click({ ref: '@e1' });
      await custom.goto({ url: 'https://example.com' });

      expect(mockLocator.click).toHaveBeenCalledWith(expect.objectContaining({ timeout: 2000 }));
      expect(mockPage.goto).toHaveBeenCalledWith('https://example.com', expect.objectContaining({ timeout: 9000 }));
      await custom.close();
    });
  });

  describe('batch', () => {
    beforeEach(async () => {
      resetActionMocks();
      await browser.ensureReady();
      await browser.snapshot({});
      mockManager.getSnapshot.mockClear();
    });

    it('runs every step in order and returns one snapshot', async () => {
      const result = await browser.batch({
        steps: [
          { action: 'type', ref: '@e1', text: 'Ada' },
          { action: 'type', ref: '@e2', text: 'ada@example.com' },
          { action: 'click', ref: '@e1' },
        ],
      });

      expect(result.success).toBe(true);
      expect(result.completed).toBe(3);
      expect(result.steps.map(s => s.action)).toEqual(['type', 'type', 'click']);
      expect(mockLocator.fill.mock.calls.map(c => c[0])).toEqual(['Ada', 'ada@example.com']);
      expect(mockLocator.click).toHaveBeenCalledTimes(1);
      expect(mockManager.getSnapshot).toHaveBeenCalledTimes(1);
      expect(result.snapshot).toContain('@e1');
      expect(result.stopped).toBeUndefined();
    });

    it('stops at the first failed step', async () => {
      mockManager.getLocatorFromRef.mockImplementation((ref: string) => (ref === '@gone' ? null : mockLocator));

      const result = await browser.batch({
        steps: [
          { action: 'type', ref: '@e1', text: 'Ada' },
          { action: 'click', ref: '@gone' },
          { action: 'click', ref: '@e1' },
        ],
      });

      expect(result.success).toBe(false);
      expect(result.completed).toBe(1);
      expect(result.stopped).toMatchObject({ reason: 'error', atStep: 1 });
      expect(result.steps[1]).toMatchObject({ success: false, error: expect.stringContaining('@gone') });
      expect(mockLocator.click).not.toHaveBeenCalled();
      expect(result.snapshot).toContain('@e1');
    });

    it('rejects a step whose inputs do not fit its action', async () => {
      const result = await browser.batch({ steps: [{ action: 'type', ref: '@e1' }] });

      expect(result.success).toBe(false);
      expect(result.stopped).toMatchObject({ reason: 'error', atStep: 0 });
      expect(result.stopped?.message).toContain('Invalid type step');
      expect(mockLocator.fill).not.toHaveBeenCalled();
    });

    it('skips later ref steps once a step moves to a new page', async () => {
      mockLocator.click.mockImplementationOnce(async () => {
        mockPage.url.mockReturnValue('https://example.com/checkout');
      });

      const result = await browser.batch({
        steps: [
          { action: 'click', ref: '@e1' },
          { action: 'type', ref: '@e2', text: 'stale' },
        ],
      });

      expect(result.success).toBe(false);
      expect(result.completed).toBe(1);
      expect(result.stopped).toMatchObject({ reason: 'navigated', atStep: 0 });
      expect(mockLocator.fill).not.toHaveBeenCalled();
      expect(result.url).toBe('https://example.com/checkout');
    });

    it('keeps going after navigation when later steps use no refs', async () => {
      const result = await browser.batch({
        steps: [
          { action: 'goto', url: 'https://example.com/search' },
          { action: 'press', key: 'Tab' },
        ],
      });

      expect(result.success).toBe(true);
      expect(result.completed).toBe(2);
      expect(mockPage.keyboard.press).toHaveBeenCalledWith('Tab');
    });

    it('is exposed as the browser_batch tool', async () => {
      const tool = browser.getTools()[BROWSER_TOOLS.BATCH]!;
      const result = (await tool.execute!(
        { steps: [{ action: 'press', key: 'Enter' }] } as never,
        {
          agent: {},
        } as never,
      )) as { success: boolean; completed: number };

      expect(result.success).toBe(true);
      expect(result.completed).toBe(1);
    });
  });
});
