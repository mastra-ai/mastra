/**
 * Shared TUI state — the single source of truth for all mutable state
 * in the Mastra TUI. Extracted so that slash commands, event handlers,
 * and other modules can operate on the state without coupling to the
 * MastraTUI class.
 */
import { Container, ProcessTerminal } from '@earendil-works/pi-tui';
import type { CombinedAutocompleteProvider, Component, Terminal, Text, TUI } from '@earendil-works/pi-tui';
import type { KnowledgeInspector, MastraCodeAgentController } from '@mastra/code-sdk';
import type { BackgroundCompletionEvents } from '@mastra/code-sdk/agents/background-completion-events';
import type { MastraCodeAnalytics } from '@mastra/code-sdk/analytics';
import type { AuthStorage } from '@mastra/code-sdk/auth/storage';
import type { HookManager } from '@mastra/code-sdk/hooks/index';
import type { McpManager } from '@mastra/code-sdk/mcp/manager';
import { loadSettings } from '@mastra/code-sdk/onboarding/settings';
import type { PluginManager } from '@mastra/code-sdk/plugins/manager';
import type { ProcessMemoryDiagnostics } from '@mastra/code-sdk/process-memory-diagnostics';
import type { ThreadScheduler } from '@mastra/code-sdk/schedules';
import { detectProject } from '@mastra/code-sdk/utils/project';
import type { ProjectInfo } from '@mastra/code-sdk/utils/project';
import type { SlashCommandMetadata } from '@mastra/code-sdk/utils/slash-command-loader';
import type { StorageMaintenance } from '@mastra/code-sdk/utils/storage-maintenance';
import type { AgentController, MastraDBMessage, Session } from '@mastra/core/agent-controller';
import type { SkillMetadata, Workspace } from '@mastra/core/workspace';
import type { GithubSignals } from '@mastra/github-signals';
import { AssistantRenderRegistry } from './assistant-render-registry.js';
import type { BackgroundActivity, BackgroundToolContext } from './background-activity.js';
import type { AskQuestionInlineComponent } from './components/ask-question-inline.js';
import type { AssistantMessageComponent } from './components/assistant-message.js';
import { CustomEditor } from './components/custom-editor.js';
import { GlobalBackgroundNoticeComponent } from './components/global-background-notice.js';
import type { IdleCounterComponent } from './components/idle-counter.js';
import type { JudgeDisplayComponent } from './components/judge-display.js';
import type { GradientAnimator } from './components/obi-loader.js';
import type { OMMarkerComponent, OMMarkerData } from './components/om-marker.js';
import type { OMProgressComponent } from './components/om-progress.js';
import type { PlanApprovalInlineComponent } from './components/plan-approval-inline.js';
import type { InlinePrompt } from './components/prompt-choices.js';
import type { ShellStreamComponent } from './components/shell-output.js';
import type { SlashCommandComponent } from './components/slash-command.js';
import type { SubagentExecutionComponent } from './components/subagent-execution.js';
import type { SystemReminderComponent } from './components/system-reminder.js';
import type { TaskProgressComponent } from './components/task-progress.js';
import type { TemporalGapComponent } from './components/temporal-gap.js';
import type { IToolExecutionComponent } from './components/tool-execution-interface.js';
import type { UserMessageComponent } from './components/user-message.js';
import { showError, showInfo } from './display.js';

import type { FooterAnimationRenderer } from './footer-animation-renderer.js';
import { GoalManager } from './goal-manager.js';
import { MouseController } from './mouse/controller.js';
import type { OnboardingInlineComponent } from './onboarding-inline.js';
import { MastraTUI, PromptSlot } from './prompt-slot.js';
import { pruneChatContainer } from './prune-chat.js';
import { installRenderScheduler } from './render-scheduler.js';
import type { RenderScheduler } from './render-scheduler.js';
import type { FactoryRuntimeInfo, LocalRuntime, TuiController, TuiSession } from './runtime.js';
import type { ThemeSync } from './theme-sync.js';
import { getEditorTheme, getTermWidth, mastra } from './theme.js';
import { VoiceController } from './voice/voice-controller.js';

export interface PendingSignalMessage {
  component: Component;
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  isInterjection?: boolean;
}

