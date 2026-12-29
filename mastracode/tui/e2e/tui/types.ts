import type { Terminal } from '@earendil-works/pi-tui';

import type { createMastraCode, MastraCodeConfig } from '../../src/index.js';
import type { MastraTUIOptions } from '../../src/tui/index.js';

export type ScenarioName =
  | 'startup'
  | 'factory-client-mode'
  | 'abort-followup'
  | 'abort-escape-off'
  | 'abort-escape-durable'
  | 'abort-escape-evented'
  | 'abort-queued-followup'
  | 'startup-interrupted'
  | 'account-rotation'
  | 'account-routing-targeted'
  | 'branch-context-long-name'
  | 'branch-commands'
  | 'active-signal-followup'
  | 'agent-connections-cross-project'
  | 'agent-connections-expected-reply-watchdog'
  | 'agent-connections-tool-flow'
  | 'agent-connections-notification-signal'
  | 'agents-md-autoload'
  | 'autocomplete-wrapping-navigation'
  | 'slash-suggestions-prompt-row'
  | 'always-allow-revoke'
  | 'yolo-off-save-failure'
  | 'api-key-delete-env'
  | 'api-key-multi-provider-delete'
  | 'api-key-prompt'
  | 'api-key-reopen-stored'
  | 'approval-overlay-focus'
  | 'ask-user-advanced-prompts'
  | 'ask-user-typed-abort'
  | 'automated-chat'
  | 'prompt-suggestion'
  | 'automated-chat-unix-pubsub'
  | 'background-adoption-deferred'
  | 'background-adoption-awaited'
  | 'background-adoption-cancel'
  | 'background-adoption-failure'
  | 'background-placeholder-opt-in'
  | 'background-placeholder-opt-out'
  | 'background-subagents'
  | 'background-tools-settings'
  | 'browser-active-pending-status'
  | 'browser-model-picker'
  | 'browser-viewport'
  | 'browser-profile-provider-mismatch'
  | 'browser-settings-persistence'
  | 'browser-startup-restore'
  | 'browser-status-model'
  | 'browser-status-chat-model'
  | 'browser-tool-unavailable'
  | 'browserbase-startup-restore'
  | 'browser-toggle-attach'
  | 'browser-wizard-browserbase'
  | 'browser-wizard-export'
  | 'clipboard-image-paste'
  | 'code-mode-nested-calls'
  | 'code-mode-paused-calls'
  | 'connect-command'
  | 'commit-attribution-prompt'
  | 'codex-fast-model-picker'
  | 'model-picker-order'
  | 'custom-config-dir'
  | 'custom-pack-import-overwrite'
  | 'custom-pack-import-rename'
  | 'custom-pack-rename-active'
  | 'custom-provider-delete'
  | 'custom-provider-edit-share-import'
  | 'custom-provider-endpoint-checks'
  | 'custom-provider-management'
  | 'custom-provider-modal-validation'
  | 'custom-provider-model-selector'
  | 'cross-agent-settings'
  | 'custom-slash-command'
  | 'ctrlf-queued-custom-slash'
  | 'ctrlf-queued-image-followup'
  | 'debug-logging'
  | 'experimental-agent-durable'
  | 'experimental-agent-evented'
  | 'experimental-agent-settings'
  | 'experimental-code-mode-runtime'
  | 'experimental-code-mode-settings'
  | 'file-attachment-blocked-retry'
  | 'file-attachment-history-reload'
  | 'file-autocomplete'
  | 'first-run-onboarding'
  | 'github-signals-command'
  | 'schedules-command'
  | 'schedules-multiline-prompt'
  | 'github-signals-multi-subscribe'
  | 'github-signals-legacy-upgrade'
  | 'github-signals-tool-multi-subscribe'
  | 'github-signals-incremental'
  | 'github-signals-notification-reload'
  | 'github-signals-polling-inbox'
  | 'github-signals-unsubscribe-reload'
  | 'goal-api-error-stops-loop'
  | 'goal-duration-tool-approval'
  | 'goal-fresh-thread-persistence'
  | 'goal-judge-om-model-isolation'
  | 'goal-judge-single-render'
  | 'goal-judge-esc-loaded'
  | 'goal-judge-esc-unloaded'
  | 'goal-max-runs-ends-goal'
  | 'goal-resume-single-render'
  | 'goal-survives-new-thread'
  | 'controller-api-config'
  | 'headless-mcp-tool-availability'
  | 'initial-prompt'
  | 'initial-prompt-skill'
  | 'initial-prompt-resume'
  | 'tui-prompt-resume'
  | 'openai-strict-schema'
  | 'pack-flag-startup'
  | 'plan-approval-goal-handoff'
  | 'plan-approval-goal-replaces-active'
  | 'plan-approval-handoff'
  | 'plan-approval-request-changes'
  | 'permission-request-hook'
  | 'persistent-goal-commands'
  | 'persistent-goal-judge-decision'
  | 'persistent-goal-reload'
  | 'plugins-local-tool'
  | 'plugins-local-hot-reload'
  | 'plugins-local-reload-failure'
  | 'plugins-signal-provider-start-failure'
  | 'plugins-github-install-gh-cli-pnpm-10'
  | 'plugins-github-install-gh-cli-pnpm-11'
  | 'plugins-github-install-missing-corepack'
  | 'plugins-github-install-invalid-package-manager'
  | 'plugins-github-poll-update'
  | 'plugins-github-provider-swap'
  | 'plugins-blocked-config'
  | 'plugins-scaffold-install-tool'
  | 'plugins-assets-loading'
  | 'plugins-command-ui'
  | 'process-shortcuts'
  | 'provider-history-compat'
  | 'provider-history-rejection-retry'
  | 'provider-safety-rejection'
  | 'prompt-context-instructions'
  | 'prompt-queue-interleave'
  | 'profile-command'
  | 'prune-command'
  | 'prune-render-state'
  | 'visible-commands'
  | 'integration-commands'
  | 'knowledge-browser'
  | 'knowledge-settings'
  | 'lifecycle-hooks-configured'
  | 'lifecycle-hooks-events'
  | 'login-dialog-masked-input'
  | 'login-keeps-om-auto'
  | 'login-preserves-model-pack'
  | 'modal-and-shell'
  | 'mcp-disable-enable'
  | 'mcp-http-tool-call'
  | 'mcp-long-running-tool'
  | 'mcp-reload-config'
  | 'mcp-oauth-authenticate'
  | 'mcp-oauth-cancel'
  | 'mcp-oauth-registration'
  | 'mcp-selector-reconnect'
  | 'mcp-server-config'
  | 'mcp-skipped-validation'
  | 'model-search'
  | 'mouse-modal-and-autocomplete'
  | 'mouse-input-mode'
  | 'model-selection-api-key-prompt'
  | 'model-selection-cancel-env'
  | 'mode-switch-applies-pack-model'
  | 'models-pack-activation-persistence'
  | 'models-pack-memory-auto'
  | 'notification-inbox-crud-flow'
  | 'notification-inbox-reload'
  | 'notification-inbox-tool-flow'
  | 'notification-signal-interrupt'
  | 'notification-signal-rendering'
  | 'notify-input-request-hook'
  | 'om-settings'
  | 'om-auto-selection'
  | 'om-auto-preview-google-api-key'
  | 'om-auto-preview-stored-google-key'
  | 'om-auto-preview-anthropic-only'
  | 'missing-embedder-headless'
  | 'missing-embedder-tui'
  | 'om-attachment-observation'
  | 'om-global-settings-persistence'
  | 'om-model-override-reload'
  | 'om-pack-startup-restore'
  | 'om-provider-error-guidance'
  | 'om-status-indicator'
  | 'om-threshold-persistence'
  | 'onboarding-om-follows-login'
  | 'legacy-settings-no-prompt'
  | 'legacy-settings-upgrade'
  | 'preview-lines-settings'
  | 'theme-live-switch'
  | 'theme-focus-recheck'
  | 'web-search-provider-settings'
  | 'streaming-preview-height'
  | 'tool-history-parity'
  | 'report-issue-command'
  | 'request-access-modal'
  | 'state-commands'
  | 'state-signal-browser-processor'
  | 'state-signal-reload'
  | 'state-signal-rendering'
  | 'setup-completion-persistence'
  | 'setup-custom-pack-completion'
  | 'setup-login-refresh'
  | 'setup-nested-model-selector'
  | 'settings-api-keys-navigation'
  | 'settings-startup-model-restore'
  | 'legacy-thread-model-restore'
  | 'saved-thread-model-restore'
  | 'shell-passthrough-during-run'
  | 'shell-passthrough-configured-settings'
  | 'shell-passthrough-env-override'
  | 'shell-passthrough-long-output'
  | 'shell-box-streaming-scrollback'
  | 'shell-passthrough-nonpersistent'
  | 'skill-tab-autocomplete'
  | 'skills-command-activation'
  | 'skills-symlink-dedupe'
  | 'status-footer-inline-start'
  | 'storage-fallback-history-reload'
  | 'storage-settings'
  | 'storage-startup-pg-fallback'
  | 'stream-error-retry'
  | 'streaming-render-stability'
  | 'streaming-tool-args'
  | 'subagents-command'
  | 'subagent-delegation'
  | 'subagent-plan-execute-tools'
  | 'subagent-model-startup-restore'
  | 'task-inline-transitions'
  | 'task-patch-tools'
  | 'task-progress-events'
  | 'terminal-resize-reflow'
  | 'think-picker-per-model'
  | 'task-prompt-context-next-turn'
  | 'resume-locked-thread'
  | 'resume-missing-thread'
  | 'new-thread-flag'
  | 'thread-history'
  | 'tool-history-reload'
  | 'plugins-streaming-tool-output'
  | 'tool-schema-compat'
  | 'tool-suspension-same-run-resume'
  | 'update-command-prompt'
  | 'update-startup-prompt'
  | 'web-search-rendering'
  | 'gateway-web-search'
  | 'workspace-commands'
  | 'workspace-plan-mode-tools'
  | 'workspace-tool-names'
  | 'workspace-tool-output-rendering'
  | 'workflows-command'
  | 'work-idle-status'
  | 'worktree-cross-thread-resume'
  | 'worktree-thread-scoping'
  | 'resourceid-drift-prompt-accept'
  | 'resourceid-drift-prompt-decline';

