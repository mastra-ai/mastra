/**
 * Main TUI class for Mastra Code.
 * Wires the AgentController to pi-tui components for a full interactive experience.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { getKeybindings } from '@earendil-works/pi-tui';
import type { Component } from '@earendil-works/pi-tui';
import type { BackgroundCompletionEvent } from '@mastra/code-sdk/agents/background-completion-events';
import { onEmbedderPackageMissing } from '@mastra/code-sdk/agents/fastembed-subprocess';
import { pluginSkillRootsOf } from '@mastra/code-sdk/agents/plugin-skill-roots';
import { getOAuthProviders } from '@mastra/code-sdk/auth/storage';
import { MODEL_FALLBACK_STATE_KEY } from '@mastra/code-sdk/model-fallback';
import type { PendingModelFallback } from '@mastra/code-sdk/model-fallback';
import {
  getAvailableModePacks,
  ONBOARDING_VERSION,
  loadSettings,
  saveSettings,
} from '@mastra/code-sdk/onboarding/index';
import type { ProviderAccess, ProviderAccessLevel } from '@mastra/code-sdk/onboarding/index';
import { activateModePackInSettings, resolvePackSelection } from '@mastra/code-sdk/onboarding/pack-activation';
import {
  resolveThreadActiveModelPackId,
  THREAD_ACTIVE_MODEL_PACK_ID_KEY,
  THREAD_FALLBACK_STATUS_KEY,
  MASTRA_GATEWAY_PROVIDER,
} from '@mastra/code-sdk/onboarding/settings';
import type { LoadedPlugin } from '@mastra/code-sdk/plugins/types';
import {
  detectPackageManager,
  fetchChangelog,
  fetchLatestVersion,
  isNewerVersion,
  planUpdate,
} from '@mastra/code-sdk/utils/update-check';
import type { UpdatePlan } from '@mastra/code-sdk/utils/update-check';
import type { AgentControllerEvent, MastraDBMessage } from '@mastra/core/agent-controller';
import type { Workspace } from '@mastra/core/workspace';
import { disposeAssistantRenderState } from './assistant-render-registry.js';
import {
  clearCompletedBackgroundActivitiesForTarget,
  compareBackgroundActivities,
  completeBackgroundActivity,
  getBackgroundActivitiesForTarget,
} from './background-activity.js';
import type { BackgroundActivity } from './background-activity.js';
import { insertChatComponentWithBoundarySpacing } from './chat-boundary-reconciliation.js';
import { withFastEntries } from './codex-fast-entries.js';
import { dispatchSlashCommand, menuCommandName } from './command-dispatch.js';
import { sendGoalReminder, setGoalWithDefaults } from './commands/goal.js';
import { showThreadLockPrompt } from './commands/threads.js';
import type { SlashCommandContext } from './commands/types.js';
import { AskQuestionInlineComponent } from './components/ask-question-inline.js';
import { BackgroundActivitySelectorComponent } from './components/background-activity-selector.js';
import { LoginDialogComponent } from './components/login-dialog.js';
import { promptAuthMode } from './components/login-mode-selector.js';
import { ModelSelectorComponent } from './components/model-selector.js';
import type { ModelItem } from './components/model-selector.js';
import { GradientAnimator } from './components/obi-loader.js';
import { showError, showInfo, showFormattedError, showLines, notify } from './display.js';
import { dispatchEvent, getThreadLifecycleGeneration } from './event-dispatch.js';
import { renderStatusAnimationFrame } from './footer-animation-renderer.js';
import { isGoalJudgeInputLocked, showGoalJudgeInputLockInfo } from './goal-input-lock.js';
import { drainQueuedActionIfIdle } from './handlers/agent-lifecycle.js';
import type { EventHandlerContext } from './handlers/types.js';
import { applyCurrentThreadPack, listResolvableModePacks } from './model-packs/apply.js';
import type { OnboardingResult } from './onboarding-inline.js';
import { OnboardingInlineComponent } from './onboarding-inline.js';
import { showModalOverlay } from './overlay.js';
import { promptForApiKeyIfNeeded } from './prompt-api-key.js';

import { clearPromptSuggestion, showSavedPromptSuggestion } from './prompt-suggestion.js';
import {
  addPendingUserMessage,
  addUserMessage,
  removePendingUserMessage,
  renderClearedTasksInline,
  renderCompletedTasksInline,
  renderExistingMessages,
  renderTaskDeltaInline,
} from './render-messages.js';
import { flushRender, requestRender } from './render-scheduler.js';
import { showSessionError } from './session-errors.js';
import {
  setupKeyboardShortcuts,
  buildLayout,
  setupAutocomplete,
  loadCustomSlashCommands,
  refreshSkillsAutocomplete,
  setupKeyHandlers,
  subscribeToAgentController,
  renderExistingTasks,
} from './setup.js';
import { handleShellPassthrough } from './shell.js';
import type { MastraTUIOptions, TUIState } from './state.js';
import { createTUIState, getGithubPrSubscriptionsFromMetadata } from './state.js';
import { updateStatusLine } from './status-line.js';
import { installThemeSync } from './theme-sync.js';
import { theme } from './theme.js';
import { resumeThreadOnStartup, startNewThreadOnStartup } from './thread-startup.js';
import { setCurrentThreadTitle } from './thread-title.js';
import { offerUpdate } from './update-flow.js';

// =============================================================================
// Types
// =============================================================================

export type { MastraTUIOptions } from './state.js';

// =============================================================================
// MastraTUI Class
// =============================================================================

type GithubPollingChangedHandler = (event: { threadId: string; resourceId: string; running: boolean }) => void;
type GithubSignalsWithPollingEvents = { onPollingChanged?: (handler: GithubPollingChangedHandler) => void };

const USER_MESSAGE_APPROVAL_INTERRUPT = {
  reason: 'interrupted_by_user_message',
  message: 'The pending tool approval was declined because the user sent a new message.',
};

/** How often to recheck for updates during a long-running session (ms). */
const UPDATE_RECHECK_INTERVAL_MS = 45 * 60 * 1_000; // 45 minutes
const IMAGE_PLACEHOLDER_PATTERN = /\[image\]\s*/g;
const CAFFEINATE_ARGS = ['-i', '-m'];

function fallbackStatusFromMetadata(
  metadata: Record<string, unknown> | undefined,
): { usingPack: string; failedPack: string } | undefined {
  const persisted = metadata?.[THREAD_FALLBACK_STATUS_KEY];
  if (
    persisted &&
    typeof persisted === 'object' &&
    typeof (persisted as Record<string, unknown>).usingPack === 'string' &&
    typeof (persisted as Record<string, unknown>).failedPack === 'string'
  ) {
    return persisted as { usingPack: string; failedPack: string };
  }
  return undefined;
}

export async function syncInitialThreadState(state: TUIState, isCurrent: () => boolean = () => true): Promise<void> {
  const initThreadId = state.session.thread.getId();
  if (!initThreadId) {
    setCurrentThreadTitle(state, undefined);
    state.fallbackStatus = undefined;
    return;
  }
  const ownsUpdate = () => isCurrent() && state.session.thread.getId() === initThreadId;

  const initThreads = await state.session.thread.list();
  if (!ownsUpdate()) return;

  const initThread = initThreads.find(t => t.id === initThreadId);
  const metadata = initThread?.metadata as Record<string, unknown> | undefined;
  const persistedFallbackStatus = fallbackStatusFromMetadata(metadata);
  const pendingFallback = metadata?.[MODEL_FALLBACK_STATE_KEY] as Partial<PendingModelFallback> | null | undefined;
  const validPendingFallback =
    pendingFallback &&
    typeof pendingFallback === 'object' &&
    typeof pendingFallback.fromEntryId === 'string' &&
    typeof pendingFallback.toEntryId === 'string' &&
    typeof pendingFallback.toModelId === 'string' &&
    (pendingFallback.reason === 'pool-exhausted' || pendingFallback.reason === 'persistent-outage') &&
    typeof pendingFallback.at === 'string'
      ? (pendingFallback as PendingModelFallback)
      : null;
  const currentState = state.session.state?.get?.() as Record<string, unknown> | undefined;
  const currentPending = currentState?.[MODEL_FALLBACK_STATE_KEY];
  if (validPendingFallback || currentPending) {
    const updates = {
      [MODEL_FALLBACK_STATE_KEY]: validPendingFallback,
    };
    const applied = state.session.state.setIf
      ? await state.session.state.setIf(updates, ownsUpdate)
      : ownsUpdate()
        ? await state.session.state.set(updates).then(() => true)
        : false;
    if (!applied || !ownsUpdate()) return;
  }

  setCurrentThreadTitle(state, initThread?.title);
  state.fallbackStatus = persistedFallbackStatus;
  state.activeGithubPrSubscriptions = getGithubPrSubscriptionsFromMetadata(metadata);
  // Prefer the durable ThreadState objective; fall back to the legacy
  // thread-metadata goal for threads created before the migration.
  if (state.local) await state.goalManager.loadFromThread(state.local);
  if (!ownsUpdate()) return;
  if (!state.goalManager.getGoal()) {
    state.goalManager.loadFromThreadMetadata(metadata);
  }
}