export interface GithubPrSubscriptionBadge {
  owner?: string;
  repo?: string;
  prNumber: number;
  lastSyncStatus?: string;
  lastNotificationKind?: string;
  lastNotificationPriority?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function getGithubPrSubscriptionsFromMetadata(
  metadata: Record<string, unknown> | undefined,
): GithubPrSubscriptionBadge[] {
  const mastraMetadata = isRecord(metadata?.mastra) ? metadata.mastra : undefined;
  const githubSignals = isRecord(mastraMetadata?.githubSignals) ? mastraMetadata.githubSignals : undefined;
  const subscriptions = Array.isArray(githubSignals?.subscriptions) ? githubSignals.subscriptions : [];
  const result: GithubPrSubscriptionBadge[] = [];
  for (const subscription of subscriptions) {
    if (!isRecord(subscription)) continue;
    const prNumber = typeof subscription.number === 'number' ? subscription.number : undefined;
    if (!prNumber) continue;
    result.push({
      prNumber,
      ...(typeof subscription.owner === 'string' ? { owner: subscription.owner } : {}),
      ...(typeof subscription.repo === 'string' ? { repo: subscription.repo } : {}),
      ...(typeof subscription.lastSyncStatus === 'string' ? { lastSyncStatus: subscription.lastSyncStatus } : {}),
      ...(typeof subscription.lastNotificationKind === 'string'
        ? { lastNotificationKind: subscription.lastNotificationKind }
        : {}),
      ...(typeof subscription.lastNotificationPriority === 'string'
        ? { lastNotificationPriority: subscription.lastNotificationPriority }
        : {}),
    });
  }
  return result.sort((a, b) => a.prNumber - b.prNumber);
}
// =============================================================================
// MastraTUIOptions
// =============================================================================

/** In-process Mastra Code: agent, tools, and storage run in this process. */
export interface LocalRuntimeOptions {
  runtime?: 'local';
  /** The controller instance */
  controller: AgentController<any>;
  /** The session created from the controller that all work runs through */
  session: Session<any>;
}

/** Factory client: the agent runs in a Factory; the TUI only renders and forwards input. */
export interface FactoryRuntimeOptions {
  runtime: 'factory';
  controller: TuiController;
  session: TuiSession;
  factory: FactoryRuntimeInfo;
}

export type MastraTUIOptions = MastraTUIBaseOptions & (LocalRuntimeOptions | FactoryRuntimeOptions);

export interface MastraTUIBaseOptions {
  workspaceTrust?: MastraCodeAgentController['workspaceTrust'];
  /** Hook manager for session lifecycle hooks */
  hookManager?: HookManager;

  /** Analytics client for product telemetry */
  analytics?: MastraCodeAnalytics;

  /** Auth storage for OAuth login/logout */
  authStorage?: AuthStorage;

  /** MCP manager for server status and reload */
  mcpManager?: McpManager;

  /** Plugin manager for /plugins. */
  pluginManager?: PluginManager;

  /**
   * @deprecated Workspace is now obtained from the AgentController.
   * Configure workspace via AgentControllerConfig.workspace instead.
   * Kept as fallback for backward compatibility.
   */
  workspace?: Workspace;

  /** Initial message to send on startup */
  initialMessage?: string;

  /** Thread ID requested by `mastracode resume`. */
  resumeThreadId?: string;

  /** `mastracode --new`: start on a new thread instead of resuming the latest one. */
  startNewThread?: boolean;

  /** Preserve an explicitly configured initial model until a thread selects a pack. */
  initialModelOverride?: boolean;

  /**
   * Pack id from `--pack`: applied to the session (and the thread startup
   * resumes) after initial thread selection, the way /models → Activate does.
   */
  initialPackId?: string;

  /**
   * When set, don't send `initialMessage` if startup resumes a thread that
   * already has messages (`--tui-initial-prompt`); show this notice instead. By
   * default the message is always sent.
   */
  resumeSkipNotice?: string;

  /** Whether to show verbose startup info */
  verbose?: boolean;

  /** App name for header */
  appName?: string;

  /** App version for header */
  version?: string;

  /** Use inline questions instead of dialog overlays */
  inlineQuestions?: boolean;

  /** GitHub PR signal processor used for status-line polling state. */
  githubSignals?: GithubSignals;

  /** Whether native background work and its TUI controls are enabled. */
  backgroundToolsEnabled?: boolean;

