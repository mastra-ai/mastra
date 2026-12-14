import {
  MastraBrowser,
  ScreencastStreamImpl,
  DEFAULT_THREAD_ID,
  createBrowserRecordingTools,
  resolveLaunchViewport,
} from '@mastra/core/browser';
import type {
  BrowserCookie,
  BrowserState,
  BrowserTabState,
  BrowserToolError,
  ScreencastOptions,
  ScreencastStream,
  CdpSessionProvider,
  CdpSessionLike,
  MouseEventParams,
  KeyboardEventParams,
  ThreadSession,
} from '@mastra/core/browser';
import type { Tool } from '@mastra/core/tools';

import type { Page, Locator } from 'playwright-core';
import type { z } from 'zod';
import { BrowserManager } from './browser-manager';
import type { BrowserLaunchOptions } from './browser-manager';
import type {
  GotoInput,
  SnapshotInput,
  ClickInput,
  TypeInput,
  PressInput,
  SelectInput,
  ScrollInput,
  HoverInput,
  DialogInput,
  WaitInput,
  TabsInput,
  DragInput,
  EvaluateInput,
  ScreenshotInput,
  BatchInput,
  BatchStep,
  BatchAction,
} from './schemas';
import {
  clickInputSchema,
  typeInputSchema,
  pressInputSchema,
  selectInputSchema,
  hoverInputSchema,
  scrollInputSchema,
  waitInputSchema,
  gotoInputSchema,
} from './schemas';
import { AgentBrowserThreadManager } from './thread-manager';
import type { CreateAgentBrowserThreadManager } from './thread-manager';
import { createAgentBrowserTools } from './tools';
import type { BrowserConfig } from './types';
import { getBrowserPid } from './utils';

/** Default timeout for element actions such as click, type and select. */
const DEFAULT_ACTION_TIMEOUT_MS = 5000;
/** Default timeout for navigation: goto, back and actions with `waitUntil`. */
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30000;
/** Longest pause browser_wait takes when called with a timeout and no ref. */
const MAX_WAIT_PAUSE_MS = 10000;
/** How long browser_wait waits for the page to load when called with no ref and no timeout. */
const DEFAULT_LOAD_WAIT_MS = 5000;
/** How long an action's snapshot waits for the DOM to settle before reading the page. */
const SNAPSHOT_SETTLE_MS = 2000;

/** Results of actions that may carry a fresh page snapshot. */
type ActionResult = { success: true; hint?: string; [key: string]: unknown } | BrowserToolError;

/** Fields added to an action's result when `snapshotAfterAction` is on. */
export type ActionSnapshotFields = {
  snapshot: string;
  url: string;
  title: string;
  elementCount: number;
  scroll: string;
  hint: string;
};

/** Result of one step in browser_batch. */
export type BatchStepResult = {
  index: number;
  action: BatchAction;
  success: boolean;
  /** Error message when the step failed. */
  error?: string;
};

/** Result of browser_batch. */
export type BatchResult = {
  /** True when every step ran and succeeded. */
  success: boolean;
  completed: number;
  total: number;
  steps: BatchStepResult[];
  /** Why the batch stopped early, if it did. */
  stopped?: { reason: 'error' | 'navigated'; atStep: number; message: string; recoveryHint?: string };
  hint: string;
} & Partial<Omit<ActionSnapshotFields, 'hint'>>;

/** Schema each browser_batch step is checked against, by action. */
const BATCH_STEP_SCHEMAS: Record<BatchAction, z.ZodType> = {
  click: clickInputSchema,
  type: typeInputSchema,
  press: pressInputSchema,
  select: selectInputSchema,
  hover: hoverInputSchema,
  scroll: scrollInputSchema,
  wait: waitInputSchema,
  goto: gotoInputSchema,
};

function stripHash(url: string): string {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
}

/** AgentBrowser accepts an optional thread-manager factory (see {@link CreateAgentBrowserThreadManager}). */
export type AgentBrowserConfig = BrowserConfig & {
  createThreadManager?: CreateAgentBrowserThreadManager;
};

/**
 * AgentBrowser - Browser automation using agent-browser (vercel-labs/agent-browser)
 *
 * Uses snapshot + refs pattern for LLM-friendly element targeting.
 */
export class AgentBrowser extends MastraBrowser {
  override readonly id: string;
  override readonly name: string = 'AgentBrowser';
  override readonly provider: string = 'vercel-labs/agent-browser';

  /** Shared browser manager instance (for 'shared' scope) - narrowed type from base class */
  declare protected sharedManager: BrowserManager | null;
  /** Timeout for element actions (click, type, select, ...). Matches Playwright MCP's 5s action timeout. */
  private defaultTimeout = DEFAULT_ACTION_TIMEOUT_MS;
  /** Timeout for page navigation (goto, back, waitUntil). */
  private navigationTimeout = DEFAULT_NAVIGATION_TIMEOUT_MS;
  /** Whether action tools return a fresh snapshot (see `snapshotAfterAction` in the config). */
  private snapshotAfterAction = true;
  /** Pending PID lookups — awaited in disconnect handlers to avoid racing. */
  private pidLookups = new Set<Promise<void>>();
  private readonly pendingCloseReasons = new Map<string, 'agent' | 'user' | 'process_restart' | 'error'>();
  private readonly activeUrlChangeSources = new Map<string, { url: string; source: 'agent' | 'user' }>();

  /** Thread manager - narrowed type from base class */
  declare protected threadManager: AgentBrowserThreadManager;
  private browserConfig: BrowserConfig;

  constructor(config: AgentBrowserConfig = {}) {
    super(config);
    this.browserConfig = config;
    this.id = `agent-browser-${Date.now()}`;
    if (config.timeout) {
      this.defaultTimeout = config.timeout;
    }
    this.navigationTimeout = config.navigationTimeout ?? config.timeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
    this.snapshotAfterAction = config.snapshotAfterAction ?? true;

    // Default to 'shared' when cdpUrl is provided (connecting to existing browser)
    // Default to 'thread' otherwise (launching new browsers per thread)
    const effectiveScope = config.cdpUrl ? (config.scope ?? 'shared') : (config.scope ?? 'thread');

    // Initialize thread manager (optional factory for extensions like Firecrawl per-thread sessions)
    const threadManagerConfig = {
      scope: effectiveScope,
      browserConfig: { ...config, headless: this.headless },
      resolveCdpUrl: this.resolveCdpUrl.bind(this),
      logger: this.logger,
      // When a new thread session is created, notify listeners so screencast can start
      onSessionCreated: (session: ThreadSession) => {
        // Trigger onBrowserReady callbacks for this specific thread
        // This allows ViewerRegistry to start screencast for just this thread
        this.notifyBrowserReady(session.threadId);
      },
      // When a new browser is created for a thread, set up close listener
      onBrowserCreated: (manager: BrowserManager, threadId: string) => {
        // Skip PID capture for browsers we reached over CDP (issue #23588) —
        // their PID lives in another namespace. Subclasses that always drive a
        // remote browser (e.g. Firecrawl per-thread sessions) override
        // `isRemoteThreadBrowser`.
        this.setupCloseListenerForThread(manager, threadId, this.isRemoteThreadBrowser());
      },
      // Cookies go in before saved tabs reload, so restored pages load signed in.
      onBrowserOpened: (threadId: string) => this.addPendingCookies(threadId),
      // Thread browsers start Chrome outside launch(), so check the profile lock here too.
      beforeLaunch: () => this.prepareThreadProfile(),
    };
    const createTm =
      config.createThreadManager ??
      ((opts: ConstructorParameters<typeof AgentBrowserThreadManager>[0]) => new AgentBrowserThreadManager(opts));
    this.threadManager = createTm(threadManagerConfig);
  }

  // ---------------------------------------------------------------------------
  // Thread Scope (delegated to ThreadManager)
  // ---------------------------------------------------------------------------