export type McE2eTerminal = {
  getByText: (text: string | RegExp, options?: { full?: boolean; strict?: boolean }) => any;
  flushInput?: () => Promise<void>;
  keyCtrlC: () => void;
  /** Send an SGR left click at the first on-screen occurrence of `text`. */
  clickText?: (text: string) => Promise<void>;
  /** Press at `text` + `fromOffset` columns, drag and release at `text` + `toOffset` columns. */
  dragText?: (text: string, fromOffset: number, toOffset: number) => Promise<void>;
  /** Texts the app copied through OSC 52, oldest first. */
  clipboardWrites?: () => string[];
  /** How many times the app cleared the terminal's scrollback (a full redraw of the chat). */
  scrollbackClears?: () => number;
  /** Scroll the terminal's own view by `lines` (negative is up), the way a wheel scrolls the scrollback. */
  scrollViewport?: (lines: number) => void;
  /** Move the mouse (no button held) over the first on-screen occurrence of `text`. */
  hoverText?: (text: string) => void;
  /** Send SGR wheel events at the screen centre. */
  wheel?: (direction: 'up' | 'down', count?: number) => void;
  /** xterm's current mouse tracking mode ('none' when the terminal owns the mouse). */
  mouseTracking?: () => string;
  /** Switch the terminal to a light or dark background, as an OS appearance change does, with a mode 2031 report if the terminal sends them. */
  setColorScheme?: (scheme: 'light' | 'dark', backgroundColor: string) => void;
  /** Report focus-in, as a terminal does when its window comes back to the front. */
  focus?: () => void;
  resize: (columns: number, rows: number) => void;
  serialize: () => { view: string };
  serializeHistory?: () => { output: string };
  submit: (text: string) => void;
  write: (text: string) => void;
};