  /** Process-local background completion events used for cross-thread discovery. */
  backgroundCompletionEvents?: BackgroundCompletionEvents;

  /** Storage maintenance handle for /prune (retention pruning + disk reclamation). */
  storageMaintenance?: StorageMaintenance;

  /** Process-wide memory diagnostics handle for /profile. */
  processMemoryDiagnostics?: ProcessMemoryDiagnostics;

  /** Session-scoped, read-only knowledge inspection capability. */
  knowledgeInspector?: KnowledgeInspector;
  /** Why `knowledgeInspector` is absent, as reported by startup. */
  knowledgeInspectorUnavailableReason?: string;

  /** Scheduler behind /schedules; schedules persist across restarts. */
  threadScheduler?: ThreadScheduler;

  /** Optional terminal injection for in-process tests. Defaults to ProcessTerminal. */
  terminal?: Terminal;

  /** Process adapter exit hook. Defaults to process.exit. */
  exit?: (exitCode: number) => void;

  /** Restart Mastra Code in place so a Factory/local mode switch takes effect. */
  relaunch?: () => Promise<void>;
}

// =============================================================================
// TUIState
// =============================================================================

export interface TUIState {
  // ── Core dependencies (set once) ──────────────────────────────────────
  controller: TuiController;
  session: TuiSession;
  /** The in-process runtime; undefined when connected to a Factory. */
  local?: LocalRuntime;
  /** Factory connection; set only when connected to a Factory. */
  factory?: FactoryRuntimeInfo;
  options: MastraTUIOptions;
  workspaceTrust?: MastraTUIOptions['workspaceTrust'];
  hookManager?: HookManager;
  analytics?: MastraCodeAnalytics;
  authStorage?: AuthStorage;
  mcpManager?: McpManager;
  pluginManager?: PluginManager;
  workspace?: Workspace;

  // ── TUI framework (set once) ──────────────────────────────────────────
  ui: TUI;
  renderScheduler?: RenderScheduler;
  mouseController?: MouseController;
  footerAnimationRenderer?: FooterAnimationRenderer;
  /** Follows terminal light/dark switches while the UI runs. */
  themeSync?: ThemeSync;
  /** The /theme choice of this session, kept even when saving it failed. */
  themePreference?: string;
  /** True while the /theme picker previews themes, so a theme sync leaves the preview alone. */
  themePickerOpen?: boolean;
  chatContainer: Container;
  editorContainer: Container;
  /** Menus open here, in place of the prompt. */
  promptSlot: PromptSlot;
  idleCounter?: IdleCounterComponent;
  lastRenderedMessageAt?: number;
  editor: CustomEditor;
  footer: Container;
  terminal: Terminal;
  globalBackgroundNoticeContainer: Container;
  globalBackgroundNotice: GlobalBackgroundNoticeComponent;
  backgroundActivities: Map<string, BackgroundActivity>;
  backgroundToolContexts: Map<string, BackgroundToolContext>;
  voiceController?: VoiceController;

  // ── Agent / streaming ─────────────────────────────────────────────────
  isInitialized: boolean;
  gradientAnimator?: GradientAnimator;
  assistantRenderRegistry: AssistantRenderRegistry;
  streamingComponent?: AssistantMessageComponent;
  streamingMessage?: MastraDBMessage;
  pendingTools: Map<string, IToolExecutionComponent>;
  /** Task tools are hidden on success but promoted to normal tool boxes on errors */
  pendingTaskToolIds: Set<string>;
  /** Position hint for inline task-tool rendering when streaming */
  taskToolInsertIndex: number;
  /** Track all tool IDs seen during current stream (prevents duplicates) */
  seenToolCallIds: Set<string>;
  /** Track subagent tool call IDs to skip in trailing content logic */
  subagentToolCallIds: Set<string>;
  /** Track streamed system reminders for the active assistant run */
  currentRunSystemReminderKeys: Set<string>;
  /** Track all tools for expand/collapse */
  allToolComponents: IToolExecutionComponent[];
  /** Track slash command boxes for expand/collapse */
  allSlashCommandComponents: SlashCommandComponent[];
  /** Track inline system reminders for expand/collapse */
  allSystemReminderComponents: Array<SystemReminderComponent | TemporalGapComponent>;
  /** Track rendered message components by message id for anchored inserts */
  messageComponentsById: Map<string, Component>;
  /** Track shell passthrough components for expand/collapse */
  allShellComponents: ShellStreamComponent[];
  /** Track active subagent tasks */
  pendingSubagents: Map<string, SubagentExecutionComponent>;
  toolOutputExpanded: boolean;
  hideThinkingBlock: boolean;
  previewLines: number;
  /** Active goal judge status-line override while evaluating the last turn. */
  activeGoalJudge?: { modelId: string; abortController: AbortController; component: JudgeDisplayComponent };
  /** OM role model shown in the status line, resolved once per observing/reflecting phase. */
  omStatusLineModel?: { status: 'observing' | 'reflecting'; modelId: string | undefined };