  /**
   * Ensure browser is ready and thread session exists.
   * Creates a new page/context for the current thread if needed.
   *
   * For 'thread' scope, we need to create the thread session BEFORE
   * calling super.ensureReady() because the base class's ensureReady() will
   * call checkBrowserAlive(), which needs at least one thread browser to exist.
   */
  override async ensureReady(): Promise<void> {
    const scope = this.threadManager.getScope();
    const threadId = this.getCurrentThread();
    const existingSession = this.threadManager.hasSession(threadId);

    // For 'thread' scope, create the thread session first
    // This ensures checkBrowserAlive() has a browser to check
    if (scope === 'thread' && !existingSession) {
      await this.getManagerForThread(threadId);
    }

    await super.ensureReady();

    // For 'thread' scope with existing session, just verify it's accessible
    if (scope === 'thread' && existingSession) {
      await this.getManagerForThread(threadId);
    }
  }

  /**
   * Get the browser manager for the current thread.
   * Delegates to ThreadManager for scope handling.
   */
  async getManagerForThread(threadId?: string): Promise<BrowserManager> {
    const effectiveThreadId = threadId ?? this.getCurrentThread();
    const scope = this.threadManager.getScope();

    // In 'thread' scope with no specific threadId, check for an existing manager first
    // to avoid creating a new session unnecessarily
    if (scope === 'thread' && (!effectiveThreadId || effectiveThreadId === DEFAULT_THREAD_ID)) {
      const existingManager = this.threadManager.getExistingManagerForThread(effectiveThreadId);
      if (existingManager) {
        return existingManager;
      }
      // Fall through to create a session for DEFAULT_THREAD_ID
    }

    const manager = await this.threadManager.getManagerForThread(effectiveThreadId);
    await this.addPendingCookies(effectiveThreadId);
    return manager;
  }

  /**
   * In thread scope launch() starts no Chrome (each thread launches its own,
   * sometimes before launch() runs), so the profile is only prepared right
   * before a thread's browser starts.
   */
  protected override getLocalProfilePath(): string | undefined {
    if (this.threadManager?.getScope() === 'thread' && !this.preparingThreadProfile) return undefined;
    return super.getLocalProfilePath();
  }

  private preparingThreadProfile = false;

  private async prepareThreadProfile(): Promise<void> {
    // Cores before prepareLocalProfile() existed (still in the peer range) skip this.
    const prepare = (this as unknown as { prepareLocalProfile?: () => Promise<void> }).prepareLocalProfile;
    if (typeof prepare !== 'function') return;
    this.preparingThreadProfile = true;
    try {
      await prepare.call(this);
    } finally {
      this.preparingThreadProfile = false;
    }
  }