export type McE2eScenarioRuntime = {
  printScreen: (label: string, terminal: McE2eTerminal) => void;
  sleep: (ms: number) => Promise<void>;
  startLiveOutput: (terminal: McE2eTerminal) => void;
  /** Match against the full terminal scrollback, including text printed after the TUI stopped. */
  waitForOutputText: (pattern: RegExp, terminal: McE2eTerminal, timeoutMs?: number) => Promise<void>;
  waitForScreenText: (pattern: RegExp, terminal: McE2eTerminal, timeoutMs?: number) => Promise<void>;
  waitForScreenTextAbsent: (pattern: RegExp, terminal: McE2eTerminal, timeoutMs?: number) => Promise<void>;
  /**
   * Stop the in-process Mastra Code app (TUI + storage close). Idempotent —
   * safe to call before the runner's own finally-block stop. Scenarios that
   * need to inspect on-disk database state after shutdown call this first.
   */
  stopApp?: () => Promise<void>;
};

export type McE2ePrepareContext = {
  /** AIMock server origin, set when the scenario uses `useOpenAIModel`. */
  aimockUrl?: string;
  appDataDir: string;
  dbPath: string;
  homeDir: string;
  mastracodeDir: string;
  projectDir: string;
};

export type McE2eInProcessApp = {
  stop?: () => Promise<void> | void;
};