  // ── Thread / conversation ─────────────────────────────────────────────
  /** True when we want a new thread but haven't created it yet */
  pendingNewThread: boolean;
  /** In-flight creation of the pending new thread, shared by concurrent submissions. */
  pendingNewThreadCreation?: Promise<void>;
  /** Current thread title (for display in status line) */
  currentThreadTitle?: string;
  /** Landed model-pack fallback for the current thread. */
  fallbackStatus?: { usingPack: string; failedPack: string };
  /** GitHub PR subscriptions for the current thread. */
  activeGithubPrSubscriptions: GithubPrSubscriptionBadge[];
  /** Cached thread previews for the current TUI session */
  threadPreviewCache: Map<string, { preview: string; updatedAt: number }>;
  /** Threads whose preview lookup already returned empty during this session */
  attemptedThreadPreviewIds: Set<string>;

  // ── Inline interaction ────────────────────────────────────────────────
  /** Track the most recent ask_user component for inline question activation */
  lastAskUserComponent?: AskQuestionInlineComponent;
  /** Map toolCallId → AskQuestionInlineComponent for streaming arg updates */
  pendingAskUserComponents: Map<string, AskQuestionInlineComponent>;
  /** Saved editor text for Alt+Z undo */
  lastClearedText: string;
  activeInlineQuestion?: AskQuestionInlineComponent;
  /** Queue of pending inline questions waiting to be shown (when one is already active) */
  pendingInlineQuestions: Array<() => void>;
  activeInlinePlanApproval?: PlanApprovalInlineComponent;
  activeOnboarding?: OnboardingInlineComponent;
  lastSubmitPlanComponent?: Component;
  pendingSubmitPlanComponents: Map<string, PlanApprovalInlineComponent>;
  /** Previous plan snapshot (keyed by plan file path) for diff display on resubmission */
  previousPlanSnapshot?: { path: string; plan: string };
  /** Follow-up messages rendered while streaming so tool output stays above them */
  followUpComponents: UserMessageComponent[];
  /** Pending signal messages waiting for the stream echo */
  pendingSignalMessageComponentsById: Map<string, PendingSignalMessage>;
  /** Slash commands queued while the agent is running */
  pendingSlashCommands: string[];
  /** Pending user-message component ids for queued slash commands */
  pendingSlashCommandMessageIds: string[];
  /** Ctrl+F messages still being handed to the core queue. */
  pendingQueueSubmissions: number;
  /** Active approval dialog dismiss callback — called on Ctrl+C or user interruption to unblock the dialog */
  pendingApprovalDismiss: ((context?: { reason?: string; message?: string }) => void) | null;
  /** Inline tool approval prompt currently waiting for y / a / Y / n. */
  activeInlineApproval?: { handleInput(data: string): void; handlesExpand?(): boolean };
  /** Prompts whose choices are open in the prompt slot, and how to close them. */
  inlinePromptChoices: Map<InlinePrompt, () => void>;

  // ── Status line ───────────────────────────────────────────────────────
  projectInfo: ProjectInfo;
  statusLine?: Text;
  memoryStatusLine?: Text;
  modelAuthStatus: { hasAuth: boolean; apiKeyEnvVar?: string };
  githubPrGradientAnimator?: GradientAnimator;
  githubPrPollingActive: boolean;
  /** Timestamp (ms) when the current agent run started. */
  agentRunStartedAt?: number;
  /** Timestamp (ms) when the current agent run last received streamed content. */
  agentRunLastStreamPartAt?: number;
  /** Duration (ms) of the most recently completed agent run. */
  lastAgentRunDurationMs?: number;
  /** Timestamp (ms) when the most recent agent run ended. */
  lastAgentRunEndedAt?: number;
  /** End state of the most recent agent run. */
  lastAgentRunEndReason?: 'done' | 'aborted' | 'error';