function shouldUseCaffeinate(): boolean {
  return process.platform === 'darwin' && process.env.MASTRACODE_DISABLE_CAFFEINATE !== '1';
}

export function consumePendingImages(
  text: string,
  pendingImages: TUIState['pendingImages'],
): { content: string; images?: TUIState['pendingImages'] } {
  const imageMarkerCount = text.match(/\[image\]/g)?.length ?? 0;
  const images = imageMarkerCount > 0 ? pendingImages.slice(0, imageMarkerCount) : undefined;

  return {
    content: text.replace(IMAGE_PLACEHOLDER_PATTERN, '').trim(),
    images: images && images.length > 0 ? images : undefined,
  };
}

export class MastraTUI {
  private state: TUIState;
  private updateCheckTimer: ReturnType<typeof setInterval> | null = null;
  private statusTimingTimer: ReturnType<typeof setInterval> | null = null;
  private hasShownUpdateBanner = false;
  private caffeinateProcess: ChildProcess | null = null;
  private cleanupKeyHandlers?: () => void;
  private cleanupPluginReloadListener?: () => void;
  private cleanupPluginUpdateListener?: () => void;
  private cleanupPluginErrorListener?: () => void;
  private cleanupEmbedderNoticeListener?: () => void;
  private cleanupBackgroundCompletionListener?: () => void;
  private backgroundNoticeQueue = Promise.resolve();
  private lastStreamError: string | null = null;
  private stopped = false;
  /**
   * Text submitted while the main loop was busy (running a slash command or a
   * shell passthrough) and so was not waiting on `getUserInput`. The editor's
   * submit handler stays installed across loop iterations, so without this the
   * submission would resolve an already-settled promise and be silently lost.
   */
  private queuedUserInput: string[] = [];
  private pendingUserInputResolve: ((text: string) => void) | undefined;

  private static readonly DOUBLE_CTRL_C_MS = 500;

  constructor(options: MastraTUIOptions) {
    this.state = createTUIState(options);

    options.githubSignals?.onSubscriptionsChanged(event => {
      const currentThreadId = this.state.session?.thread?.getId?.();
      const currentResourceId = this.state.session?.identity?.getResourceId?.();
      if (event.threadId !== currentThreadId || (currentResourceId && event.resourceId !== currentResourceId)) return;
      this.state.activeGithubPrSubscriptions = event.subscriptions.map(subscription => ({
        owner: subscription.owner,
        repo: subscription.repo,
        prNumber: subscription.number,
        lastSyncStatus: subscription.lastSyncStatus,
        lastNotificationKind: subscription.lastNotificationKind,
        lastNotificationPriority: subscription.lastNotificationPriority,
      }));
      updateStatusLine(this.state);
      flushRender(this.state);
    });

    (options.githubSignals as GithubSignalsWithPollingEvents | undefined)?.onPollingChanged?.(event => {
      const currentThreadId = this.state.session?.thread?.getId?.();
      const currentResourceId = this.state.session?.identity?.getResourceId?.();
      if (event.threadId !== currentThreadId || (currentResourceId && event.resourceId !== currentResourceId)) return;
      if (!this.state.githubPrGradientAnimator) {
        this.state.githubPrGradientAnimator = new GradientAnimator(() => {
          renderStatusAnimationFrame(this.state, () => updateStatusLine(this.state));
        });
      }
      this.state.githubPrPollingActive = event.running;
      if (event.running) this.state.githubPrGradientAnimator.start();
      else this.state.githubPrGradientAnimator.stop();
      updateStatusLine(this.state);
      flushRender(this.state);
    });

    // Load user preferences
    const savedSettings = loadSettings();
    this.state.previewLines = savedSettings.preferences.previewLines;

    // Override editor input handling to check for active inline components
    const originalHandleInput = this.state.editor.handleInput.bind(this.state.editor);
    this.state.editor.handleInput = (data: string) => {
      // Setup (onboarding) covers the terminal, so it takes keys before any inline prompt: a key meant for
      // setup must never approve a pending tool call or answer a hidden question.
      if (this.state.activeOnboarding) {
        // Ctrl+C during onboarding — cancel it
        if (data === '\x03') {
          this.state.activeOnboarding.cancel();
          this.state.activeOnboarding = undefined;
          // Fall through to let the editor's 'clear' action fire
          originalHandleInput(data);
        } else {
          this.state.activeOnboarding.handleInput(data);
        }
        return;
      }
      // If there's an active plan approval, route input to it. Ctrl+C still
      // aborts: in raw mode the terminal delivers it as \x03 to the editor (the
      // process SIGINT never fires), so the inline component would otherwise
      // swallow it and leave the suspended submit_plan run parked. Fall through
      // to the editor's Ctrl+C handler (which clears inline state and aborts).
      if (this.state.activeInlineApproval) {
        // Inline tool approval: y / a / Y / n / Esc. Ctrl+C falls through (declines via the editor), and so
        // does Ctrl+E unless the card lists the arguments itself, so the tool row above can be expanded.
        const expandsRow = data === '\x05' && !this.state.activeInlineApproval.handlesExpand?.();
        if (data !== '\x03' && !expandsRow) {
          this.state.activeInlineApproval.handleInput(data);
          return;
        }
      } else if (this.state.activeInlinePlanApproval) {
        if (data !== '\x03') {
          this.state.activeInlinePlanApproval.handleInput(data);
          return;
        }
      }
      // A free-text answer is typed into the input itself: only Esc (skip) goes to the question; Ctrl+C still
      // reaches the editor's abort (pi-tui binds select.cancel to both).
      else if (this.state.activeInlineQuestion?.takesTypedAnswer) {
        if (data !== '\x03' && getKeybindings().matches(data, 'tui.select.cancel')) {
          this.state.activeInlineQuestion.handleInput(data);
          return;
        }
      }
      // If there's an active inline question, route input to it (same Ctrl+C
      // pass-through as plan approval above).
      else if (this.state.activeInlineQuestion) {
        if (data !== '\x03') {
          this.state.activeInlineQuestion.handleInput(data);
          return;
        }
      }
      // Otherwise, handle normally
      originalHandleInput(data);
    };

    // A typed answer is submitted as typed: Enter doesn't apply a highlighted slash-command suggestion first.
    this.state.editor.answersQuestion = () => Boolean(this.state.activeInlineQuestion?.takesTypedAnswer);

    // Wire clipboard image paste
    this.state.editor.onImagePaste = image => {
      this.state.pendingImages.push(image);
      this.state.editor.insertTextAtCursor?.('[image] ');
      flushRender(this.state);
    };

    setupKeyboardShortcuts(this.state, {
      stop: () => this.stop(),
      exit: exitCode => this.exit(exitCode),
      doubleCtrlCMs: MastraTUI.DOUBLE_CTRL_C_MS,
      queueFollowUpMessage: text => this.queueFollowUpMessage(text),
      ...(this.state.options.backgroundToolsEnabled
        ? {
            openBackgroundActivityCenter: () => this.showBackgroundActivityCenter(),
            clearFinishedBackgroundActivities: () => this.clearFinishedBackgroundActivity(),
          }
        : {}),
    });
    this.installUserInputHandler();
  }

  private getCurrentThreadBackgroundActivities(): BackgroundActivity[] {
    return getBackgroundActivitiesForTarget(
      this.state.backgroundActivities,
      this.state.session.identity.getResourceId(),
      this.state.pendingNewThread ? null : this.state.session.thread.getId(),
    );
  }

  private refreshBackgroundActivity(): void {
    if (!this.state.options.backgroundToolsEnabled) return;
    this.state.globalBackgroundNotice.setActivities(this.getCurrentThreadBackgroundActivities());
    flushRender(this.state);
  }

  private clearFinishedBackgroundActivity(): void {
    clearCompletedBackgroundActivitiesForTarget(
      this.state.backgroundActivities,
      this.state.session.identity.getResourceId(),
      this.state.pendingNewThread ? null : this.state.session.thread.getId(),
    );
    this.refreshBackgroundActivity();
  }

  private showBackgroundActivityCenter(): void {
    const activities = this.getCurrentThreadBackgroundActivities().sort(compareBackgroundActivities);
    if (activities.length === 0) return;

    const selector = new BackgroundActivitySelectorComponent({
      tui: this.state.ui,
      activities,
      getActivity: taskId => this.state.backgroundActivities.get(taskId),
      onCancel: () => this.state.ui.hideOverlay(),
      onAbort: activity => void this.abortBackgroundActivity(activity),
    });
    showModalOverlay(this.state.ui, selector, { maxHeight: '80%' });
    selector.focused = true;
  }