  protected override async addCookiesToOpenBrowser(cookies: BrowserCookie[], threadId: string): Promise<boolean> {
    const context = this.threadManager.getExistingManagerForThread(threadId)?.getContext();
    if (!context) return false;
    await context.addCookies(cookies);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  protected override async doLaunch(): Promise<void> {
    this.pendingCloseReasons.clear();
    this.activeUrlChangeSources.clear();

    const scope = this.threadManager.getScope();

    // For 'thread' scope, don't launch a shared browser.
    // Each thread will get its own dedicated browser via createSession().
    if (scope === 'thread') {
      // Create a placeholder manager that's never launched.
      // Thread-specific browsers are created in ThreadManager.createSession().
      this.sharedManager = new BrowserManager();
      this.threadManager.setSharedManager(this.sharedManager);
      // Don't call notifyBrowserReady() here - that happens in onSessionCreated
      // when the first thread creates its dedicated browser.
      return;
    }

    // For 'shared' scope, launch the shared browser
    this.sharedManager = new BrowserManager();

    const localConfig = this.config as BrowserConfig;
    const launchOptions: BrowserLaunchOptions & { cdpHeaders?: Record<string, string> } = {
      headless: this.headless,
      ...resolveLaunchViewport(localConfig.viewport),
      profile: localConfig.profile,
      executablePath: localConfig.executablePath,
      storageState: localConfig.storageState,
    };

    // Resolve CDP URL if provided (can be string or function)
    if (localConfig.cdpUrl) {
      launchOptions.cdpUrl = await this.resolveCdpUrl(localConfig.cdpUrl);
    }
    if (localConfig.cdpHeaders) {
      launchOptions.cdpHeaders = localConfig.cdpHeaders;
    }
    // Launch arguments only apply to a browser we start ourselves — a resolved
    // `cdpUrl` attaches to an existing browser instead.
    const launchArgs = [...(launchOptions.args ?? []), ...(localConfig.args ?? [])];
    if (launchArgs.length && !launchOptions.cdpUrl) {
      launchOptions.args = launchArgs;
    }

    await this.sharedManager.launch(launchOptions);

    // Register the shared manager with ThreadManager
    this.threadManager.setSharedManager(this.sharedManager);

    // Set up close listeners to detect external browser closure.
    // A resolved `cdpUrl` means we connected to an existing (remote/container)
    // browser we do not own — don't capture its PID (issue #23588).
    this.setupCloseListenerForSharedScope(this.sharedManager, Boolean(launchOptions.cdpUrl));
  }

  /**
   * Set up close event listeners for 'shared' scope browser.
   * This handles the case where the shared browser is closed externally.
   */
  protected setupCloseListenerForSharedScope(manager: BrowserManager, connectedOverCdp = false): void {
    try {
      // Capture the Chrome process PID via CDP while the browser is alive.
      // The base class uses this to kill orphaned child processes on disconnect.
      // Guard: only store if this manager is still the active shared manager,
      // otherwise a stale lookup could overwrite a newer PID.
      //
      // Never capture the PID when we connected to an existing browser over
      // `cdpUrl` (issue #23588): that browser runs in another PID namespace (a
      // container, a remote host), so its PID is meaningless — and dangerous —
      // to signal locally. Leaving `sharedBrowserPid` unset makes the base
      // class's process-group cleanup a safe no-op for remote browsers.
      let pidLookup: Promise<void> | undefined;
      if (!connectedOverCdp) {
        pidLookup = getBrowserPid(manager)
          .then(pid => {
            if (pid && this.sharedManager === manager) this.sharedBrowserPid = pid;
          })
          .finally(() => {
            if (pidLookup) this.pidLookups.delete(pidLookup);
          });
        this.pidLookups.add(pidLookup);
      }

      let disconnectHandled = false;
      const handleDisconnect = () => {
        if (disconnectHandled) return;
        disconnectHandled = true;
        this.rememberClosedBrowserState(manager, 'user');
        // Wait for PID lookup to complete before cleanup, so killProcessGroup
        // has the actual PID instead of undefined.
        void Promise.resolve(pidLookup)
          .catch(() => undefined)
          .then(() => this.handleBrowserDisconnected());
      };

      // Listen for context close (fires when browser window is closed)
      const context = manager.getContext();
      if (context) {
        context.on('close', handleDisconnect);
      }

      // Listen for last page closing (primary detection method)
      const pages = manager.getPages();
      for (const page of pages) {
        page.on('close', () => {
          const remainingPages = manager.getPages();
          if (remainingPages.length === 0) {
            handleDisconnect();
          }
        });
      }
    } catch {
      // Ignore errors setting up close listener
    }
  }

  protected override async doClose(): Promise<void> {
    // Ensure all PID lookups have resolved before closing, so killProcessGroup
    // (called by the base class after doClose) has the correct PID.
    await Promise.allSettled([...this.pidLookups]);
    this.pidLookups.clear();

    // Close all thread sessions via ThreadManager
    await this.threadManager.destroyAllSessions();
    this.setCurrentThread(undefined); // Reset to default thread

    // Close the main browser manager (only for 'shared' scope where it's actually launched)
    const scope = this.threadManager.getScope();
    if (scope === 'shared' && this.sharedManager) {
      await this.sharedManager.close();
    }
    this.sharedManager = null;
  }

  override async closeThreadSession(threadId: string): Promise<void> {
    const manager = this.threadManager.getExistingManagerForThread(threadId);
    if (manager) {
      const state = this.getBrowserStateForManager(manager, threadId);
      if (state) this.threadManager.updateBrowserState(threadId, state);
    }
    await super.closeThreadSession(threadId);
  }

  /**
   * Check if the browser is still alive by verifying the page is connected.
   * Called by base class ensureReady() to detect externally closed browsers.
   */
  protected async checkBrowserAlive(): Promise<boolean> {
    const scope = this.threadManager.getScope();

    // For 'thread' scope, check if any thread browsers are running
    if (scope === 'thread') {
      return this.threadManager.hasActiveThreadManagers();
    }

    // For 'shared' scope, check the shared browser
    if (!this.sharedManager) {
      return false;
    }
    try {
      const page = this.sharedManager.getPage();
      // Will throw if browser is disconnected
      const url = page.url();
      // Save browser state for potential restore on relaunch
      if (url && url !== 'about:blank') {
        const state = await this.getBrowserState();
        if (state) {
          this.lastBrowserState = state;
        }
      }
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (this.isDisconnectionError(msg)) {
        this.logger.debug?.('Browser was externally closed');
      }
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  /**
   * Get the browser tools for this provider.
   * Returns 17 flat tools for browser automation, including browser_batch.
   */
  getTools(): Record<string, Tool<any, any>> {
    const tools = createAgentBrowserTools(this);
    if (this.browserConfig.recording) {
      Object.assign(tools, createBrowserRecordingTools(this, this.browserConfig.recording));
    }

    const exclude = this.browserConfig.excludeTools;
    if (exclude?.length) {
      for (const name of exclude) {
        delete tools[name];
      }
    }
    return tools;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private browserStateKey(threadId?: string): string {
    return threadId ?? this.getCurrentThread() ?? DEFAULT_THREAD_ID;
  }

  markBrowserCloseReason(reason: 'agent' | 'user' | 'process_restart' | 'error', threadId?: string): void {
    this.pendingCloseReasons.set(this.browserStateKey(threadId), reason);
  }

  private markActiveUrlChangeSource(source: 'agent' | 'user', url: string, threadId?: string): void {
    this.activeUrlChangeSources.set(this.browserStateKey(threadId), { url, source });
  }

  private getCloseReason(threadId?: string): 'agent' | 'user' | 'process_restart' | 'error' | undefined {
    return (
      this.pendingCloseReasons.get(this.browserStateKey(threadId)) ?? this.pendingCloseReasons.get(DEFAULT_THREAD_ID)
    );
  }

  private getActiveUrlChangeSource(activeUrl?: string, threadId?: string): 'agent' | 'user' | undefined {
    const entry = this.activeUrlChangeSources.get(this.browserStateKey(threadId));
    return entry && entry.url === activeUrl ? entry.source : undefined;
  }

  private rememberClosedBrowserState(manager: BrowserManager, reason: 'agent' | 'user', threadId?: string): void {
    const state = this.getBrowserStateForManager(manager, threadId);
    if (!state || state.tabs.length === 0) return;

    const closedState: BrowserState = { ...state, closeReason: this.getCloseReason(threadId) ?? reason };
    if (threadId) {
      this.threadManager.updateBrowserState(threadId, closedState);
    } else {
      this.lastBrowserState = closedState;
    }
  }

  /**
   * Get the page for the current thread.
   * Uses thread scope if enabled, otherwise returns the shared page.
   * @param explicitThreadId - Optional thread ID to use instead of getCurrentThread()
   *                           Use this to avoid race conditions in concurrent tool calls.
   */
  private async getPage(explicitThreadId?: string): Promise<Page> {
    const scope = this.getScope();
    const threadId = explicitThreadId ?? this.getCurrentThread();
    // For thread scope, always use threadManager.getPageForThread
    if (scope === 'thread') {
      const manager = await this.threadManager.getManagerForThread(threadId);
      await this.addPendingCookies(threadId);
      return manager.getPage();
    }
    if (!this.sharedManager) throw new Error('Browser not launched');
    await this.addPendingCookies(threadId);
    return this.sharedManager.getPage();
  }

  /**
   * Get the active page for a thread (implements abstract method from base class).
   * Returns null if no page is available, unlike getPage which throws.
   */
  protected async getActivePage(threadId?: string): Promise<Page | null> {
    try {
      return await this.getPage(threadId);
    } catch {
      return null;
    }
  }

  /**
   * Set up close event listener for a thread's browser manager.
   * This handles the case where a thread's browser is closed externally.
   */
  /**
   * Whether per-thread browsers are reached over CDP (a remote/container
   * browser we do not own). When true, their PID is never captured — signalling
   * it locally is meaningless and dangerous (issue #23588).
   *
   * Base AgentBrowser only connects over CDP when a `cdpUrl` is configured
   * (thread scope with `cdpUrl` is normally rejected by config validation, so
   * this is defense in depth). Subclasses that always drive a remote browser
   * per thread (e.g. Firecrawl) override this to return `true`.
   */
  protected isRemoteThreadBrowser(): boolean {
    return Boolean((this.config as BrowserConfig).cdpUrl);
  }

  private setupCloseListenerForThread(manager: BrowserManager, threadId: string, connectedOverCdp = false): void {
    try {
      // Capture the Chrome process PID via CDP while the browser is alive.
      // The base class uses this to kill orphaned child processes on disconnect.
      // Guard: only store if this manager is still the active one for the thread,
      // otherwise a stale lookup could overwrite a newer PID.
      //
      // Never capture the PID for a browser reached over `cdpUrl` (issue #23588):
      // its PID lives in another namespace and must not be signalled locally.
      let pidLookup: Promise<void> | undefined;
      if (!connectedOverCdp) {
        pidLookup = getBrowserPid(manager)
          .then(pid => {
            if (pid && this.threadManager?.getExistingManagerForThread(threadId) === manager) {
              this.threadBrowserPids.set(threadId, pid);
            }
          })
          .finally(() => {
            if (pidLookup) this.pidLookups.delete(pidLookup);
          });
        this.pidLookups.add(pidLookup);
      }

      let disconnectHandled = false;
      const handleDisconnect = () => {
        if (disconnectHandled) return;
        disconnectHandled = true;
        this.rememberClosedBrowserState(manager, 'user', threadId);
        // Wait for PID lookup to complete before cleanup, so killProcessGroup
        // has the actual PID instead of undefined.
        void Promise.resolve(pidLookup)
          .catch(() => undefined)
          .then(() => this.handleThreadBrowserDisconnected(threadId));
      };

      // Listen for context close (fires when browser window is closed)
      const context = manager.getContext();
      if (context) {
        context.on('close', handleDisconnect);
      }

      // Listen for last page closing (primary detection method)
      const pages = manager.getPages();
      for (const page of pages) {
        page.on('close', () => {
          const remainingPages = manager.getPages();
          if (remainingPages.length === 0) {
            handleDisconnect();
          }
        });
      }
    } catch {
      // Ignore errors setting up close listener
    }
  }

  /**
   * Create an error response from an exception.
   * Extends base class to add agent-browser specific error handling.
   */
  protected override createErrorFromException(error: unknown, context: string): BrowserToolError {
    const msg = error instanceof Error ? error.message : String(error);

    // Check for stale refs (agent-browser specific)
    if (msg.includes('stale') || msg.includes('Stale')) {
      return this.createError(
        'stale_ref',
        'Element ref is no longer valid.',
        'Get a fresh snapshot and use updated refs.',
      );
    }

    // Check for element not found (agent-browser specific)
    if (msg.includes('not found') || msg.includes('No element')) {
      return this.createError(
        'element_not_found',
        'Element not found.',
        'Check the ref is correct or get a fresh snapshot.',
      );
    }

    // Delegate to base class for common errors
    return super.createErrorFromException(error, context);
  }

  private async requireLocator(ref: string, threadId?: string): Promise<Locator | null> {
    const manager = await this.getManagerForThread(threadId);
    // Use the built-in getLocatorFromRef method which properly converts refs to locators
    return manager.getLocatorFromRef(ref);
  }

  private async getScrollInfo(threadId?: string): Promise<{
    scrollY: number;
    scrollHeight: number;
    viewportHeight: number;
    atTop: boolean;
    atBottom: boolean;
    percentDown: number;
  }> {
    const page = await this.getPage(threadId);
    const info = (await page.evaluate(`({
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement.scrollHeight,
      viewportHeight: window.innerHeight
    })`)) as { scrollY: number; scrollHeight: number; viewportHeight: number } | undefined;

    // Handle cases where evaluate returns undefined (e.g., in tests)
    if (!info || typeof info.scrollHeight !== 'number') {
      return {
        scrollY: 0,
        scrollHeight: 0,
        viewportHeight: 0,
        atTop: true,
        atBottom: true,
        percentDown: 0,
      };
    }

    const maxScroll = info.scrollHeight - info.viewportHeight;
    return {
      ...info,
      atTop: info.scrollY < 50,
      atBottom: info.scrollY >= maxScroll - 50,
      percentDown: maxScroll > 0 ? Math.round((info.scrollY / maxScroll) * 100) : 0,
    };
  }

  // ---------------------------------------------------------------------------
  // URL Access
  // ---------------------------------------------------------------------------

  /**
   * Get the current page URL without launching the browser.
   * @param threadId - Optional thread ID for thread-isolated browsers
   * @returns The current URL string, or null if browser is not running
   */
  override async getCurrentUrl(threadId?: string): Promise<string | null> {
    if (!this.isBrowserRunning()) {
      return null;
    }
    try {
      const effectiveThreadId = threadId ?? this.getCurrentThread();
      const scope = this.threadManager.getScope();

      // For 'thread' scope, check if we have an existing session first
      // Don't create a new session just to get the URL
      if (scope === 'thread' && effectiveThreadId) {
        const manager = this.threadManager.getExistingManagerForThread(effectiveThreadId);
        if (!manager) {
          return null; // No session yet, don't create one
        }
        const url = manager.getPage().url();
        // Save browser state for potential restore on relaunch (before external close)
        if (url && url !== 'about:blank') {
          const state = this.getBrowserStateForManager(manager);
          if (state) {
            this.threadManager.updateBrowserState(effectiveThreadId, state);
          }
        }
        return url;
      }

      // For 'shared' scope, use the shared manager
      const manager = await this.getManagerForThread(threadId);
      const url = manager.getPage().url();
      // Save browser state for potential restore on relaunch (before external close)
      if (url && url !== 'about:blank') {
        const state = this.getBrowserStateForManager(manager);
        if (state) {
          this.lastBrowserState = state;
        }
      }
      return url;
    } catch {
      return null;
    }
  }

  /**
   * Navigate to a URL (simple form). Used internally for restoring state on relaunch.
   */
  override async navigateTo(url: string): Promise<void> {
    if (!this.isBrowserRunning()) {
      return;
    }
    try {
      const page = await this.getPage();
      await page.goto(url, {
        timeout: this.navigationTimeout,
        waitUntil: 'domcontentloaded',
      });
    } catch {
      // Silently ignore navigation errors during restore
    }
  }

  /**
   * Get the current browser state (all tabs and active tab index).
   */
  override async getBrowserState(threadId?: string): Promise<BrowserState | null> {
    if (!this.isBrowserRunning(threadId)) {
      return null;
    }
    // Reading state must never open a browser: in 'thread' scope a thread
    // without one has no state, and opening one would launch (or, for remote
    // providers, provision) a browser only to read its empty tabs.
    if (this.threadManager.getScope() === 'thread') {
      return this.getBrowserStateForThread(threadId);
    }
    try {
      const manager = await this.getManagerForThread(threadId);
      return this.getBrowserStateForManager(manager, threadId);
    } catch {
      return null;
    }
  }

  /**
   * Get browser state for a thread (implements abstract method from base class).
   * Sync version that uses existing manager lookup without creating sessions.
   */
  protected getBrowserStateForThread(threadId?: string): BrowserState | null {
    const effectiveThreadId = threadId ?? this.getCurrentThread() ?? DEFAULT_THREAD_ID;
    const manager = this.threadManager.getExistingManagerForThread(effectiveThreadId);
    if (!manager) return null;
    return this.getBrowserStateForManager(manager, effectiveThreadId);
  }

  /**
   * Get browser state from a specific manager instance.
   */
  private getBrowserStateForManager(manager: BrowserManager, threadId?: string): BrowserState | null {
    try {
      const stateKey = this.browserStateKey(threadId);
      const pages = manager.getPages();
      const activeIndex = manager.getActiveIndex();

      const tabs: BrowserTabState[] = pages.map(page => ({
        url: page.url(),
      }));
      const activeUrl = tabs[activeIndex]?.url;
      const previousState = this.threadManager.getSavedBrowserState(stateKey) ?? this.lastBrowserState;
      const previousUrl = previousState?.tabs[previousState.activeTabIndex]?.url;
      const activeUrlChangeSource =
        this.getActiveUrlChangeSource(activeUrl, stateKey) ??
        (previousUrl && activeUrl !== previousUrl ? 'user' : undefined);

      const state: BrowserState = {
        tabs,
        activeTabIndex: activeIndex,
        ...(this.getCloseReason(stateKey) ? { closeReason: this.getCloseReason(stateKey) } : {}),
        ...(activeUrlChangeSource ? { activeUrlChangeSource } : {}),
      };
      this.threadManager.updateBrowserState(stateKey, state);
      this.lastBrowserState = state;
      return state;
    } catch {
      return null;
    }
  }

  /**
   * Get all open tabs with their URLs and titles.
   */
  override async getTabState(threadId?: string): Promise<BrowserTabState[]> {
    const state = await this.getBrowserState(threadId);
    return state?.tabs ?? [];
  }

  /**
   * Get the active tab index.
   */
  override async getActiveTabIndex(threadId?: string): Promise<number> {
    if (!this.isBrowserRunning()) {
      return 0;
    }
    try {
      const manager = await this.getManagerForThread(threadId);
      return manager.getActiveIndex();
    } catch {
      return 0;
    }
  }

  /**
   * Export the current browser session's storage state (cookies, localStorage) to a JSON file.
   * This can later be loaded via the `storageState` config option to restore the session.
   *
   * @param path - File path to save the storage state JSON
   * @param threadId - Optional thread ID (defaults to current thread)
   */
  async exportStorageState(path: string, threadId?: string): Promise<void> {
    const effectiveThreadId = threadId ?? this.getCurrentThread();
    const manager = this.threadManager.getExistingManagerForThread(effectiveThreadId);
    if (!manager) {
      throw new Error('No browser is running. Launch a browser first before exporting storage state.');
    }
    const context = manager.getContext();
    if (!context) {
      throw new Error('Browser context not available');
    }
    await context.storageState({ path });
  }

  // ---------------------------------------------------------------------------
  // Action snapshots and batching
  // ---------------------------------------------------------------------------

  /**
   * Add a fresh interactive snapshot to a successful action's result, so the agent
   * can pick its next ref without calling browser_snapshot. Returns the result
   * unchanged when `snapshotAfterAction` is off, the action failed, or the snapshot
   * could not be taken.
   */
  async withSnapshot<T extends ActionResult>(result: T, threadId?: string): Promise<T | (T & ActionSnapshotFields)> {
    if (!this.snapshotAfterAction || !result.success) {
      return result;
    }
    const fields = await this.captureActionSnapshot(threadId);
    return fields ? { ...result, ...fields } : result;
  }

  /**
   * Run several actions in order in one call. Stops at the first failed step, and
   * before any remaining step that uses a ref once a step has changed the page URL
   * (those refs no longer apply). Returns one snapshot of the page at the end.
   */
  async batch(input: BatchInput, threadId?: string): Promise<BatchResult> {
    const total = input.steps.length;
    const steps: BatchStepResult[] = [];
    let stopped: BatchResult['stopped'];

    for (let index = 0; index < total; index++) {
      const step = input.steps[index]!;
      const urlBefore = await this.pageUrl(threadId);
      const result = await this.runBatchStep(step, threadId);

      if (!result.success) {
        steps.push({ index, action: step.action, success: false, error: result.message });
        stopped = { reason: 'error', atStep: index, message: result.message, recoveryHint: result.recoveryHint };
        break;
      }
      steps.push({ index, action: step.action, success: true });

      const remainingWithRefs = input.steps.slice(index + 1).filter(s => s.ref !== undefined).length;
      if (remainingWithRefs > 0) {
        const urlAfter = await this.pageUrl(threadId);
        if (step.action === 'goto' || stripHash(urlAfter) !== stripHash(urlBefore)) {
          stopped = {
            reason: 'navigated',
            atStep: index,
            message: `Step ${index + 1} (${step.action}) moved to a new page, so the refs in the remaining steps no longer apply. Steps ${index + 2}-${total} were not run.`,
            recoveryHint: 'Use refs from the snapshot below to continue.',
          };
          break;
        }
      }
    }

    const completed = steps.filter(s => s.success).length;
    const fields = await this.captureActionSnapshot(threadId);
    const hint = stopped
      ? `Stopped after ${completed} of ${total} steps. ${stopped.recoveryHint ?? 'Take a snapshot to see the current state.'}`
      : fields
        ? 'All steps ran. The snapshot shows the page now; use its refs for the next step.'
        : 'All steps ran. Take a snapshot to see the current state.';

    return {
      ...(fields ?? {}),
      success: completed === total,
      completed,
      total,
      steps,
      ...(stopped ? { stopped } : {}),
      hint,
    };
  }

  /** Validate one batch step against its own tool's schema and run it. */
  private async runBatchStep(step: BatchStep, threadId?: string): Promise<ActionResult> {
    const { action, ...fields } = step;
    const schema = BATCH_STEP_SCHEMAS[action];
    const parsed = schema.safeParse(fields);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(i => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message));
      return this.createError(
        'browser_error',
        `Invalid ${action} step: ${issues.join('; ')}`,
        'Fix the step inputs and run the remaining steps again.',
      );
    }

    switch (action) {
      case 'click':
        return this.click(parsed.data as ClickInput, threadId);
      case 'type':
        return this.type(parsed.data as TypeInput, threadId);
      case 'press':
        return this.press(parsed.data as PressInput, threadId);
      case 'select':
        return this.select(parsed.data as SelectInput, threadId);
      case 'hover':
        return this.hover(parsed.data as HoverInput, threadId);
      case 'scroll':
        return this.scroll(parsed.data as ScrollInput, threadId);
      case 'wait':
        return this.wait(parsed.data as WaitInput, threadId);
      case 'goto':
        return this.goto(parsed.data as GotoInput, threadId);
    }
  }

  /** Take the interactive snapshot that action results carry. */
  private async captureActionSnapshot(threadId?: string): Promise<ActionSnapshotFields | undefined> {
    try {
      const page = await this.getPage(threadId);
      // Let a navigation the action started reach DOMContentLoaded; returns at once if already there.
      await page.waitForLoadState('domcontentloaded', { timeout: SNAPSHOT_SETTLE_MS }).catch(() => {});
    } catch {
      return undefined;
    }

    const snap = await this.snapshot({ interactiveOnly: true }, threadId);
    if (!snap.success) {
      return undefined;
    }
    return {
      snapshot: snap.snapshot,
      url: snap.url,
      title: snap.title,
      elementCount: snap.elementCount,
      scroll: snap.scroll,
      hint:
        snap.elementCount === 0
          ? 'Snapshot shows the page after this action. It has no interactive elements; try scrolling or browser_snapshot with interactiveOnly:false.'
          : 'Snapshot shows the page after this action. Use its refs for the next step; no need to call browser_snapshot.',
    };
  }

  private async pageUrl(threadId?: string): Promise<string> {
    try {
      return (await this.getPage(threadId)).url();
    } catch {
      return '';
    }
  }

  // ---------------------------------------------------------------------------
  // 1. browser_goto - Navigate to URL
  // ---------------------------------------------------------------------------

  async goto(
    input: GotoInput,
    threadId?: string,
  ): Promise<{ success: true; url: string; title: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);

      await page.goto(input.url, {
        timeout: input.timeout ?? this.navigationTimeout,
        waitUntil: input.waitUntil ?? 'domcontentloaded',
      });
      const url = page.url();
      this.markActiveUrlChangeSource('agent', url, threadId);

      return {
        success: true,
        url,
        title: await page.title(),
        hint: 'Take a snapshot to see interactive elements and get refs.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Goto');
    }
  }