  // ── Tokens/sec tracking ────────────────────────────────────────────────
  /** Assistant message the decode window measures; a different message starts a new window. */
  decodeMessageId: string | undefined;
  /** First generation delta in the current model step; 0 means not started. */
  decodeStartedAt: number;
  /** Last generation delta, excluding subsequent tool execution and usage delivery. */
  decodeLastDeltaAt: number;
  /** Whether the measured window includes streamed reasoning. */
  decodeHasReasoning: boolean;
  /** Smoothed output tokens/sec over streamed generation time, retained until the next turn. */
  tokensPerSec: number;
  /** Prompt tokens reported for the most recently completed model step. */
  latestRequestPromptTokens: number | undefined;

  // ── Observational Memory ──────────────────────────────────────────────
  omProgressComponent?: OMProgressComponent;
  activeOMMarker?: OMMarkerComponent;
  activeActivationMarker?: OMMarkerComponent;
  activeActivationData?: OMMarkerData;
  activeActivationProviderChangeMarker?: OMMarkerComponent;

  // ── Tasks ─────────────────────────────────────────────────────────────
  taskProgress?: TaskProgressComponent;

  // ── Goal loop ─────────────────────────────────────────────────────────
  goalManager: GoalManager;

  // ── Input ─────────────────────────────────────────────────────────────
  autocompleteProvider?: CombinedAutocompleteProvider;
  customSlashCommands: SlashCommandMetadata[];
  skillCommands: SkillMetadata[];
  goalSkillCommands: SkillMetadata[];
  /** Pending images from clipboard paste */
  pendingImages: Array<{ data: string; mimeType: string }>;
  /** Whether a predicted next message is offered in the empty input after each reply (`/settings`). */
  promptSuggestionsEnabled: boolean;

  // ── Abort tracking ────────────────────────────────────────────────────
  lastCtrlCTime: number;
  /** Track user-initiated aborts (Ctrl+C/Esc) vs system aborts */
  userInitiatedAbort: boolean;
  /**
   * Set when the run is aborted because the user clicked "Request Changes" on a
   * plan approval. Suppresses the "Interrupted" abort UI so the rejection ends
   * cleanly and the user can type revision feedback.
   */
  planRejectionAbort: boolean;