  private async abortBackgroundActivity(activity: BackgroundActivity): Promise<void> {
    try {
      const manager = this.state.local?.controller.getMastra()?.backgroundTaskManager;
      if (!manager) return;
      await manager.cancel(activity.taskId);
    } catch (error) {
      showError(this.state, error instanceof Error ? error.message : 'Failed to cancel background task');
    } finally {
      this.state.ui.hideOverlay();
    }
  }

  private handleBackgroundCompletion(event: BackgroundCompletionEvent): void {
    this.backgroundNoticeQueue = this.backgroundNoticeQueue
      .then(() => {
        completeBackgroundActivity(this.state.backgroundActivities, event);
        this.refreshBackgroundActivity();
      })
      .catch(error => {
        showError(this.state, error instanceof Error ? error.message : 'Failed to refresh background activity');
      });
  }

  private exit(exitCode: number): void {
    if (this.state.options.exit) this.state.options.exit(exitCode);
    else process.exit(exitCode);
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  /**
   * Run the TUI. This is the main entry point.
   */
  async run(): Promise<void> {
    await this.init();
    if (this.stopped) return;

    // Run SessionStart hooks (fire and forget)
    const hookMgr = this.state.hookManager;
    if (hookMgr) {
      hookMgr.runSessionStart().catch(() => {});
    }

    // Initial message (--tui-initial-prompt / --tui-prompt and/or piped stdin) is
    // submitted exactly like typed input, so slash commands and skills work too.
    if (this.state.options.initialMessage) {
      const { resumeSkipNotice } = this.state.options;
      const resumed = resumeSkipNotice ? await this.resumedConversation() : false;
      if (this.stopped) return;
      if (resumeSkipNotice && resumed) {
        showInfo(this.state, resumeSkipNotice);
      } else {
        await this.submitUserInput(this.state.options.initialMessage);
      }
    }

    // Main interactive loop — never blocks on streaming,
    // so the editor stays responsive for queued follow-ups.
    while (!this.stopped) {
      const userInput = await this.getUserInput();
      if (this.stopped) return;
      // allow space as transparent continue (for recovering from api errors manually)
      if (!userInput.trim() && userInput !== ' ') continue;
      await this.submitUserInput(userInput);
    }
  }

  /** Whether startup loaded a thread that already has messages. */
  private async resumedConversation(): Promise<boolean> {
    if (this.state.pendingNewThread) return false;
    const threadId = this.state.session.thread.getId();
    if (!threadId) return false;
    const messages = await this.state.session.thread.listMessages({ threadId, limit: 1 });
    return messages.length > 0;
  }

  /**
   * Handle one submitted input: slash command, shell passthrough, or a message
   * to the agent (after the model check and prompt hooks).
   */
  private async submitUserInput(userInput: string): Promise<void> {
    try {
      const pendingNewThread = this.state.pendingNewThread;

      // Handle slash commands
      if (userInput.startsWith('/')) {
        const handled = await this.handleSlashCommand(userInput);
        if (handled) return;
      }

      // Handle shell passthrough (! prefix)
      if (userInput.startsWith('!')) {
        await handleShellPassthrough(this.state, userInput.slice(1).trim());
        return;
      }

      // Check if a model is selected (sync — fast, no reason to defer)
      if (!this.state.session.model.hasSelection()) {
        showInfo(this.state, 'No model selected. Use /model to select a model, or /connect to authenticate.');
        return;
      }

      const { content, images } = consumePendingImages(userInput, this.state.pendingImages);
      this.state.pendingImages = [];

      // The message about to show follows the reply the suggestion was made for.
      clearPromptSuggestion(this.state);
      const optimisticMessageId = this.renderOptimisticUserMessage(content, images);
      const allowed = await this.runUserPromptHook(userInput);
      if (this.stopped) return;
      if (!allowed) {
        this.removeOptimisticUserMessage(optimisticMessageId);
        return;
      }

      this.sendOptimisticSignal(content, images, optimisticMessageId, pendingNewThread);
    } catch (error) {
      showSessionError(this.state, error);
    }
  }

  /**
   * Fire off a message without blocking the main loop.
   * Errors are handled via controller events.
   */
  private fireMessage(content: string, images?: Array<{ data: string; mimeType: string }>): void {
    this.clearStatusTimingTicker();
    const files = images?.map(img => ({ data: img.data, mediaType: img.mimeType }));
    this.state.session.sendMessage({ content, files }).catch(error => {
      showSessionError(this.state, error);
    });
  }

  private createUserSignalMessage(
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    id = '',
  ): MastraDBMessage {
    return {
      id,
      role: 'user',
      content: {
        format: 2,
        parts: [
          { type: 'text', text: content },
          ...(images?.map(img => ({ type: 'file' as const, data: img.data, mimeType: img.mimeType })) ?? []),
        ],
      },
      createdAt: new Date(),
    };
  }

  private createUserSignalContent(content: string, images?: Array<{ data: string; mimeType: string }>) {
    return images?.length
      ? [
          { type: 'text' as const, text: content },
          ...images.map(img => ({ type: 'file' as const, data: img.data, mediaType: img.mimeType })),
        ]
      : content;
  }

  private renderOptimisticUserMessage(content: string, images?: Array<{ data: string; mimeType: string }>): string {
    const messageId = `user-${Date.now()}`;
    const isInterjection = this.state.session.stream.isActive();
    addUserMessage(this.state, this.createUserSignalMessage(content, images, messageId), {
      ...(isInterjection ? { label: 'steer' } : {}),
    });
    flushRender(this.state);
    return messageId;
  }

  private removeOptimisticUserMessage(messageId: string): void {
    const component = this.state.messageComponentsById.get(messageId);
    if (!component) return;
    this.state.chatContainer.removeChild(component as never);
    this.state.messageComponentsById.delete(messageId);
    flushRender(this.state);
  }

  private remapOptimisticUserMessage(optimisticMessageId: string, signalId: string): void {
    if (optimisticMessageId === signalId) return;
    const component = this.state.messageComponentsById.get(optimisticMessageId);
    if (!component) return;
    this.state.messageComponentsById.delete(optimisticMessageId);
    this.state.messageComponentsById.set(signalId, component);
  }

  private createPendingNewThread(): Promise<void> | undefined {
    if (this.state.pendingNewThreadCreation) return this.state.pendingNewThreadCreation;
    if (!this.state.pendingNewThread) return undefined;
    this.state.pendingNewThread = false;
    const creation = this.state.session.thread.create().then(
      () => undefined,
      (error: unknown) => {
        this.state.pendingNewThread = true;
        throw error;
      },
    );
    // Later submissions wait for this same creation instead of creating another thread.
    this.state.pendingNewThreadCreation = creation;
    const clear = () => {
      if (this.state.pendingNewThreadCreation === creation) this.state.pendingNewThreadCreation = undefined;
    };
    creation.then(clear, clear);
    return creation;
  }

  private sendOptimisticSignal(
    content: string,
    images: Array<{ data: string; mimeType: string }> | undefined,
    optimisticMessageId: string,
    pendingNewThread: boolean,
  ): void {
    const send = () => {
      this.clearStatusTimingTicker();
      this.state.analytics?.capture('mastracode_prompt_submitted', {
        threadId: this.state.session.thread.getId(),
        resourceId: this.state.session.identity.getResourceId(),
        mode: this.state.session.mode.get(),
        hasImages: Boolean(images?.length),
        isFirstPromptInThread: pendingNewThread,
        pendingNewThread,
      });

      const signal = this.state.session.sendSignal({
        content: this.createUserSignalContent(content, images),
      });
      this.remapOptimisticUserMessage(optimisticMessageId, signal.id);
      signal.accepted.catch((error: unknown) => {
        this.removeOptimisticUserMessage(signal.id);
        showSessionError(this.state, error);
      });
    };

    const pendingThread = this.createPendingNewThread();
    if (!pendingThread) {
      send();
      return;
    }

    pendingThread
      .then(() => {
        if (!this.stopped) send();
      })
      .catch((error: unknown) => {
        this.removeOptimisticUserMessage(optimisticMessageId);
        showSessionError(this.state, error);
      });
  }

  private signalMessage(content: string, images?: Array<{ data: string; mimeType: string }>): void {
    const hasActiveRun = this.state.session.stream.isActive();

    const send = () => {
      this.clearStatusTimingTicker();
      if (hasActiveRun) {
        this.state.pendingApprovalDismiss?.(USER_MESSAGE_APPROVAL_INTERRUPT);
      }

      const signal = this.state.session.sendSignal({
        content: this.createUserSignalContent(content, images),
      });

      if (hasActiveRun) {
        addPendingUserMessage(this.state, signal.id, content, images, { isInterjection: true });
      } else {
        addUserMessage(this.state, this.createUserSignalMessage(content, images, signal.id));
      }

      signal.accepted.catch((error: unknown) => {
        if (hasActiveRun) {
          removePendingUserMessage(this.state, signal.id);
        } else {
          this.removeOptimisticUserMessage(signal.id);
        }
        showSessionError(this.state, error);
      });
    };

    const pendingThread = this.createPendingNewThread();
    if (!pendingThread) {
      send();
      return;
    }

    pendingThread.then(send).catch((error: unknown) => {
      showSessionError(this.state, error);
    });
  }

  private queueFollowUpMessage(text: string): void {
    if (text.startsWith('/')) {
      const messageId = `queued-slash-${Date.now()}-${this.state.pendingSlashCommands.length}`;
      this.state.pendingSlashCommands.push(text);
      this.state.pendingSlashCommandMessageIds.push(messageId);
      addPendingUserMessage(this.state, messageId, text);
      updateStatusLine(this.state);
      return;
    }

    const { content, images } = consumePendingImages(text, this.state.pendingImages);
    this.state.pendingImages = [];

    const files = images?.map(img => ({ data: img.data, mediaType: img.mimeType }));
    // The Agent runtime owns queued-message ordering, including across aborts.
    const queue = () => this.state.session.queueMessage({ content, files });
    const pendingThread = this.createPendingNewThread();
    // Queued slash commands wait until in-flight submissions reach the core queue.
    this.state.pendingQueueSubmissions++;
    (pendingThread ? pendingThread.then(queue) : queue())
      .catch((error: unknown) => {
        showSessionError(this.state, error);
      })
      .finally(() => {
        this.state.pendingQueueSubmissions--;
        // If no run picked the queue back up (e.g. the submission failed), run held slash commands now.
        if (this.state.pendingQueueSubmissions === 0) drainQueuedActionIfIdle(this.getEventContext());
      });
    updateStatusLine(this.state);
    flushRender(this.state);
  }

  /** The thread to suggest resuming on exit, or null while waiting for a new thread. */
  getResumeThreadId(): string | null {
    return this.state.pendingNewThread ? null : this.state.session.thread.getId();
  }

  /**
   * Stop the TUI and clean up.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopCaffeinate();

    // Run SessionEnd hooks (best-effort, don't await)
    const hookMgr = this.state.hookManager;
    if (hookMgr) {
      hookMgr.runSessionEnd().catch(() => {});
    }

    if (this.updateCheckTimer) {
      clearInterval(this.updateCheckTimer);
      this.updateCheckTimer = null;
    }

    this.clearStatusTimingTicker();

    this.state.footerAnimationRenderer?.dispose();
    this.state.footerAnimationRenderer = undefined;

    if (this.cleanupKeyHandlers) {
      this.cleanupKeyHandlers();
      this.cleanupKeyHandlers = undefined;
    }

    // Typed input must not reach the agent once stopped.
    this.state.editor.onSubmit = undefined;
    this.pendingUserInputResolve = undefined;
    this.queuedUserInput = [];

    if (this.cleanupPluginReloadListener) {
      this.cleanupPluginReloadListener();
      this.cleanupPluginReloadListener = undefined;
    }

    if (this.cleanupPluginUpdateListener) {
      this.cleanupPluginUpdateListener();
      this.cleanupPluginUpdateListener = undefined;
    }

    if (this.cleanupPluginErrorListener) {
      this.cleanupPluginErrorListener();
      this.cleanupPluginErrorListener = undefined;
    }

    if (this.cleanupEmbedderNoticeListener) {
      this.cleanupEmbedderNoticeListener();
      this.cleanupEmbedderNoticeListener = undefined;
    }

    if (this.cleanupBackgroundCompletionListener) {
      this.cleanupBackgroundCompletionListener();
      this.cleanupBackgroundCompletionListener = undefined;
    }

    if (this.state.unsubscribe) {
      this.state.unsubscribe();
    }
    this.state.renderScheduler?.dispose();
    this.state.mouseController?.dispose();
    disposeAssistantRenderState(this.state);
    this.state.themeSync?.dispose();
    this.state.themeSync = undefined;
    this.state.ui.stop();
  }

  private async refreshPluginRuntimeState(plugins: LoadedPlugin[]): Promise<void> {
    const activePlugins = plugins.filter(plugin => plugin.status === 'active');
    this.state.session.state.set({
      pluginSkillPaths: activePlugins.flatMap(plugin => plugin.skillPaths ?? []),
      pluginSkillRoots: pluginSkillRootsOf(activePlugins),
      pluginCommandPaths: activePlugins.flatMap(plugin => plugin.commandPaths ?? []),
      pluginInstructions: activePlugins.flatMap(plugin => (plugin.instructions ? [plugin.instructions] : [])),
    });
    await loadCustomSlashCommands(this.state);
    await refreshSkillsAutocomplete(this.state);
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  // Every await below can end with the TUI stopped (Ctrl+C sends SIGINT before the
  // TUI owns the keyboard; a double Ctrl+C works at startup prompts after it). The
  // `stopped` checks keep a stopped TUI from subscribing, taking the terminal back,
  // or starting anything after shutdown has begun.
  private async init(): Promise<void> {
    if (this.state.isInitialized) return;

    // Initialize controller (but don't select thread yet)
    const local = this.state.local;
    if (local) {
      await local.controller.init();
      if (this.stopped) return;
      await local.controller.getMastra()?.startWorkers();
    }
    if (this.stopped) return;

    if (this.state.pluginManager && !this.cleanupPluginReloadListener) {
      this.cleanupPluginReloadListener = this.state.pluginManager.onReload(plugins =>
        this.refreshPluginRuntimeState(plugins).catch(err => {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[plugin runtime refresh] ${msg}\n`);
        }),
      );
    }

    if (this.state.pluginManager && !this.cleanupPluginUpdateListener) {
      this.cleanupPluginUpdateListener = this.state.pluginManager.onGithubPluginsUpdated(pluginNames => {
        if (pluginNames.length === 0) return;
        const label = pluginNames.length === 1 ? 'Plugin' : 'Plugins';
        showInfo(this.state, `${label} updated to the latest version: ${pluginNames.join(', ')}`);
      });
    }

    // Load custom slash commands
    await loadCustomSlashCommands(this.state);
    if (this.stopped) return;

    // Install autocomplete immediately; refresh once the workspace resolves.
    setupAutocomplete(this.state);
    refreshSkillsAutocomplete(this.state).catch(err => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[skill autocomplete refresh] ${msg}\n`);
    });

    // Build UI layout
    buildLayout(this.state, () => this.refreshModelAuthStatus());

    // Setup key handlers
    this.cleanupKeyHandlers = setupKeyHandlers(this.state, {
      stop: () => this.stop(),
      exit: exitCode => this.exit(exitCode),
      doubleCtrlCMs: MastraTUI.DOUBLE_CTRL_C_MS,
    });

    // Start the UI before thread selection so resource-drift prompts can render.
    this.state.ui.start();
    this.state.themeSync = installThemeSync(this.state);

    // Resume the latest unlocked thread for this directory.
    const startupResumeIssue = this.state.options.startNewThread
      ? await startNewThreadOnStartup(this.state)
      : await resumeThreadOnStartup(this.state, this.state.options.resumeThreadId, () => !this.stopped);
    if (this.stopped) return;
    // A --pack startup applies to whatever thread startup selected, including a
    // resumed one — it overrides the thread's sticky pack for this session.
    // Validation happens here, after the resume, because a resumed thread
    // restores its persisted mode: the pack must have a model for that mode.
    // Only a valid pack is persisted as the global default — a rejected pack
    // fails fast instead of silently falling back or changing settings.
    if (this.state.options.initialPackId) {
      const packId = this.state.options.initialPackId;
      const settings = loadSettings();
      const modeId = this.state.session.mode.get();
      if (!resolvePackSelection(settings, packId, modeId)) {
        this.stop();
        process.stderr.write(`Error: Model pack "${packId}" has no model for ${modeId} mode\n`);
        this.exit(1);
        return;
      }
      activateModePackInSettings(settings, packId);
      saveSettings(settings);
      await applyCurrentThreadPack({ state: this.state }, { packId });
      if (this.stopped) return;
    }
    await this.syncThreadActivePackMetadata(undefined, () => !this.stopped);
    if (this.stopped) return;

    // Subscribe to controller events
    subscribeToAgentController(this.state, event => this.handleEvent(event));
    if (this.state.options.backgroundToolsEnabled) {
      this.cleanupBackgroundCompletionListener = this.state.options.backgroundCompletionEvents?.subscribe(event =>
        this.handleBackgroundCompletion(event),
      );
    }
    // Restore escape-as-cancel setting from persisted state
    const escState = this.state.session.state.get() as any;
    if (escState?.escapeAsCancel === false) {
      this.state.editor.escapeEnabled = false;
    }

    // Load OM progress now that we're subscribed (the event during
    // thread selection fired before we were listening).
    // This emits om_status → display_state_changed → updateStatusLine.
    await this.state.local?.controller.loadOMProgress(this.state.local.session);
    if (this.stopped) return;

    // Sync current thread metadata — the thread_changed event from
    // Initial thread setup ran before we subscribed above.
    await syncInitialThreadState(this.state, () => !this.stopped);
    if (this.stopped) return;

    this.state.isInitialized = true;

    // Start MCP connections now that the TUI owns the terminal.
    if (this.state.mcpManager?.hasServers()) {
      this.state.mcpManager
        .initInBackground()
        .then(result => {
          for (const s of result.failed) {
            if (s.needsAuth) {
              showInfo(this.state, `MCP: \u26a0 "${s.name}" needs authentication \u2192 run /mcp to authenticate`);
            } else {
              showInfo(this.state, `MCP: Failed to connect to "${s.name}": ${s.error}`);
            }
          }
          for (const s of result.skipped) {
            showInfo(this.state, `MCP: Skipped "${s.name}": ${s.reason}`);
          }
        })
        .catch(error => {
          showInfo(this.state, `MCP: Initialization failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }

    // Render existing messages
    await this.renderExistingMessagesAndSeedIdleCounter(() => !this.stopped);
    if (this.stopped) return;
    // Render existing tasks if any
    await renderExistingTasks(this.state);
    if (this.stopped) return;

    // The TUI can be stopped (e.g. Ctrl+C) while the thread renders; a stopped TUI
    // must not take plugin errors from the manager or start update checks.
    if (this.stopped) return;

    // Subscribed only once the thread is on screen, which would otherwise clear the
    // notices: errors reported earlier, such as a plugin signal provider failing to
    // start while Mastra Code boots, are held by the manager and handed over here.
    if (this.state.pluginManager && !this.cleanupPluginErrorListener) {
      this.cleanupPluginErrorListener = this.state.pluginManager.onPluginError(event => {
        showError(this.state, event.message);
      });
    }
    // Memory contains embedder failures (and console.warn is silenced), so a missing
    // embedder package is only visible through this notice. Reported once per process.
    if (!this.cleanupEmbedderNoticeListener) {
      this.cleanupEmbedderNoticeListener = onEmbedderPackageMissing(error => {
        showLines(this.state, [theme.fg('warning', `Warning: ${error.message}`)]);
      });
    }

    if (this.shouldShowOnboarding()) {
      await this.showOnboarding();
      if (this.stopped) return;
    }

    if (startupResumeIssue?.kind === 'missing') {
      showError(
        this.state,
        `Thread not found: ${startupResumeIssue.threadId}. Started a new thread; use /threads to pick an existing one.`,
      );
    } else if (startupResumeIssue?.kind === 'locked') {
      showThreadLockPrompt(
        this.buildCommandContext(),
        startupResumeIssue.title,
        startupResumeIssue.ownerPid,
        startupResumeIssue.threadId,
      );
    }

    // Check for updates after first render so network latency never blocks startup.
    void this.checkForUpdate().catch(() => {});

    // Periodically recheck for updates during long-running sessions (passive only)
    this.updateCheckTimer = setInterval(() => {
      void this.checkForUpdate(/* passive */ true);
    }, UPDATE_RECHECK_INTERVAL_MS);
  }

  private async refreshModelAuthStatus(): Promise<void> {
    this.state.modelAuthStatus = await this.state.controller.getCurrentModelAuthStatus(this.state.session);
    updateStatusLine(this.state);
  }

  private updateIdleStatusLine(now = Date.now()): void {
    this.state.idleCounter?.setTimingState(this.state, now);
    requestRender(this.state);
  }

  private updateActiveStatusTiming(now = Date.now()): void {
    this.state.idleCounter?.setTimingState(this.state, now);
    updateStatusLine(this.state);
    requestRender(this.state);
  }

  private startActiveStatusTimingTicker(): void {
    this.clearStatusTimingTicker();
    this.updateActiveStatusTiming();
    this.statusTimingTimer = setInterval(() => {
      if (this.state.agentRunStartedAt === undefined) {
        this.clearStatusTimingTicker(false);
        return;
      }
      this.updateActiveStatusTiming();
    }, 1_000);
  }

  private startIdleStatusTimingTicker(): void {
    this.clearStatusTimingTicker();
    this.updateIdleStatusLine();
    this.statusTimingTimer = setInterval(() => {
      this.updateIdleStatusLine();
    }, 60_000);
  }

  private async renderExistingMessagesAndSeedIdleCounter(isCurrent?: () => boolean): Promise<void> {
    await renderExistingMessages(this.state, isCurrent);
    if (isCurrent && !isCurrent()) return;
    await showSavedPromptSuggestion(this.state);

    if (this.state.session.run.isRunning()) {
      this.clearStatusTimingTicker();
      return;
    }

    if (this.state.lastRenderedMessageAt === undefined) {
      this.clearStatusTimingTicker();
      return;
    }

    this.state.lastAgentRunEndedAt = this.state.lastRenderedMessageAt;
    this.startIdleStatusTimingTicker();
  }

  private clearStatusTimingTicker(clearDisplay = true): void {
    if (this.statusTimingTimer) {
      clearInterval(this.statusTimingTimer);
      this.statusTimingTimer = null;
    }
    if (clearDisplay) {
      this.state.idleCounter?.setTimingState(undefined);
      requestRender(this.state);
    }
  }

  // ===========================================================================
  // Event Handling
  // ===========================================================================

  /** Cached event context – built once, reused for every event. */
  private _ectx: EventHandlerContext | undefined;

  private getEventContext(): EventHandlerContext {
    if (!this._ectx) {
      this._ectx = this.buildEventContext();
    }
    return this._ectx;
  }

  private async handleEvent(event: AgentControllerEvent): Promise<void> {
    if (event.type === 'agent_start') {
      this.clearStatusTimingTicker();
      this.startCaffeinate();
      this.lastStreamError = null;
      this.beginLifecycleRun();
    }

    if (event.type === 'error' && 'error' in event && !event.retryable) {
      // Only capture errors that look like stream/agent failures, not OM or tool errors
      const msg = event.error?.message || String(event.error);
      const isOmError = /observational memory/i.test(msg);
      if (!isOmError) {
        this.lastStreamError = msg;
      }
    }

    try {
      const lifecycleGeneration = getThreadLifecycleGeneration(this.state);
      const lifecycleThreadId =
        event.type === 'thread_created'
          ? event.thread.id
          : event.type === 'thread_changed'
            ? event.threadId
            : undefined;
      const lifecycleIsCurrent = () =>
        lifecycleThreadId === undefined ||
        (getThreadLifecycleGeneration(this.state) === lifecycleGeneration + 1 &&
          this.state.session.thread.getId() === lifecycleThreadId);

      this.fireLifecycleHooksForEvent(event);
      await dispatchEvent(event, this.getEventContext(), this.state);
      this.captureAgentControllerAnalytics(event);

      if (event.type === 'thread_created' && lifecycleIsCurrent()) {
        await this.syncThreadActivePackMetadata(event.thread, lifecycleIsCurrent);
      } else if (event.type === 'thread_changed' && lifecycleIsCurrent()) {
        this.refreshBackgroundActivity();
        await this.syncThreadActivePackMetadata(undefined, lifecycleIsCurrent);
      }

      if (event.type === 'agent_start' && this.state.agentRunStartedAt !== undefined) {
        this.startActiveStatusTimingTicker();
      }

      if (event.type === 'agent_end') {
        const stopReason = event.reason === 'aborted' ? 'aborted' : event.reason === 'error' ? 'error' : 'complete';
        this.startIdleStatusTimingTicker();
        await this.runAgentEndHook(event.reason ?? 'complete');
        await this.runStopHook(stopReason);

        if (event.reason === 'error' && this.lastStreamError) {
          this.emitErrorFeedback(this.lastStreamError);
          this.lastStreamError = null;
        }
      }
    } finally {
      if (event.type === 'agent_end') {
        this.stopCaffeinate();
        this.endLifecycleRun();
      }
    }
  }

  private captureAgentControllerAnalytics(event: AgentControllerEvent): void {
    const analytics = this.state.analytics;
    if (!analytics) {
      return;
    }

    if (event.type === 'thread_created') {
      analytics.capture('mastracode_thread_changed', {
        action: 'created',
        threadId: event.thread.id,
        resourceId: event.thread.resourceId,
        mode: this.state.session.mode.get(),
        hasTitle: Boolean(event.thread.title),
      });
      return;
    }

    if (event.type === 'thread_changed') {
      analytics.capture('mastracode_thread_changed', {
        action: 'switched',
        threadId: event.threadId,
        previousThreadId: event.previousThreadId,
        resourceId: this.state.session.identity.getResourceId(),
        mode: this.state.session.mode.get(),
      });
      return;
    }

    if (event.type === 'model_changed') {
      analytics.capture('mastracode_model_changed', {
        modelId: event.modelId,
        thinkingLevel: event.thinkingLevel,
        mode: this.state.session.mode.get(),
        threadId: this.state.session.thread.getId(),
        resourceId: this.state.session.identity.getResourceId(),
      });
    }
  }

  private emitErrorFeedback(errorMessage: string): void {
    const local = this.state.local;
    if (!local) return;
    const traceId = this.state.session.run.getTraceId() ?? undefined;
    const runId = this.state.session.getCurrentRunId() ?? undefined;
    const threadId = this.state.session.thread.getId() ?? undefined;

    if (!traceId && !runId && !threadId) return;

    const mastra = local.controller.getMastra();
    const observability = mastra?.observability;
    if (!observability?.addFeedback) return;

    const comment = errorMessage.length > 500 ? errorMessage.slice(0, 500) + '…' : errorMessage;

    observability
      .addFeedback({
        traceId,
        correlationContext: { traceId, runId },
        feedback: {
          feedbackType: 'thumbs',
          feedbackSource: 'mastracode',
          feedbackUserId: 'system',
          value: 0,
          comment: `Stream error: ${comment}`,
          metadata: {
            ...(threadId ? { threadId } : {}),
            ...(runId ? { runId } : {}),
            autoGenerated: true,
          },
        },
      })
      .catch(() => {
        // Fire-and-forget — don't let feedback failures affect the TUI
      });
  }

  private startCaffeinate(): void {
    if (!shouldUseCaffeinate() || this.caffeinateProcess) {
      return;
    }

    try {
      const child = spawn('caffeinate', CAFFEINATE_ARGS, {
        stdio: 'ignore',
      });

      child.once('error', () => {
        if (this.caffeinateProcess === child) {
          this.caffeinateProcess = null;
        }
      });

      child.once('exit', () => {
        if (this.caffeinateProcess === child) {
          this.caffeinateProcess = null;
        }
      });

      this.caffeinateProcess = child;
    } catch {
      this.caffeinateProcess = null;
    }
  }

  private stopCaffeinate(): void {
    const child = this.caffeinateProcess;
    if (!child) {
      return;
    }

    this.caffeinateProcess = null;
    child.kill();
  }

  private async buildProviderAccess(): Promise<ProviderAccess> {
    const models = await this.state.controller.listAvailableModels();
    const hasEnv = (provider: string) => models.some(m => m.provider === provider && m.hasApiKey);
    const accessLevel = (storageProviderId: string): ProviderAccessLevel => {
      const cred = this.state.authStorage?.get(storageProviderId);
      if (cred?.type === 'oauth') return 'oauth';
      if (cred?.type === 'api_key' && cred.key.trim().length > 0) return 'apikey';
      return false;
    };
    const access: ProviderAccess = {
      anthropic: accessLevel('anthropic'),
      openai: accessLevel('openai-codex'),
      cerebras: hasEnv('cerebras') ? ('apikey' as const) : false,
      google: hasEnv('google') ? ('apikey' as const) : false,
      deepseek: hasEnv('deepseek') ? ('apikey' as const) : false,
      'github-copilot': accessLevel('github-copilot'),
    };
    // Gateway covers all providers
    const mgKey =
      this.state.authStorage?.getStoredApiKey(MASTRA_GATEWAY_PROVIDER) ?? process.env['MASTRA_GATEWAY_API_KEY'];
    if (mgKey) {
      if (!access.anthropic) access.anthropic = 'apikey';
      if (!access.openai) access.openai = 'apikey';
    }
    // Include all other providers that have API keys configured
    const seen = new Set(Object.keys(access));
    for (const m of models) {
      if (!seen.has(m.provider) && m.hasApiKey) {
        access[m.provider] = 'apikey';
        seen.add(m.provider);
      }
    }
    return access;
  }

  private async syncThreadActivePackMetadata(
    thread?: {
      id: string;
      metadata?: Record<string, unknown>;
    },
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    const settings = loadSettings();
    const currentThreadId = this.state.session.thread.getId();
    if (!isCurrent()) return;
    if (!currentThreadId) {
      if (!this.state.options.initialModelOverride) {
        await applyCurrentThreadPack({ state: this.state }, { packId: settings.models.activeModelPackId });
        if (!isCurrent()) return;
      }
      updateStatusLine(this.state);
      return;
    }
    const ownsUpdate = () => isCurrent() && this.state.session.thread.getId() === currentThreadId;

    const resolvedThread =
      thread?.id === currentThreadId
        ? thread
        : (await this.state.session.thread.list()).find(t => t.id === currentThreadId);
    const packs = listResolvableModePacks(settings);
    const metadata = resolvedThread?.metadata as Record<string, unknown> | undefined;
    if (!ownsUpdate()) return;
    const hasThreadPack = typeof metadata?.[THREAD_ACTIVE_MODEL_PACK_ID_KEY] === 'string';
    const hasPersistedModel = typeof metadata?.currentModelId === 'string' && metadata.currentModelId.length > 0;
    const resolvedPackId =
      (this.state.options.initialModelOverride || hasPersistedModel) && !hasThreadPack
        ? null
        : resolveThreadActiveModelPackId(settings, packs, metadata);
    const fallbackStatus = fallbackStatusFromMetadata(metadata);
    if (!ownsUpdate()) return;
    await applyCurrentThreadPack({ state: this.state }, { packId: resolvedPackId, applyModeDefault: false });
    if (!ownsUpdate()) return;
    this.state.fallbackStatus = fallbackStatus;
    updateStatusLine(this.state);
  }

  private showHookWarnings(event: string, warnings: string[]): void {
    for (const warning of warnings) {
      showInfo(this.state, `[${event}] ${warning}`);
    }
  }

  private beginLifecycleRun(): void {
    const hookMgr = this.state.hookManager;
    if (!hookMgr) return;
    // Reuse a run id set at receipt time (runPermissionHooksForEvent) so the
    // PermissionRequest hook fired before the queued agent_start carries the
    // same id as subsequent hooks in this run.
    if (!hookMgr.getRunId()) {
      hookMgr.setRunId(globalThis.crypto.randomUUID());
    }
    hookMgr.runAgentStart().catch(() => {});
  }

  private fireLifecycleHooksForEvent(event: AgentControllerEvent): void {
    const hookMgr = this.state.hookManager;
    if (!hookMgr) return;
    // PermissionRequest dispatch moved to the receipt-time tap in display.ts
    // (runPermissionHooksForEvent, #20861): firing it here, inside the queued
    // task, starved the hook behind any pending prompt.
    switch (event.type) {
      case 'subagent_start':
        hookMgr
          .runSubagentStart(event.toolCallId, event.agentType, event.task, event.modelId, event.forked)
          .catch(() => {});
        break;
      case 'subagent_end':
        hookMgr
          .runSubagentEnd(event.toolCallId, event.agentType, event.result, event.isError, event.durationMs)
          .catch(() => {});
        break;
    }
  }

  private async runAgentEndHook(reason: 'complete' | 'aborted' | 'error' | 'suspended'): Promise<void> {
    const hookMgr = this.state.hookManager;
    if (!hookMgr) return;
    try {
      const result = await hookMgr.runAgentEnd(reason);
      this.showHookWarnings('AgentEnd', result.warnings);
    } catch (error) {
      showError(this.state, `AgentEnd hook failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  private endLifecycleRun(): void {
    const hookMgr = this.state.hookManager;
    hookMgr?.clearRunId();
  }

  private async runStopHook(stopReason: 'complete' | 'aborted' | 'error'): Promise<void> {
    const hookMgr = this.state.hookManager;
    if (!hookMgr) return;

    try {
      const result = await hookMgr.runStop(undefined, stopReason);
      this.showHookWarnings('Stop', result.warnings);
      if (!result.allowed && result.blockReason) {
        showError(this.state, `Stop hook blocked: ${result.blockReason}`);
      }
    } catch (error) {
      showError(this.state, `Stop hook failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async runUserPromptHook(userInput: string): Promise<boolean> {
    const hookMgr = this.state.hookManager;
    if (!hookMgr) return true;

    try {
      const result = await hookMgr.runUserPromptSubmit(userInput);
      this.showHookWarnings('UserPromptSubmit', result.warnings);

      if (!result.allowed) {
        showError(this.state, result.blockReason || 'Blocked by UserPromptSubmit hook');
        return false;
      }

      return true;
    } catch (error) {
      showError(this.state, `UserPromptSubmit hook failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  // ===========================================================================
  /**
   * Insert a child into the chat container before any follow-up user messages.
   * If no follow-ups are pending, appends to end.
   */
  private addChildBeforeFollowUps(child: Component): void {
    const firstPinned = [
      ...this.state.followUpComponents,
      ...this.state.pendingSignalMessageComponentsById.values(),
    ].find(pinned =>
      this.state.chatContainer.children.includes(('component' in pinned ? pinned.component : pinned) as any),
    );

    if (firstPinned) {
      const component = 'component' in firstPinned ? firstPinned.component : firstPinned;
      const idx = this.state.chatContainer.children.indexOf(component as any);
      if (idx >= 0) {
        insertChatComponentWithBoundarySpacing(this.state.chatContainer, child, idx);
        return;
      }
    }
    insertChatComponentWithBoundarySpacing(this.state.chatContainer, child);
  }

  // ===========================================================================
  // User Input
  // ===========================================================================

  private installUserInputHandler(): void {
    this.state.editor.onSubmit = (text: string) => {
      if (isGoalJudgeInputLocked(this.state)) {
        this.state.editor.setText(text);
        showGoalJudgeInputLockInfo(this.state);
        flushRender(this.state);
        return;
      }

      // A question waiting for free text takes what was typed as its answer. Answers are text only, so images
      // pasted into one are dropped with it instead of carrying over to the next message.
      const question = this.state.activeInlineQuestion;
      if (question?.takesTypedAnswer) {
        if (question.submitTypedAnswer(text)) {
          this.state.editor.setText('');
          this.state.pendingImages = [];
        }
        flushRender(this.state);
        return;
      }

      // Add to history for arrow up/down navigation (skip empty)
      if (text.trim()) {
        this.state.editor.addToHistory(text);
      }
      this.state.editor.setText('');
      this.state.mouseController?.setInputMouseMode(false);

      if (this.state.session.run.isRunning()) {
        if (text.startsWith('/')) {
          // Run slash commands immediately — they are either settings
          // commands (no agent interaction) or agent-facing commands the
          // user explicitly chose to run mid-stream.  Use Ctrl+F to
          // queue instead.
          this.handleSlashCommand(text).catch(error => {
            showError(this.state, error instanceof Error ? error.message : 'Slash command failed');
          });
          return;
        }

        if (text.startsWith('!')) {
          // Shell passthrough runs locally and never touches the agent, so
          // run it immediately instead of steering the active run with it.
          void handleShellPassthrough(this.state, text.slice(1).trim());
          return;
        }

        const { content, images } = consumePendingImages(text, this.state.pendingImages);
        this.state.pendingImages = [];
        if (images?.length) {
          this.state.pendingImages = images;
          this.queueFollowUpMessage(text);
          return;
        }

        this.signalMessage(content);
        return;
      }

      const pending = this.pendingUserInputResolve;
      if (!pending) {
        // The loop is busy elsewhere; hand the text over on its next turn.
        this.queuedUserInput.push(text);
        return;
      }
      this.pendingUserInputResolve = undefined;
      pending(text);
    };
  }

  private getUserInput(): Promise<string> {
    const queued = this.queuedUserInput.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise(resolve => {
      this.pendingUserInputResolve = resolve;
      if (!this.state.editor.onSubmit) this.installUserInputHandler();
    });
  }

  /**
   * Get the workspace, preferring controller-owned workspace over the direct option.
   */
  private getResolvedWorkspace(): Workspace | undefined {
    return this.state.local?.controller.getWorkspace() ?? this.state.workspace;
  }

  // ===========================================================================
  // Observational Memory Settings
  // ===========================================================================

  // ===========================================================================
  // Login Selector
  // ===========================================================================

  // ===========================================================================
  // Slash Commands
  // ===========================================================================

  private buildCommandContext(): SlashCommandContext {
    return {
      state: this.state,
      controller: this.state.controller,
      session: this.state.session,
      hookManager: this.state.hookManager,
      mcpManager: this.state.mcpManager,
      pluginManager: this.state.pluginManager,
      analytics: this.state.analytics,
      authStorage: this.state.authStorage,
      processMemoryDiagnostics: this.state.options.processMemoryDiagnostics,
      knowledgeInspector: this.state.options.knowledgeInspector,
      knowledgeInspectorUnavailableReason: this.state.options.knowledgeInspectorUnavailableReason,
      threadScheduler: this.state.options.threadScheduler,
      customSlashCommands: this.state.customSlashCommands,
      showInfo: msg => showInfo(this.state, msg),
      showError: msg => showError(this.state, msg),
      updateStatusLine: () => updateStatusLine(this.state),
      stop: () => this.stop(),
      exit: exitCode => this.exit(exitCode),
      getResolvedWorkspace: () => this.getResolvedWorkspace(),
      addUserMessage: msg => addUserMessage(this.state, msg),
      renderExistingMessages: () => this.renderExistingMessagesAndSeedIdleCounter(),
      showOnboarding: () => this.showOnboarding(),
    };
  }

  private buildEventContext(): EventHandlerContext {
    return {
      state: this.state,
      showInfo: msg => showInfo(this.state, msg),
      showError: msg => showError(this.state, msg),
      showFormattedError: event => showFormattedError(this.state, event),
      updateStatusLine: () => updateStatusLine(this.state),
      notify: (reason, message) => notify(this.state, reason, message),
      analytics: this.state.analytics,
      handleSlashCommand: input => this.handleSlashCommand(input),
      addUserMessage: msg => addUserMessage(this.state, msg),
      addChildBeforeFollowUps: child => this.addChildBeforeFollowUps(child),
      fireMessage: (content, images) => this.fireMessage(content, images),
      setGoal: (objective, cancelMessage) =>
        setGoalWithDefaults(this.buildCommandContext(), objective, cancelMessage, { useSessionModelAsJudge: true }),
      sendGoalReminder: (goal, options) => sendGoalReminder(this.buildCommandContext(), goal, options),
      queueFollowUpMessage: content => this.queueFollowUpMessage(content),
      renderExistingMessages: isCurrent => this.renderExistingMessagesAndSeedIdleCounter(isCurrent),
      renderClearedTasksInline: (clearedTasks, insertIndex) =>
        renderClearedTasksInline(this.state, clearedTasks, insertIndex),
      renderCompletedTasksInline: (completedTasks, insertIndex) =>
        renderCompletedTasksInline(this.state, completedTasks, insertIndex),
      renderTaskDeltaInline: (previousTasks, nextTasks, insertIndex) =>
        renderTaskDeltaInline(this.state, previousTasks, nextTasks, insertIndex),
      refreshModelAuthStatus: () => this.refreshModelAuthStatus(),
    };
  }

  private async handleSlashCommand(input: string): Promise<boolean> {
    const dispatch = () => dispatchSlashCommand(input, this.state, () => this.buildCommandContext());
    const menu = menuCommandName(input);
    return menu ? this.state.promptSlot.runMenuCommand(menu, dispatch) : dispatch();
  }

  // ===========================================================================
  // Login (used by onboarding)
  // ===========================================================================

  async performLogin(providerId: string): Promise<void> {
    const provider = getOAuthProviders().find(p => p.id === providerId);
    const providerName = provider?.name || providerId;

    if (!this.state.authStorage) {
      showError(this.state, 'Auth storage not configured');
      return;
    }

    const authMode = await promptAuthMode(this.state.ui, providerName, provider?.authModes);
    if (authMode === null) {
      // User cancelled at the mode-selection step.
      return;
    }
    if (this.stopped) return;

    return new Promise(resolve => {
      const dialog = new LoginDialogComponent(this.state.ui, providerId, (success, message) => {
        this.state.ui.hideOverlay();
        if (success) {
          showInfo(this.state, `Successfully logged in to ${providerName}`);
        } else if (message) {
          showInfo(this.state, message);
        }
        resolve();
      });

      showModalOverlay(this.state.ui, dialog, { widthPercent: 0.8, maxHeight: '60%' });
      dialog.focused = true;

      this.state
        .authStorage!.login(providerId, {
          onAuth: (info: { url: string; instructions?: string }) => {
            dialog.showAuth(info.url, info.instructions);
          },
          onPrompt: async (prompt: { message: string; placeholder?: string }) => {
            return dialog.showPrompt(prompt.message, prompt.placeholder);
          },
          onProgress: (message: string) => {
            dialog.showProgress(message);
          },
          signal: dialog.signal,
          authMode,
        })
        .then(async () => {
          this.state.ui.hideOverlay();

          const { PROVIDER_DEFAULT_MODELS } = await import('@mastra/code-sdk/auth/storage');
          if (this.stopped) {
            resolve();
            return;
          }
          const defaultModel = PROVIDER_DEFAULT_MODELS[providerId as keyof typeof PROVIDER_DEFAULT_MODELS];
          if (defaultModel) {
            await this.state.session.model.switch(defaultModel);
            showInfo(this.state, `Logged in to ${providerName} - switched to ${defaultModel}`);
          } else {
            showInfo(this.state, `Successfully logged in to ${providerName}`);
          }

          resolve();
        })
        .catch((error: Error) => {
          this.state.ui.hideOverlay();
          if (error.message !== 'Login cancelled') {
            showError(this.state, `Failed to login: ${error.message}`);
          }
          resolve();
        });
    });
  }

  // ===========================================================================
  // Onboarding
  // ===========================================================================

  async showOnboarding(): Promise<void> {
    const allProviders = getOAuthProviders();
    const authProviders = allProviders.map(p => ({
      label: p.name,
      value: p.id,
      loggedIn: this.state.authStorage?.isLoggedIn(p.id) ?? false,
    }));

    const access = await this.buildProviderAccess();
    if (this.stopped) return;
    const hasProviderAccess = Object.values(access).some(Boolean);

    const savedSettings = loadSettings();
    const modePacks = getAvailableModePacks(access, savedSettings.customModelPacks);

    let prevModePackId = savedSettings.onboarding.modePackId;
    if (prevModePackId === 'custom' && savedSettings.models.activeModelPackId?.startsWith('custom:')) {
      prevModePackId = savedSettings.models.activeModelPackId;
    }
    const previous = savedSettings.onboarding.completedAt
      ? {
          modePackId: prevModePackId,
          yolo: savedSettings.preferences.yolo,
        }
      : undefined;

    return new Promise<void>(resolve => {
      const component = new OnboardingInlineComponent({
        tui: this.state.ui,
        authProviders,
        modePacks,
        hasProviderAccess,
        previous,
        onComplete: async (result: OnboardingResult) => {
          this.state.activeOnboarding = undefined;
          this.state.ui.hideOverlay();
          await this.applyOnboardingResult(result);
          resolve();
        },
        onCancel: () => {
          this.state.activeOnboarding = undefined;
          this.state.ui.hideOverlay();
          const settings = loadSettings();
          if (!settings.onboarding.completedAt) {
            settings.onboarding.skippedAt = new Date().toISOString();
            settings.onboarding.version = ONBOARDING_VERSION;
            saveSettings(settings);
          }
          resolve();
        },
        onLogin: (providerId: string, done: () => void) => {
          this.performLogin(providerId).then(async () => {
            try {
              if (this.stopped) return;
              const updatedAccess = await this.buildProviderAccess();
              const updatedHasAccess = Object.values(updatedAccess).some(Boolean);
              component.updateModePacks(getAvailableModePacks(updatedAccess, savedSettings.customModelPacks));
              component.updateHasProviderAccess(updatedHasAccess);
            } catch (err) {
              console.error('Failed to refresh provider access after login:', err);
            } finally {
              done();
            }
          });
        },
        onSelectModel: async (title: string, modeColor?: string): Promise<string | undefined> => {
          const availableModels = withFastEntries(await this.state.controller.listAvailableModels(), {
            authStorage: this.state.authStorage,
            factory: this.state.factory,
          });
          if (this.stopped || availableModels.length === 0) return undefined;

          return new Promise<string | undefined>(resolveModel => {
            const selector = new ModelSelectorComponent({
              tui: this.state.ui,
              models: availableModels,
              currentModelId: undefined,
              title,
              onSelect: async (model: ModelItem) => {
                this.state.ui.hideOverlay();
                await promptForApiKeyIfNeeded(this.state.ui, model, this.state.authStorage);
                resolveModel(model.id);
              },
              onCancel: () => {
                this.state.ui.hideOverlay();
                resolveModel(undefined);
              },
            });

            showModalOverlay(this.state.ui, selector, { maxHeight: '75%' });
            selector.focused = true;
          });
        },
      });

      this.state.activeOnboarding = component;
      // Setup takes over the whole terminal (the component centers itself and fills every row).
      showModalOverlay(this.state.ui, component, {
        fullscreen: true,
        widthPercent: 1,
        maxWidth: 10_000,
        maxHeight: '100%',
        minHeightPercent: 1,
      });
      component.focused = true;
    });
  }

  private async applyOnboardingResult(result: OnboardingResult): Promise<void> {
    const modePack = result.modePack;
    const modes = this.state.controller.listModes();

    try {
      await this.state.session.state.set({ yolo: result.yolo });
    } catch (error) {
      // Turning Auto-approve off can fail to save; finish onboarding and say so.
      showError(this.state, error instanceof Error ? error.message : String(error));
    }
    if (this.stopped) return;

    const settings = loadSettings();
    settings.onboarding.completedAt = new Date().toISOString();
    settings.onboarding.skippedAt = null;
    settings.onboarding.version = ONBOARDING_VERSION;

    const modeDefaults: Record<string, string> = {};
    for (const mode of modes) {
      const modelId = (modePack.models as Record<string, string>)[mode.id];
      if (modelId) modeDefaults[mode.id] = modelId;
    }

    let activeModePackId = settings.models.activeModelPackId;
    const hasCompleteModePack = modes.every(mode => Boolean(modeDefaults[mode.id]));
    if (hasCompleteModePack) {
      activeModePackId = modePack.id;
      if (modePack.id === 'custom' || modePack.id.startsWith('custom:')) {
        const customName =
          modePack.id === 'custom'
            ? modePack.name?.trim() || 'Custom'
            : modePack.id.slice('custom:'.length) || 'Custom';
        activeModePackId = `custom:${customName}`;
        const entry = { name: customName, models: modeDefaults, createdAt: new Date().toISOString() };
        const idx = settings.customModelPacks.findIndex(p => p.name === customName);
        if (idx >= 0) {
          settings.customModelPacks[idx] = entry;
        } else {
          settings.customModelPacks.push(entry);
        }
        settings.models.modeDefaults = modeDefaults;
      } else {
        settings.models.modeDefaults = {};
      }

      settings.onboarding.modePackId = activeModePackId;
      settings.models.activeModelPackId = activeModePackId;
    }

    settings.preferences.yolo = result.yolo;

    // Clear any manual subagent overrides so they derive from the active pack
    settings.models.subagentModels = {};

    saveSettings(settings);
    await applyCurrentThreadPack({ state: this.state }, { packId: activeModePackId });
    if (this.stopped) return;
    await this.state.session.thread.setSetting({ key: THREAD_FALLBACK_STATUS_KEY, value: undefined });
    if (this.stopped) return;
    this.state.fallbackStatus = undefined;

    updateStatusLine(this.state);
    await this.refreshModelAuthStatus();
  }

  private shouldShowOnboarding(): boolean {
    const settings = loadSettings();
    const ob = settings.onboarding;
    if (ob.completedAt || ob.skippedAt) {
      return ob.version < ONBOARDING_VERSION;
    }
    return true;
  }

  // ===========================================================================
  // Auto-Update
  // ===========================================================================

  /**
   * Check npm for a newer version and prompt the user to update.
   * - If the user previously dismissed this version, show a passive note instead.
   * - If the fetch fails or we're already up-to-date, silently return.
   * @param passive When true, only show an info message (used for periodic rechecks).
   */
  private async checkForUpdate(passive = false): Promise<void> {
    if (process.env.MASTRACODE_DISABLE_UPDATE_CHECK === '1') return;

    const currentVersion = this.state.options.version;
    if (!currentVersion) return;

    const latestVersion = await fetchLatestVersion();
    if (!latestVersion || !isNewerVersion(currentVersion, latestVersion)) return;

    // Passive mode or previously dismissed — show info message only once
    if (passive) {
      if (!this.hasShownUpdateBanner) {
        this.hasShownUpdateBanner = true;
        showInfo(
          this.state,
          `Update available: v${latestVersion} (current: v${currentVersion}). Run /update to update.`,
        );
      }
      return;
    }

    const settings = loadSettings();

    // User previously dismissed this exact version — show passive banner note only once
    if (settings.updateDismissedVersion && !isNewerVersion(settings.updateDismissedVersion, latestVersion)) {
      if (!this.hasShownUpdateBanner) {
        this.hasShownUpdateBanner = true;
        showInfo(
          this.state,
          `Update available: v${latestVersion} (current: v${currentVersion}). Run /update to update.`,
        );
      }
      return;
    }

    const pm = await detectPackageManager();
    const [plan, changelog] = await Promise.all([planUpdate(pm, latestVersion), fetchChangelog(latestVersion)]);

    // Prompt the user (and mark banner as shown so periodic checks don't repeat it)
    this.hasShownUpdateBanner = true;
    await this.showUpdatePrompt(currentVersion, latestVersion, pm, changelog, plan);
  }

  /**
   * Offer the update inline in the chat, or show the command to run when it
   * can't be installed for the user.
   */
  private async showUpdatePrompt(
    currentVersion: string,
    latestVersion: string,
    pm: Awaited<ReturnType<typeof detectPackageManager>>,
    changelog: string | null,
    plan: UpdatePlan,
  ): Promise<void> {
    await offerUpdate(
      { state: this.state, stop: () => this.stop(), exit: code => this.exit(code) },
      { currentVersion, latestVersion, pm, changelog, plan },
      { startup: true },
    );
  }
}