  // ---------------------------------------------------------------------------
  // 2. browser_snapshot - Capture accessibility tree
  // ---------------------------------------------------------------------------

  async snapshot(
    input: SnapshotInput,
    threadId?: string,
  ): Promise<
    | {
        success: true;
        snapshot: string;
        url: string;
        title: string;
        elementCount: number;
        scroll: string;
        hint?: string;
      }
    | BrowserToolError
  > {
    try {
      const manager = await this.getManagerForThread(threadId);
      const page = await this.getPage(threadId);
      const rawSnapshot = await manager.getSnapshot({
        interactive: input.interactiveOnly ?? true,
        compact: true,
      });

      // Transform tree refs from [ref=e1] format to @e1 format for consistency
      const snapshot = (rawSnapshot.tree ?? '').replace(/\[ref=(\w+)\]/g, '@$1');

      // Get scroll position info
      const scrollInfo = await this.getScrollInfo(threadId);
      let scrollText: string;
      if (scrollInfo.atTop && !scrollInfo.atBottom) {
        scrollText = 'TOP - more content below';
      } else if (scrollInfo.atBottom) {
        scrollText = 'BOTTOM of page';
      } else {
        scrollText = `${scrollInfo.percentDown}% down`;
      }

      // Count refs
      // Includes refs inside iframes (e.g. @f1e2)
      const refs = snapshot.match(/@(?:f\d+)?e\d+/g) || [];
      const elementCount = new Set(refs).size;

      return {
        success: true,
        snapshot,
        url: page.url(),
        title: await page.title(),
        elementCount,
        scroll: scrollText,
        hint:
          elementCount === 0
            ? 'No interactive elements found. Try scrolling or setting interactiveOnly:false.'
            : undefined,
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Snapshot');
    }
  }

  // ---------------------------------------------------------------------------
  // browser_screenshot - Capture a screenshot of the current page
  // ---------------------------------------------------------------------------

  async screenshot(
    input: ScreenshotInput,
    threadId?: string,
  ): Promise<{ base64: string; url: string; title: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      const buffer = await page.screenshot({
        fullPage: input.fullPage ?? false,
        type: 'png',
      });
      const base64 = Buffer.from(buffer).toString('base64');

      return {
        base64,
        url: page.url(),
        title: await page.title(),
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Screenshot');
    }
  }

  /**
   * Start a `waitForNavigation` wait (when `waitUntil` is set) and immediately
   * attach a noop catch handler so a navigation timeout/rejection can't become
   * an unhandled rejection (crashing the process) while the caller's action is
   * still pending. Callers should still `await` the returned promise to observe
   * the original error.
   */
  private startNavigationWait(
    page: Page,
    waitUntil: 'load' | 'domcontentloaded' | 'networkidle' | undefined,
    timeout: number,
  ): ReturnType<Page['waitForNavigation']> | undefined {
    const navigation = waitUntil ? page.waitForNavigation({ waitUntil, timeout }) : undefined;
    navigation?.catch(() => {});
    return navigation;
  }

  // ---------------------------------------------------------------------------
  // 3. browser_click - Click on element
  // ---------------------------------------------------------------------------

  async click(
    input: ClickInput,
    threadId?: string,
  ): Promise<{ success: true; url: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      const locator = await this.requireLocator(input.ref, threadId);

      if (!locator) {
        return this.createError(
          'stale_ref',
          `Ref ${input.ref} not found. The page has changed.`,
          'Take a new snapshot to see the current page state and get fresh refs.',
        );
      }

      const timeout = input.timeout ?? this.defaultTimeout;

      const navigation = this.startNavigationWait(page, input.waitUntil, input.timeout ?? this.navigationTimeout);

      await locator.click({
        button: input.button ?? 'left',
        clickCount: input.clickCount ?? 1,
        modifiers: input.modifiers,
        timeout,
      });

      await navigation;

      return {
        success: true,
        url: page.url(),
        hint: 'Take a new snapshot to see updated page state and get fresh refs.',
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);

      if (errorMsg.includes('intercepts pointer events')) {
        return this.createError(
          'element_blocked',
          `Element ${input.ref} is blocked by another element.`,
          'Take a new snapshot to see what is blocking. Dismiss any modals or scroll the element into view.',
        );
      }

      return this.createErrorFromException(error, 'Click');
    }
  }