  // ── Cleanup ───────────────────────────────────────────────────────────
  unsubscribe?: () => void;
  waitForAgentControllerEvents?: () => Promise<void>;
}

/**
 * Forget the in-flight tool calls, stopping their live updates first: a
 * running shell row keeps redrawing the whole TUI on a timer until stopped,
 * even after it has left the chat.
 */
export function clearPendingTools(state: TUIState): void {
  for (const tool of state.pendingTools.values()) tool.stopLiveUpdates?.();
  state.pendingTools.clear();
  state.pendingTaskToolIds?.clear();
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Create the initial TUIState from options.
 * Instantiates TUI framework objects (terminal, containers, editor)
 * and sets all mutable fields to their defaults.
 */
export function createTUIState(options: MastraTUIOptions): TUIState {
  const terminal = options.terminal ?? new ProcessTerminal();
  if (!options.terminal) {
    Object.defineProperty(terminal, 'columns', { get: getTermWidth });
  }
  const ui = new MastraTUI(terminal);
  const assistantRenderRegistry = new AssistantRenderRegistry();
  let result: TUIState;
  const renderScheduler = installRenderScheduler(ui, () => {
    assistantRenderRegistry.applyPending();
    pruneChatContainer(result);
  });

  // Perf profiling removed

  const chatContainer = new Container();
  const editorContainer = new Container();
  const footer = new Container();
  const globalBackgroundNoticeContainer = new Container();
  const globalBackgroundNotice = new GlobalBackgroundNoticeComponent();
  globalBackgroundNoticeContainer.addChild(globalBackgroundNotice);
  const editor = new CustomEditor(ui, getEditorTheme());
  editor.requestRender = () => ui.requestRender();
  const promptSlot = new PromptSlot(ui, editorContainer, editor);
  ui.promptSlot = promptSlot;
  const { mouseDialogs, mouseInput, promptSuggestions } = loadSettings().preferences;
  const mouseController = new MouseController(ui, editor, {
    dialogMouseEnabled: mouseDialogs,
    inputMouseModeEnabled: mouseInput,
  });
  let pendingNewThread = false;
  result = {
    // Core dependencies
    controller: options.controller,
    session: options.session,
    local: options.runtime === 'factory' ? undefined : { controller: options.controller, session: options.session },
    factory: options.runtime === 'factory' ? options.factory : undefined,
    options,
    workspaceTrust: options.workspaceTrust,
    hookManager: options.hookManager,
    analytics: options.analytics,
    authStorage: options.authStorage,
    mcpManager: options.mcpManager,
    pluginManager: options.pluginManager,
    workspace: options.workspace,

    // TUI framework
    ui,
    renderScheduler,
    mouseController,
    chatContainer,
    editorContainer,
    promptSlot,
    editor,
    footer,
    terminal,
    globalBackgroundNoticeContainer,
    globalBackgroundNotice,
    backgroundActivities: new Map(),
    backgroundToolContexts: new Map(),

    // Agent / streaming
    isInitialized: false,
    assistantRenderRegistry,
    pendingTools: new Map(),
    pendingTaskToolIds: new Set(),
    taskToolInsertIndex: -1,
    seenToolCallIds: new Set(),
    subagentToolCallIds: new Set(),
    currentRunSystemReminderKeys: new Set(),
    allToolComponents: [],
    allSlashCommandComponents: [],
    allSystemReminderComponents: [],
    messageComponentsById: new Map(),
    allShellComponents: [],
    pendingSubagents: new Map(),
    toolOutputExpanded: false,
    hideThinkingBlock: true,
    previewLines: 2,

    // Thread / conversation
    get pendingNewThread() {
      return pendingNewThread;
    },
    set pendingNewThread(value: boolean) {
      pendingNewThread = value;
      const scheduler = options.threadScheduler;
      if (scheduler && 'setPending' in scheduler) scheduler.setPending(value);
    },
    currentThreadTitle: undefined,
    activeGithubPrSubscriptions: [],
    threadPreviewCache: new Map(),
    attemptedThreadPreviewIds: new Set(),

    // Inline interaction
    lastClearedText: '',
    pendingAskUserComponents: new Map(),
    pendingSubmitPlanComponents: new Map(),
    pendingInlineQuestions: [],
    followUpComponents: [],
    pendingSignalMessageComponentsById: new Map(),
    pendingSlashCommands: [],
    pendingSlashCommandMessageIds: [],
    pendingQueueSubmissions: 0,
    pendingApprovalDismiss: null,
    inlinePromptChoices: new Map(),

    // Status line
    projectInfo: detectProject(process.cwd()),
    modelAuthStatus: { hasAuth: true },
    githubPrPollingActive: false,

    // Tokens/sec tracking
    decodeMessageId: undefined,
    decodeStartedAt: 0,
    decodeLastDeltaAt: 0,
    decodeHasReasoning: false,
    tokensPerSec: 0,
    latestRequestPromptTokens: undefined,

    // Goal loop
    goalManager: new GoalManager(),

    // Input
    customSlashCommands: [],
    skillCommands: [],
    goalSkillCommands: [],
    pendingImages: [],
    promptSuggestionsEnabled: promptSuggestions,

    // Abort tracking
    lastCtrlCTime: 0,
    userInitiatedAbort: false,
    planRejectionAbort: false,
  };
  editor.getModeColor = () => {
    if (result.activeGoalJudge) {
      return mastra.blue;
    }
    const color = result.session.mode.resolve()?.metadata?.color;
    return typeof color === 'string' ? color : undefined;
  };

  const voiceSettings = loadSettings().voice;
  result.voiceController = new VoiceController({
    authStorage: result.authStorage,
    settings: voiceSettings,
    onTranscript: text => editor.insertVoiceTranscript(text),
    onPartialTranscript: text => editor.replaceVoiceTranscript(text),
    showInfo: message => showInfo(result, message),
    showError: message => showError(result, message),
    onListeningChange: listening => editor.setVoiceListening(listening),
  });
  editor.voiceInput = result.voiceController;
  if (voiceSettings.enabled) {
    result.voiceController.restoreEnabled();
  }

  return result;
}
