import type { BrowserConfig as BaseBrowserConfig, BrowserRecordingOptions } from '@mastra/core/browser';
import type { BrowserToolName } from './tools/constants';

/**
 * AgentBrowser-specific configuration extensions.
 */
export interface AgentBrowserConfigExtensions {
  /**
   * Extra Chromium launch arguments, passed through when AgentBrowser launches
   * a local Chromium (`shared` and `thread` scopes).
   *
   * Ignored when connecting to an existing browser over `cdpUrl`.
   * Treat these as trusted application configuration, not model or request input.
   *
   * @example
   * ```ts
   * new AgentBrowser({ args: ['--lang=en-US'] })
   * ```
   */
  args?: string[];
  /**
   * Headers passed to chromium.connectOverCDP when using `cdpUrl`.
   * Required for providers like Cloudflare Browser Rendering (Authorization bearer token).
   * Distinct from page `extraHTTPHeaders` / navigation headers.
   */
  cdpHeaders?: Record<string, string>;
  /**
   * Path to a Playwright storage state file (JSON) containing cookies and localStorage.
   * This is a lighter-weight alternative to `profile` — it only persists
   * authentication state, not the full browser profile.
   *
   * You can export storage state from a Playwright session and reuse it later.
   *
   * @example
   * ```ts
   * { storageState: './auth-state.json' }
   * ```
   */
  storageState?: string;

  /**
   * Alpha: opt into browser recording tools.
   *
   * Recording tools are disabled by default. Provide an output directory to add
   * `browser_record` and `browser_record_caption` to this browser's toolset.
   */
  recording?: BrowserRecordingOptions;

  /**
   * Tool names to exclude from the browser toolset.
   * Use this to disable specific tools, e.g. `['browser_screenshot']`
   * to skip the screenshot tool for models that don't support vision.
   *
   * @example
   * ```ts
   * new AgentBrowser({ excludeTools: ['browser_screenshot'] })
   * ```
   */
  excludeTools?: BrowserToolName[];

  /**
   * Return a fresh interactive snapshot in the result of tools that act on the page
   * (`browser_click`, `browser_type`, `browser_goto` and the rest), so the agent can
   * pick its next element ref without a separate `browser_snapshot` call.
   *
   * Set to `false` to keep the previous behavior, where actions return only a hint
   * to take a new snapshot.
   *
   * @default true
   */
  snapshotAfterAction?: boolean;

  /**
   * Timeout in milliseconds for page navigation: `browser_goto`, `browser_back`
   * and actions called with `waitUntil`. Element actions use `timeout`.
   *
   * @default the value of `timeout` if set, otherwise 30000
   */
  navigationTimeout?: number;
}

/**
 * Configuration options for AgentBrowser.
 * Extends the base BrowserConfig with agent-browser specific options.
 */
export type BrowserConfig = BaseBrowserConfig & AgentBrowserConfigExtensions;