  // ---------------------------------------------------------------------------
  // 4. browser_type - Type text into element
  // ---------------------------------------------------------------------------

  async type(
    input: TypeInput,
    threadId?: string,
  ): Promise<{ success: true; value: string; url: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      const locator = await this.requireLocator(input.ref, threadId);

      if (!locator) {
        return this.createError(
          'stale_ref',
          `Ref ${input.ref} not found. The page has changed.`,
          'Take a new snapshot to see the current page state and get fresh refs.',
        );
      }

      if (input.clear) {
        await locator.fill('', { timeout: this.defaultTimeout });
      }

      if (input.delay) {
        await locator.focus();
        for (const char of input.text) {
          await page.keyboard.press(char);
          await new Promise(r => setTimeout(r, input.delay));
        }
      } else {
        await locator.fill(input.text, { timeout: this.defaultTimeout });
      }

      // Get the actual value in the field
      const value = await locator.inputValue({ timeout: 1000 }).catch(() => input.text);

      return {
        success: true,
        value,
        url: page.url(),
        hint: 'Take a new snapshot if you need to interact with more elements.',
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);

      if (
        errorMsg.includes('is not an <input>') ||
        errorMsg.includes('not an input') ||
        errorMsg.includes('Cannot type') ||
        errorMsg.includes('not focusable')
      ) {
        return this.createError(
          'not_focusable',
          `Element ${input.ref} is not a text input field.`,
          'Take a new snapshot and look for elements with role "textbox" or "searchbox".',
        );
      }

      return this.createErrorFromException(error, 'Type');
    }
  }

  // ---------------------------------------------------------------------------
  // 5. browser_press - Press keyboard key(s)
  // ---------------------------------------------------------------------------

  async press(
    input: PressInput,
    threadId?: string,
  ): Promise<{ success: true; url: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      const navigation = this.startNavigationWait(page, input.waitUntil, input.timeout ?? this.navigationTimeout);

      await page.keyboard.press(input.key);

      await navigation;

      return {
        success: true,
        url: page.url(),
        hint: 'Take a new snapshot if the page may have changed.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Press');
    }
  }

  // ---------------------------------------------------------------------------
  // 6. browser_select - Select dropdown option
  // ---------------------------------------------------------------------------

  async select(
    input: SelectInput,
    threadId?: string,
  ): Promise<{ success: true; selected: string[]; url: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      const locator = await this.requireLocator(input.ref, threadId);

      if (!locator) {
        return this.createError(
          'stale_ref',
          `Ref ${input.ref} not found. The page has changed.`,
          'Take a new snapshot to get fresh refs.',
        );
      }

      const selectValue: { value?: string; label?: string; index?: number } = {};
      if (input.value) selectValue.value = input.value;
      if (input.label) selectValue.label = input.label;
      if (input.index !== undefined) selectValue.index = input.index;

      const timeout = input.timeout ?? this.defaultTimeout;
      const navigation = this.startNavigationWait(page, input.waitUntil, input.timeout ?? this.navigationTimeout);

      const selected = await locator.selectOption(selectValue, { timeout });

      await navigation;

      return {
        success: true,
        selected,
        url: page.url(),
        hint: 'Selection complete. Take a snapshot if you need to continue.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Select');
    }
  }

  // ---------------------------------------------------------------------------
  // 7. browser_scroll - Scroll page or element
  // ---------------------------------------------------------------------------

  async scroll(
    input: ScrollInput,
    threadId?: string,
  ): Promise<{ success: true; position: { x: number; y: number }; scroll: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);

      if (input.ref) {
        const locator = await this.requireLocator(input.ref, threadId);
        if (locator) {
          await locator.scrollIntoViewIfNeeded({ timeout: this.defaultTimeout });
        }
      } else {
        const direction = input.direction;
        const amount = input.amount ?? 300;

        let deltaX = 0;
        let deltaY = 0;

        switch (direction) {
          case 'up':
            deltaY = -amount;
            break;
          case 'down':
            deltaY = amount;
            break;
          case 'left':
            deltaX = -amount;
            break;
          case 'right':
            deltaX = amount;
            break;
        }

        await page.evaluate(
          ({ x, y }: { x: number; y: number }) => {
            (globalThis as any).scrollBy(x, y);
          },
          { x: deltaX, y: deltaY },
        );
      }

      // Get new scroll position
      const scrollInfo = await this.getScrollInfo(threadId);
      let scrollText: string;
      if (scrollInfo.atTop && !scrollInfo.atBottom) {
        scrollText = 'TOP - more content below';
      } else if (scrollInfo.atBottom) {
        scrollText = 'BOTTOM of page';
      } else {
        scrollText = `${scrollInfo.percentDown}% down`;
      }

      return {
        success: true,
        position: { x: 0, y: scrollInfo.scrollY },
        scroll: scrollText,
        hint: 'Take a new snapshot to see elements in the new viewport.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Scroll');
    }
  }

  // ---------------------------------------------------------------------------
  // 8. browser_hover - Hover over element
  // ---------------------------------------------------------------------------

  async hover(
    input: HoverInput,
    threadId?: string,
  ): Promise<{ success: true; url: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      const locator = await this.requireLocator(input.ref, threadId);

      if (!locator) {
        return this.createError(
          'stale_ref',
          `Ref ${input.ref} not found. The page has changed.`,
          'Take a new snapshot to get fresh refs.',
        );
      }

      await locator.hover({ timeout: this.defaultTimeout });

      return {
        success: true,
        url: page.url(),
        hint: 'Take a new snapshot to see any hover-triggered elements (dropdowns, tooltips).',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Hover');
    }
  }

  // ---------------------------------------------------------------------------
  // 10. browser_back - Navigate back
  // ---------------------------------------------------------------------------

  async back(
    threadId?: string,
  ): Promise<{ success: true; url: string; title: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      await page.goBack({ timeout: this.navigationTimeout });
      const url = page.url();
      this.markActiveUrlChangeSource('agent', url, threadId);

      return {
        success: true,
        url,
        title: await page.title(),
        hint: 'Take a new snapshot to see the previous page.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Back');
    }
  }

  // ---------------------------------------------------------------------------
  // 11. browser_dialog - Click element that triggers dialog and handle it
  // ---------------------------------------------------------------------------

  async dialog(
    input: DialogInput,
    threadId?: string,
  ): Promise<
    | { success: true; action: 'accept' | 'dismiss'; dialogType: string; message: string; hint: string }
    | BrowserToolError
  > {
    try {
      const page = await this.getPage(threadId);
      const locator = await this.requireLocator(input.triggerRef, threadId);

      if (!locator) {
        return this.createError(
          'stale_ref',
          `Trigger ref ${input.triggerRef} not found.`,
          'Take a new snapshot to get fresh refs.',
        );
      }

      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          page.off('dialog', dialogHandler);
          reject(
            new Error(`No dialog appeared after clicking ${input.triggerRef}. The element may not trigger a dialog.`),
          );
        }, this.defaultTimeout);

        const dialogHandler = async (dialog: any) => {
          clearTimeout(timeout);
          try {
            const dialogType = dialog.type();
            const message = dialog.message();

            if (input.action === 'accept') {
              await dialog.accept(input.text);
            } else {
              await dialog.dismiss();
            }
            resolve({
              success: true,
              action: input.action,
              dialogType,
              message,
              hint: 'Dialog handled. Take a snapshot to continue.',
            });
          } catch (e) {
            reject(e);
          }
        };

        // Set up listener first, then click
        page.once('dialog', dialogHandler);

        // Click the trigger element (don't await - dialog blocks execution)
        locator.click({ timeout: this.defaultTimeout }).catch((e: Error) => {
          clearTimeout(timeout);
          page.off('dialog', dialogHandler);
          reject(e);
        });
      });
    } catch (error) {
      return this.createErrorFromException(error, 'Dialog');
    }
  }

  // ---------------------------------------------------------------------------
  // 13. browser_wait - Wait for element or condition
  // ---------------------------------------------------------------------------

  async wait(input: WaitInput, threadId?: string): Promise<{ success: true; hint: string } | BrowserToolError> {
    try {
      const timeout = input.timeout ?? this.defaultTimeout;

      if (input.ref) {
        const locator = await this.requireLocator(input.ref, threadId);
        if (!locator) {
          return this.createError('stale_ref', `Ref ${input.ref} not found.`, 'Take a new snapshot to get fresh refs.');
        }

        const state = input.state ?? 'visible';
        await locator.waitFor({ state, timeout });

        return {
          success: true,
          hint: `Element is now ${state}. Take a snapshot to continue.`,
        };
      }
      const page = await this.getPage(threadId);

      // An explicit timeout without a ref is a plain pause, capped so one call can't stall the agent.
      if (input.timeout !== undefined) {
        const pauseMs = Math.min(input.timeout, MAX_WAIT_PAUSE_MS);
        await page.waitForTimeout(pauseMs);
        return {
          success: true,
          hint:
            pauseMs < input.timeout
              ? `Wait complete (capped at ${MAX_WAIT_PAUSE_MS}ms). Take a snapshot to see current state.`
              : 'Wait complete. Take a snapshot to see current state.',
        };
      }

      // No ref and no timeout: wait for the page to finish loading instead of sleeping.
      const loaded = await page
        .waitForLoadState('load', { timeout: DEFAULT_LOAD_WAIT_MS })
        .then(() => true)
        .catch(() => false);
      return {
        success: true,
        hint: loaded
          ? 'Wait complete: the page has loaded. Take a snapshot to see current state.'
          : `Wait complete: the page was still loading after ${DEFAULT_LOAD_WAIT_MS}ms. Take a snapshot to see current state.`,
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Wait');
    }
  }

  // ---------------------------------------------------------------------------
  // 14. browser_tabs - Manage browser tabs
  // ---------------------------------------------------------------------------

  async tabs(
    input: TabsInput,
    threadId?: string,
  ): Promise<
    | {
        success: true;
        tabs?: unknown[];
        index?: number;
        url?: string;
        title?: string;
        remaining?: number;
        hint: string;
      }
    | BrowserToolError
  > {
    try {
      const browser = await this.getManagerForThread(threadId);
      if (!browser) {
        return this.createError(
          'browser_closed',
          'Browser not launched',
          'Call a navigation tool first to launch the browser.',
        );
      }

      switch (input.action) {
        case 'list': {
          if (!browser.listTabs) {
            return this.createError(
              'browser_error',
              'Tab management not supported',
              'This browser provider does not support tab management.',
            );
          }
          const tabsList = await browser.listTabs();
          return {
            success: true,
            tabs: tabsList,
            hint: 'Use browser_tabs with action:"switch" and index to change tabs.',
          };
        }

        case 'new': {
          if (!browser.newTab) {
            return this.createError(
              'browser_error',
              'Tab management not supported',
              'This browser provider does not support tab management.',
            );
          }
          const result = await browser.newTab();
          // If URL provided, navigate to it after creating the tab
          if (input.url) {
            const page = await this.getPage(threadId);
            await page.goto(input.url);
            this.markActiveUrlChangeSource('agent', page.url(), threadId);
          }
          // Save state after new tab
          this.updateSessionBrowserState(threadId);
          return {
            success: true,
            ...result,
            hint: 'New tab opened. Take a snapshot to see its content.',
          };
        }

        case 'switch': {
          if (!browser.switchTo) {
            return this.createError(
              'browser_error',
              'Tab management not supported',
              'This browser provider does not support tab management.',
            );
          }
          await browser.switchTo(input.index!);
          // Reconnect screencast to show the new active tab
          await this.reconnectScreencastForThread(threadId, 'tab switch');
          const page = browser.getPage();
          const pageUrl = page.url();
          this.markActiveUrlChangeSource('agent', pageUrl, threadId);
          // Emit URL directly after switch using the same threadId
          const streamKey = this.getStreamKey(threadId);
          const stream = this.activeScreencastStreams.get(streamKey);
          if (pageUrl && stream?.isActive()) {
            stream.emitUrl(pageUrl);
          }
          // Save state after switch (captures activeIndex change)
          this.updateSessionBrowserState(threadId);
          return {
            success: true,
            index: input.index,
            url: pageUrl,
            title: await page.title(),
            hint: 'Tab switched. Take a snapshot to see its content.',
          };
        }

        case 'close': {
          if (!browser.closeTab) {
            return this.createError(
              'browser_error',
              'Tab management not supported',
              'This browser provider does not support tab management.',
            );
          }
          await browser.closeTab(input.index);
          // Reconnect screencast - it may now be pointing to a different tab
          await this.reconnectScreencastForThread(threadId, 'tab close');
          // Save state AFTER close (remaining tabs)
          this.updateSessionBrowserState(threadId);
          const tabsList = (await browser.listTabs?.()) ?? [];
          return {
            success: true,
            remaining: tabsList.length,
            hint: tabsList.length > 0 ? 'Tab closed. Take a snapshot to see current tab.' : 'All tabs closed.',
          };
        }

        default:
          return this.createError(
            'browser_error',
            `Unknown tabs action: ${(input as any).action}`,
            'Use "list", "new", "switch", or "close".',
          );
      }
    } catch (error) {
      return this.createErrorFromException(error, 'Tabs');
    }
  }

  // ---------------------------------------------------------------------------
  // 15. browser_drag - Drag element to target
  // ---------------------------------------------------------------------------

  async drag(
    input: DragInput,
    threadId?: string,
  ): Promise<{ success: true; url: string; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);

      // Resolve source locator (prefer ref, fallback to selector)
      let sourceLocator: Awaited<ReturnType<typeof this.requireLocator>> | null = null;
      if (input.sourceRef) {
        sourceLocator = await this.requireLocator(input.sourceRef, threadId);
      } else if (input.sourceSelector) {
        sourceLocator = page.locator(input.sourceSelector);
      }

      if (!sourceLocator) {
        return this.createError(
          'stale_ref',
          input.sourceRef
            ? `Source ref ${input.sourceRef} not found.`
            : 'No source element specified. Provide sourceRef or sourceSelector.',
          input.sourceRef
            ? 'Take a new snapshot to get fresh refs, or use sourceSelector for elements not in the accessibility tree.'
            : undefined,
        );
      }

      // Resolve target locator (prefer ref, fallback to selector)
      let targetLocator: Awaited<ReturnType<typeof this.requireLocator>> | null = null;
      if (input.targetRef) {
        targetLocator = await this.requireLocator(input.targetRef, threadId);
      } else if (input.targetSelector) {
        targetLocator = page.locator(input.targetSelector);
      }

      if (!targetLocator) {
        return this.createError(
          'stale_ref',
          input.targetRef
            ? `Target ref ${input.targetRef} not found.`
            : 'No target element specified. Provide targetRef or targetSelector.',
          input.targetRef
            ? 'Take a new snapshot to get fresh refs, or use targetSelector for elements not in the accessibility tree.'
            : undefined,
        );
      }

      await sourceLocator.dragTo(targetLocator, { timeout: this.defaultTimeout });

      return {
        success: true,
        url: page.url(),
        hint: 'Drag complete. Take a snapshot to see the result.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Drag');
    }
  }

  // ---------------------------------------------------------------------------
  // 16. browser_evaluate - Execute JavaScript
  // ---------------------------------------------------------------------------

  async evaluate(
    input: EvaluateInput,
    threadId?: string,
  ): Promise<{ success: true; result: unknown; hint: string } | BrowserToolError> {
    try {
      const page = await this.getPage(threadId);
      const result = await page.evaluate(input.script);

      return {
        success: true,
        result,
        hint: 'JavaScript executed. Take a snapshot if the page may have changed.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Evaluate');
    }
  }

  // ---------------------------------------------------------------------------
  // 17. browser_close - Close browser
  // ---------------------------------------------------------------------------

  async closeBrowser(): Promise<{ success: true; hint: string } | BrowserToolError> {
    try {
      await this.close();
      return {
        success: true,
        hint: 'Browser closed. Call browser_goto to start a new session.',
      };
    } catch (error) {
      return this.createErrorFromException(error, 'Close');
    }
  }

  // ---------------------------------------------------------------------------
  // Screencast (for Studio live view)
  // ---------------------------------------------------------------------------

  async startScreencast(_options?: ScreencastOptions): Promise<ScreencastStream> {
    const requestedThreadId = _options?.threadId;
    // For 'thread' scope, use the requested threadId or fall back to current thread
    // For 'shared' scope, threadId is only used for stream keying
    const effectiveThreadId =
      this.getScope() === 'thread'
        ? (requestedThreadId ?? this.getCurrentThread() ?? DEFAULT_THREAD_ID)
        : requestedThreadId;

    // For 'thread' scope, each thread has its own BrowserManager
    // For 'shared' scope, we use the shared manager
    let browserManager: BrowserManager;
    if (this.getScope() === 'thread') {
      browserManager = await this.getManagerForThread(effectiveThreadId);
    } else {
      if (!this.sharedManager) throw new Error('Browser not launched');
      browserManager = this.sharedManager;
    }

    // Create CDP session provider adapter
    // The provider always gets a fresh CDP session for the current active page
    const provider: CdpSessionProvider = {
      getCdpSession: async () => {
        // Always get the current active page and create a fresh CDP session for it
        const currentPage = browserManager.getPage();
        if (!currentPage) {
          throw new Error('No active page available');
        }
        const cdpSession = await currentPage.context().newCDPSession(currentPage);
        return cdpSession as unknown as CdpSessionLike;
      },
      isBrowserRunning: () => browserManager.isLaunched(),
    };

    const stream = new ScreencastStreamImpl(provider, _options);

    // Store reference so tabs() can trigger reconnects - keyed by thread
    const streamKey = this.getStreamKey(effectiveThreadId);
    this.activeScreencastStreams.set(streamKey, stream);

    // Set up tab change listener to reconnect screencast when a new tab opens
    const context = browserManager.getContext();
    if (context) {
      const onNewPage = (_newPage: Page) => {
        // Small delay to let agent-browser update its activePageIndex
        setTimeout(() => {
          if (stream.isActive()) {
            stream.reconnect().catch(() => {});
          }
        }, 100);
      };

      context.on('page', onNewPage);

      // Track page close handlers so we can clean them up
      const pageCloseHandlers = new Map<Page, () => void>();

      // Track framenavigated handlers for URL updates
      const frameNavigatedHandlers = new Map<
        Page,
        (frame: { url: () => string; parentFrame: () => unknown }) => void
      >();

      // Add close listener and framenavigated listener to all existing pages
      const setupPageListeners = (page: Page) => {
        // Navigation listener for URL updates
        const onFrameNavigated = (frame: { url: () => string; parentFrame: () => unknown }) => {
          // Only emit URL for main frame navigations
          if (!frame.parentFrame()) {
            stream.emitUrl(frame.url());
            // Update session state on navigation
            this.updateSessionBrowserState(effectiveThreadId);
          }
        };
        page.on('framenavigated', onFrameNavigated);
        frameNavigatedHandlers.set(page, onFrameNavigated);

        // Close listener
        const onClose = () => {
          pageCloseHandlers.delete(page);
          // Clean up framenavigated handler
          const navHandler = frameNavigatedHandlers.get(page);
          if (navHandler) {
            page.off('framenavigated', navHandler);
            frameNavigatedHandlers.delete(page);
          }
          // Small delay to let agent-browser update its internal state
          setTimeout(() => {
            const remainingPages = browserManager.getPages();
            if (stream.isActive() && remainingPages.length > 0) {
              stream.reconnect().catch(() => {});
              // Emit the URL of the new active page
              const activePage = remainingPages[browserManager.getActiveIndex()] || remainingPages[0];
              if (activePage) {
                const url = activePage.url();
                if (url && url !== 'about:blank') {
                  stream.emitUrl(url);
                }
              }
              // Note: Don't save state here - races with browser shutdown.
              // State is saved via tool handlers instead.
            }
          }, 100);
        };
        page.once('close', onClose);
        pageCloseHandlers.set(page, onClose);
      };

      // Alias for backwards compatibility in the code below
      const setupPageCloseListener = setupPageListeners;

      // Set up listeners for existing pages
      for (const page of browserManager.getPages()) {
        setupPageCloseListener(page);
      }

      // Also set up listener for new pages
      const onNewPageWithCloseListener = (newPage: Page) => {
        setupPageCloseListener(newPage);
        // Emit the new page's current URL immediately (since framenavigated won't fire for the initial load)
        const url = newPage.url();
        if (url && url !== 'about:blank') {
          stream.emitUrl(url);
        }
        // Note: State is saved via tool handlers (new/switch/close), not events
        onNewPage(newPage);
      };

      context.off('page', onNewPage); // Remove the one we added above
      context.on('page', onNewPageWithCloseListener);

      // Clean up listeners when stream stops
      stream.once('stop', () => {
        context.off('page', onNewPageWithCloseListener);
        // Remove close handlers from all pages
        for (const [page, handler] of pageCloseHandlers) {
          page.off('close', handler);
        }
        pageCloseHandlers.clear();
        // Remove framenavigated handlers from all pages
        for (const [page, handler] of frameNavigatedHandlers) {
          page.off('framenavigated', handler);
        }
        frameNavigatedHandlers.clear();
        // Remove from streams map using captured key
        this.activeScreencastStreams.delete(streamKey);
      });
    }

    await stream.start();
    return stream as unknown as ScreencastStream;
  }

  // ---------------------------------------------------------------------------
  // Event Injection (for Studio live view interactivity)
  // ---------------------------------------------------------------------------

  override async injectMouseEvent(event: MouseEventParams, threadId?: string): Promise<void> {
    const effectiveThreadId = threadId ?? this.getCurrentThread();
    const manager = await this.getManagerForThread(effectiveThreadId);
    await manager.injectMouseEvent(event);
  }

  override async injectKeyboardEvent(event: KeyboardEventParams, threadId?: string): Promise<void> {
    // Get the appropriate manager based on scope
    // Use passed threadId (from input handler) or fall back to current thread
    const effectiveThreadId = threadId ?? this.getCurrentThread();
    const manager = await this.getManagerForThread(effectiveThreadId);

    // Use CDP directly to include windowsVirtualKeyCode
    // The agent-browser package's injectKeyboardEvent doesn't pass this field,
    // which breaks non-printable keys like Enter, Backspace, and arrows
    const cdp = await manager.getCDPSession();
    await cdp.send('Input.dispatchKeyEvent', {
      type: event.type,
      key: event.key,
      code: event.code,
      text: event.text,
      modifiers: event.modifiers ?? 0,
      windowsVirtualKeyCode: event.windowsVirtualKeyCode,
    });
  }
}

export default AgentBrowser;