export type McE2eMastraCodeAppResult = Awaited<ReturnType<typeof createMastraCode>>;

export type McE2eStartMastraCodeAppOptions = {
  config?: MastraCodeConfig;
  onCreated?: (result: McE2eMastraCodeAppResult) => Promise<void> | void;
  onTuiCreated?: (tui: unknown) => Promise<void> | void;
  setupDebugLogging?: boolean;
  startupWarnings?: string[];
  tui?: Partial<
    Pick<
      MastraTUIOptions,
      | 'appName'
      | 'initialMessage'
      | 'initialPackId'
      | 'resumeSkipNotice'
      | 'inlineQuestions'
      | 'processMemoryDiagnostics'
      | 'resumeThreadId'
      | 'startNewThread'
      | 'verbose'
    >
  >;
};

export type McE2eInProcessAppContext = McE2ePrepareContext & {
  columns: number;
  cwd: string;
  env: Record<string, string | null>;
  rows: number;
  startMastraCodeApp: (options?: McE2eStartMastraCodeAppOptions) => Promise<McE2eInProcessApp>;
  terminal: Terminal;
};

export type McE2eScenario = {
  name: ScenarioName;
  description: string;
  testName: string;
  skipReason?: string;
  projectFixture?: 'long-branch' | 'manual';
  useOpenAIModel?: boolean;
  disableMemory?: boolean;
  /** Opt into OM model work, which deterministic TUI scenarios suppress by default. */
  enableObservationalMemory?: boolean;
  /** Opt into title model work, which deterministic TUI scenarios suppress by default. */
  enableTitleGeneration?: boolean;
  /** Opt into next-prompt suggestions after each turn, which deterministic TUI scenarios suppress by default. */
  enablePromptSuggestions?: boolean;
  aimockFixture?: string;
  env?: (context: McE2ePrepareContext) => Record<string, string | null>;
  entrypoint?: (context: McE2ePrepareContext) => string;
  inProcessApp?: (context: McE2eInProcessAppContext) => Promise<McE2eInProcessApp> | McE2eInProcessApp;
  terminalBackend?: 'subprocess';
  /** False emulates a terminal without mode 2031 light/dark reports (Zed, Terminal.app). Defaults to true. */
  terminalSendsColorSchemeReports?: boolean;
  prepare?: (context: McE2ePrepareContext) => Promise<void> | void;
  run: (context: { terminal: McE2eTerminal; runtime: McE2eScenarioRuntime; dbPath: string }) => Promise<void>;
  verifyAimockRequests?: (requests: unknown[]) => void;
};
