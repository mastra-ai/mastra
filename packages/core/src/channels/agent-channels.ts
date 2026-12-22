import { createHash } from 'node:crypto';
import type {
  Chat,
  ActionEvent,
  Adapter,
  Attachment,
  Author,
  CardElement,
  ChatConfig,
  Message,
  StateAdapter,
  Thread,
} from 'chat';
import { z } from 'zod';

import type { Agent, AgentRunToolCall } from '../agent/agent';
import type { MastraDBMessage } from '../agent/message-list';
import type { MastraProviderMetadata } from '../agent/message-list/state/types';
import { EXPECTED_SUSPENSION } from '../agent/resume-expectation';
import type { ExpectedSuspension } from '../agent/resume-expectation';
import { createSignal } from '../agent/signals';
import type { AgentSignalContents, AgentSignalInput } from '../agent/signals';
import { InMemoryServerCache } from '../cache/inmemory';
import { MastraError } from '../error';
import { getErrorFromUnknown } from '../error/utils';
import { NoopLeaseProvider, resolveLeaseProvider } from '../events/pubsub';
import { RegisteredLogger } from '../logger/constants';
import type { IMastraLogger } from '../logger/logger';
import type { Mastra } from '../mastra';
import type { MastraMemory } from '../memory/memory';
import { parseMemoryRequestContext } from '../memory/types';
import type { StorageThreadType } from '../memory/types';
import type {
  InputProcessor,
  InputProcessorOrWorkflow,
  OutputProcessor,
  OutputProcessorOrWorkflow,
} from '../processors';
import { isProcessorWorkflow } from '../processors';
import { RequestContext } from '../request-context';
import type { ApiRoute } from '../server/types';
import type { AgentChunkType } from '../stream/types';
import { createTool } from '../tools/tool';
import { WORKSPACE_TOOLS } from '../workspace/constants';
import { CompositeFilesystem } from '../workspace/filesystem/composite-filesystem';
import type { WorkspaceFilesystem } from '../workspace/filesystem/filesystem';
import { resolveToolConfig } from '../workspace/tools/tools';

import { markChannelRunContext } from './channel-run';
import { getChatModule } from './chat-lazy';
import { createChatLogger } from './chat-logger';
import { createChannelToolScope } from './chat-tools';
import type { ChannelToolScope, ChannelToolsSettings } from './chat-tools';
import { resolveSlackTopLevelThreadId } from './compat/slack';

import { ChannelSessionRejectedError } from './errors';
import {
  CONTINUE_RUN_ACTION_ID,
  CONTINUE_RUN_MESSAGE,
  formatArgsSummary,
  formatToolApproved,
  formatToolDenied,
  offersToolResume,
  parseToolResumeActionId,
  postedApprovalTool,
  stripToolPrefix,
  TOOL_RESUME_ACTION_PREFIX,
  withoutButtons,
} from './formatting';
import { ChatChannelGenerativeUIProcessor, GENERATIVE_UI_PROCESSOR_ID, RENDER_CARD_TOOL_NAME } from './generative-ui';
import {
  buildInlineMediaCheck,
  extractUrls,
  findInlineLinkRule,
  headContentType,
  isTextMimeType,
  normalizeInlineLinks,
} from './inline-media';
import type { InlineLinkRule } from './inline-media';
import { ChatChannelOutputProcessor, CHAT_CHANNEL_RENDER_CONTEXT_KEY, isUsableRenderContext } from './output-processor';
import type { ChannelRunRenderContext, ChatChannelRenderContext } from './output-processor';
import { ChatChannelProcessor } from './processor';
import { ChannelReplyModeProcessor, channelReplyTypingStatus, threadLinkOptions } from './reply-mode';
import { ChannelReplyStreamProcessor, REPLY_TOOL_NAME } from './reply-tool';
import { MastraStateAdapter } from './state-adapter';
import { channelCardOf, extractErrorMessage } from './stream-helpers';
import type { PendingApprovalRecord } from './stream-helpers';
import {
  collectThreadHistory,
  formatLegacyHistoryBlock,
  formatOmittedCount,
  formatOmittedMarker,
  messageText,
} from './thread-history';
import type { ThreadHistoryLogContext, ThreadHistoryWindow } from './thread-history';
import { ChannelThreadLinkProcessor, markNewChannelThread } from './thread-link-processor';
import { resolveChannelRenderContext } from './thread-lookup';
import type {
  ChannelAdapterConfig,
  ChannelConfig,
  ChannelContext,
  ChannelHandlerConfig,
  ChannelHandlerContext,
  ChannelHandlers,
  PostableMessage,
  ResolveDispatchAgent,
  ResolveResourceId,
  ResolveThreadId,
  StreamingConfig,
  ToolDisplay,
  ToolDisplayFn,
} from './types';
import { defaultTypingStatus } from './typing-status';
import type { TypingStatusContext, TypingStatusFn } from './typing-status';
import { resolveWaitUntil } from './wait-until';

/** Structured fields for {@link AgentChannels.log}. */
export interface ChannelLogContext {
  /** Prefixes the message as `[platform]`. */
  platform?: string;
  /** `Error` instances are normalized with `getErrorFromUnknown` so they serialize. */
  error?: unknown;
  [key: string]: unknown;
}

type ChannelAgent = Pick<
  Agent<any, any, any, any>,
  | 'id'
  | 'getMastraInstance'
  | 'sendMessage'
  | 'sendToolApproval'
  | 'resumeStream'
  | 'listSuspendedRuns'
  | 'getMemory'
  | 'getWorkspace'
>;

/** Messages read per page when recovering a pending approval from Memory. */
const APPROVAL_LOOKUP_PAGE_SIZE = 50;
/** Most approval lookup results kept per AgentChannels instance. */
const APPROVAL_LOOKUP_CACHE_SIZE = 1000;
/**
 * How long a lookup that found no approval for a card is trusted. Short, so an
 * approval persisted by another instance after the first click is still picked
 * up, while repeat clicks on an unknown card read history at most once per window.
 */
const APPROVAL_LOOKUP_MISSING_TTL_MS = 60_000;
/**
 * How long a pending or answered lookup is trusted. Another instance may answer
 * a pending approval meanwhile; the next resume then fails as stale and marks
 * the card answered, so this only bounds how long that state is reused.
 */
const APPROVAL_LOOKUP_TTL_MS = 10 * 60_000;

/**
 * Resume errors meaning the card's approval can no longer be applied: the run
 * finished, was aborted, or no longer waits on this tool call. Workflow-backed
 * resumes report a missing run as a plain `No snapshot found` error instead.
 */
const ANSWERED_RESUME_ERROR_IDS = new Set([
  'AGENT_RESUME_NO_SNAPSHOT_FOUND',
  'AGENT_RESUME_ABORTED_RUN',
  'AGENT_RESUME_TOOL_CALL_NOT_SUSPENDED',
  'AGENT_RESUME_RUN_FINISHED',
  'AGENT_RESUME_RUN_NOT_SUSPENDED',
  // `sendToolApproval` found no run in the thread still waiting on this tool call.
  'AGENT_SEND_TOOL_APPROVAL_NO_ACTIVE_THREAD_RUN',
  'AGENT_SEND_STREAM_RESUME_NO_SUSPENDED_THREAD_RUN',
]);
/** Run statuses a durable `AGENT_RESUME_RUN_NOT_SUSPENDED` reports while another resume is still running it. */
const RESUMING_RUN_STATUSES = new Set(['running', 'pending']);

/** How a failed approval resume should be treated. */
const classifyResumeError = (err: unknown): 'answered' | 'in-progress' | 'moved-on' | undefined => {
  if (err instanceof MastraError) {
    // The tool call is paused on another card than the one clicked.
    if (err.id === 'AGENT_RESUME_SUSPENSION_CHANGED') return 'moved-on';
    // A not-suspended error that only timed out waiting for the suspension to
    // persist leaves the card answerable, so it takes the normal error path.
    if (err.details?.timedOut === true) return undefined;
    // Another click (here or on another instance) is resuming the run right now.
    if (
      err.id === 'AGENT_RESUME_ALREADY_CLAIMED' ||
      (err.id === 'AGENT_RESUME_RUN_NOT_SUSPENDED' && RESUMING_RUN_STATUSES.has(String(err.details?.status)))
    ) {
      return 'in-progress';
    }
    if (ANSWERED_RESUME_ERROR_IDS.has(err.id)) return 'answered';
  }
  return err instanceof Error && err.message.includes('No snapshot found') ? 'answered' : undefined;
};

/** The persisted pending-approval entry an agent stores on its assistant message. */
/** A tool call's arguments as stored, or none when they aren't an object. */
const storedToolArgsSchema = z.record(z.string(), z.unknown());

type PersistedPendingApproval = {
  toolCallId: string;
  runId: string;
  parentRunId?: string;
  toolName: string;
  args: Record<string, unknown>;
  /** A paused tool's suspend payload (`suspendedTools` entries only). */
  suspendPayload?: unknown;
};

/** What the Memory fallback found for an approval click. */
type ApprovalLookupResult =
  | {
      status: 'pending';
      runId: string;
      toolName: string;
      args: Record<string, unknown>;
      /** Platform user ids that spoke in the user turn that led to the approval. */
      authors: string[];
      /** The card a paused tool shows now, from its latest suspend payload. */
      card?: CardElement;
      /** A message in that turn names no author, so `authors` may be missing who asked. */
      unattributed: boolean;
    }
  | { status: 'answered' }
  | { status: 'missing' };

type CachedApprovalLookup = {
  result: ApprovalLookupResult;
  expiresAt: number;
};

/** Identifies one approval card: tool call ids alone can repeat across threads and runs. */
type ApprovalCardKey = { threadId: string; messageId: string; toolCallId: string };

const approvalCardKey = ({ threadId, messageId, toolCallId }: ApprovalCardKey) =>
  JSON.stringify([threadId, messageId, toolCallId]);

/** Key of a paused tool's card, kept apart from approval cards in the lookup cache. */
const suspendedCardKey = (card: ApprovalCardKey, pause: string) => `suspended:${pause}:${approvalCardKey(card)}`;

/** The identity fields of a Chat SDK author that `getChannelRun` exposes. */
const channelActor = (author: Author | undefined): ChannelRunRenderContext['actor'] =>
  author?.userId
    ? {
        userId: author.userId,
        ...(author.userName ? { userName: author.userName } : {}),
        ...(author.fullName ? { fullName: author.fullName } : {}),
      }
    : undefined;

/** Platforms whose chat-SDK adapters render interactive approval buttons. */
const APPROVAL_BUTTON_PLATFORMS = new Set(['slack', 'discord', 'teams', 'gchat', 'google-chat', 'telegram']);

/** Size cap for text attachments decoded into the agent's prompt. */
const MAX_TEXT_ATTACHMENT_BYTES = 128 * 1024;

/** Text and binary attachments larger than this are not downloaded or saved. */
const MAX_ATTACHMENT_DOWNLOAD_BYTES = 10 * 1024 * 1024;

/** Default total for attachments stored under `channel-attachments/` in a workspace. */
const DEFAULT_MAX_ATTACHMENT_STORAGE_BYTES = 100 * 1024 * 1024;
const ATTACHMENT_DIR = 'channel-attachments';

/**
 * Manages a single Chat SDK instance for an agent, wiring all adapters
 * to the Mastra pipeline (thread mapping → agent.stream → thread.post).
 *
 * One AgentChannels = one bot identity across multiple platforms.
 *
 * @internal Created automatically by the Agent when `channels` config is provided.
 */
export class AgentChannels {
  readonly adapters: Record<string, Adapter>;
  private chat: Chat | null = null;
  /** Stored initialization promise so webhook handlers can await readiness on serverless cold starts. */
  private initPromise: Promise<void> | null = null;
  private agent!: ChannelAgent;
  private dispatchAgent?: ChannelAgent;
  private logger?: IMastraLogger;
  private customState: StateAdapter | undefined;
  private stateAdapter!: StateAdapter;
  private userName: string;
  /** Normalized per-adapter configs (gateway flags, hooks, etc.). */
  private adapterConfigs: Record<string, ChannelAdapterConfig>;
  /** Handler overrides from config. */
  private handlerOverrides: ChannelHandlers;
  /** Additional Chat SDK options. */
  private chatOptions: Omit<ChatConfig, 'adapters' | 'state' | 'userName'>;
  /** Thread context config for fetching prior messages. */
  private threadContext: { maxMessages?: number };
  /** Determines whether a mime type should be sent inline to the model. */
  private shouldInline: (mimeType: string) => boolean;
  /** Inline-link rules for promoting URLs in message text to file parts. */
  private inlineLinkRules: InlineLinkRule[] | undefined;
  /** Total bytes of attachments that may be stored under `channel-attachments/`. */
  private maxAttachmentStorageBytes: number;
  /** Whether channel tools (reactions, etc.) are enabled. */
  private toolsEnabled: boolean;
  /** Optional hook to resolve the memory resourceId (owner) for newly-created channel threads. */
  private resolveResourceId: ResolveResourceId | undefined;
  /** Memoized bot display name lookups, keyed by platform. */
  private botDisplayNames = new Map<string, Promise<string | undefined>>();
  /** Optional hook to resolve the internal thread id for newly-created channel threads. */
  private resolveThreadId: ResolveThreadId | undefined;
  /** Optional hook to pick the execution target per mapped thread. */
  protected resolveDispatchAgent: ResolveDispatchAgent | undefined;
  /** Errors thrown by `resolveDispatchAgent`, so approval handling never reads them as a resume outcome. */
  private dispatchAgentHookErrors = new WeakSet<object>();
  /**
   * The original `ChannelConfig` passed to the constructor.
   *
   * Useful for rebuilding `AgentChannels` while preserving existing adapters/handlers,
   * e.g. when a `ChannelProvider` wants to inject its own adapter without clobbering
   * adapters configured by the agent author:
   *
   * @example
   * ```ts
   * const existing = agent.getChannels();
   * const next = new AgentChannels({
   *   ...existing?.channelConfig,
   *   adapters: { ...existing?.channelConfig.adapters, slack: slackAdapter },
   * });
   * agent.setChannels(next);
   * ```
   */
  public readonly channelConfig: ChannelConfig;
  /** Channel tool names whose effects are already visible on the platform (skip rendering cards). */
  private channelToolNames!: Set<string>;
  /** Platforms whose routes are managed externally (e.g., by SlackProvider). */
  private externallyManagedPlatforms: Set<string> = new Set();
  /**
   * Tool-approval cards that have been posted and are awaiting user action. When the user
   * clicks approve/decline, the `onAction` handler looks up the card's `messageId` and
   * tool metadata here so it can edit the card in place and resume the run with the right
   * context. Entries are removed after the resume completes.
   */
  private pendingApprovalCards = new Map<string, PendingApprovalRecord>();
  /**
   * Approval state per card (thread, card message, toolCallId). A click that
   * misses `pendingApprovalCards` may have to read the whole thread, so the
   * result is kept: repeat clicks (including rejected ones from other users)
   * reuse it with no storage read. Cards whose resume fails because the run was
   * already answered are marked here too. Bounded by `APPROVAL_LOOKUP_CACHE_SIZE`;
   * entries expire per the `APPROVAL_LOOKUP_*_TTL_MS` constants.
   */
  private approvalLookups = new Map<string, CachedApprovalLookup>();
  /**
   * Cards a click is answering right now: from its card edit until its resume
   * is dispatched. Another click on the same card meanwhile is ignored, so it
   * cannot overwrite the card with a decision core is about to refuse.
   */
  private approvalsInFlight = new Set<string>();
  /** Lookups in progress, so concurrent clicks on one card share one read. */
  private approvalLookupsInFlight = new Map<string, Promise<ApprovalLookupResult>>();

  /**
   * Platforms we've already warned about for misconfigured `toolDisplay` (e.g.
   * `'timeline'` without `streaming: true`). Keeps log output to one warn per
   * platform per AgentChannels instance.
   */
  private warnedToolDisplayFallback = new Set<string>();

  constructor(config: ChannelConfig) {
    // Normalize: extract adapters and per-adapter configs
    const adapters: Record<string, Adapter> = {};
    const adapterConfigs: Record<string, ChannelAdapterConfig> = {};

    for (const [name, value] of Object.entries(config.adapters)) {
      if (value && typeof value === 'object' && 'adapter' in value) {
        const cfg = value as ChannelAdapterConfig;
        adapters[name] = cfg.adapter;
        adapterConfigs[name] = cfg.replyMode ? withReplyModeDefaults(cfg) : cfg;
      } else {
        adapters[name] = value as Adapter;
        adapterConfigs[name] = { adapter: value as Adapter };
      }
    }

    this.adapters = adapters;
    this.adapterConfigs = adapterConfigs;
    this.handlerOverrides = config.handlers ?? {};
    this.customState = config.state;
    this.userName = config.userName ?? 'Mastra';
    this.chatOptions = config.chatOptions ?? {};
    this.threadContext = config.threadContext ?? {};
    this.shouldInline = buildInlineMediaCheck(config.inlineMedia);
    this.inlineLinkRules = normalizeInlineLinks(config.inlineLinks);
    this.maxAttachmentStorageBytes = config.maxAttachmentStorageBytes ?? DEFAULT_MAX_ATTACHMENT_STORAGE_BYTES;
    this.toolsEnabled = config.tools !== false;
    this.resolveResourceId = config.resolveResourceId;
    this.resolveThreadId = config.resolveThreadId;
    this.resolveDispatchAgent = config.dispatchAgent;
    this.channelConfig = config;
    this.channelToolNames = new Set(Object.keys(this.getTools()));
    // The card itself is the output; a tool card for the call would duplicate it.
    if (this.generativeUIEnabled) this.channelToolNames.add(RENDER_CARD_TOOL_NAME);
    // Its post is the reply; a tool card for the call would duplicate it.
    if (this.replyModeEnabled) this.channelToolNames.add(REPLY_TOOL_NAME);
  }

  /**
   * Bind the owning agent used for webhook paths and stored-thread ownership.
   * Called by Agent construction and setChannels; changing the owner resets dispatch.
   * Durable wrappers set a separate dispatch target without changing ownership.
   * @internal
   */
  __setAgent(agent: ChannelAgent): void {
    if (this.agent !== agent) this.dispatchAgent = undefined;
    this.agent = agent;
  }

  /** Set the execution target without changing channel ownership. @internal */
  __setDispatchAgent(agent: ChannelAgent): void {
    this.dispatchAgent = agent;
  }

  /** Whether clicks on a paused tool's buttons can resume it. Paused-tool cards are only shown when they can. */
  protected resumesTools(): boolean {
    return true;
  }

  private getDispatchAgent(): ChannelAgent {
    return this.dispatchAgent ?? this.agent;
  }

  /** The `dispatchAgent` hook's agent for a mapped thread, else {@link getDispatchAgent}. */
  private async getThreadDispatchAgent(
    memory: { thread: string; resource: string },
    requestContext: RequestContext,
  ): Promise<ChannelAgent> {
    let agent: ChannelAgent | undefined;
    try {
      agent = await this.resolveDispatchAgent?.({
        threadId: memory.thread,
        resourceId: memory.resource,
        requestContext,
      });
    } catch (err) {
      this.log('error', 'dispatchAgent hook failed', { threadId: memory.thread, error: err });
      if (typeof err === 'object' && err !== null) this.dispatchAgentHookErrors.add(err);
      throw err;
    }
    return agent ?? this.getDispatchAgent();
  }

  /**
   * Set the logger. Called by Mastra.addAgent.
   * @internal
   */
  __setLogger(logger: IMastraLogger): void {
    this.logger =
      'child' in logger && typeof (logger as any).child === 'function'
        ? (logger as any).child({ component: RegisteredLogger.CHANNEL })
        : logger;
  }

  /**
   * Register an adapter dynamically.
   * When `managesRoutes` is true, AgentChannels will NOT create webhook routes for this platform
   * (the ChannelProvider handles routing and calls handleWebhookEvent directly).
   * @internal
   */
  __registerAdapter(
    platform: string,
    adapter: Adapter,
    config?: ChannelAdapterConfig,
    options?: { managesRoutes?: boolean },
  ): void {
    if (this.adapters[platform]) {
      if (options?.managesRoutes) {
        this.externallyManagedPlatforms.add(platform);
      }
      return;
    }
    this.adapters[platform] = adapter;
    this.adapterConfigs[platform] = config ?? { adapter };
    if (options?.managesRoutes) {
      this.externallyManagedPlatforms.add(platform);
    }
  }

  // -------------------------------------------------------------------------
  // Protected dispatch seams
  //
  // These are the exact points where inbound platform events are routed into
  // the owning agent. A subclass can override them to route events into a
  // different execution surface while reusing all of the shared machinery
  // (thread mapping, event/render context, approval cards, drivers).
  // -------------------------------------------------------------------------

  /**
   * Id of the entity that owns this channels instance, used in webhook route
   * paths. Returns `null` when no owner is bound yet, in which case
   * `getWebhookRoutes()` returns no routes.
   */
  protected getOwnerId(): string | null {
    return this.agent?.id ?? null;
  }

  /** Base path for webhook routes, e.g. `/api/agents/{agentId}`. */
  protected getWebhookBasePath(): string {
    return `/api/agents/${this.getOwnerId()}`;
  }

  /** Resolve the Mastra instance from the bound owner. */
  protected getMastra(): Mastra | undefined {
    return this.agent?.getMastraInstance();
  }

  /**
   * The memory resourceId (owner) used when `processChatMessage` creates a new
   * channel-backed thread. Returns a thunk when a `resolveResourceId` hook is
   * configured so the hook only runs when a new thread is actually created,
   * never when reusing an existing one (which keeps its stored owner).
   */
  protected resolveChannelResourceId(args: {
    platform: string;
    chatThread: Thread;
    message: Message;
    defaultResourceId: string;
    requestContext: RequestContext;
  }): string | (() => string | Promise<string>) {
    const { platform, chatThread, message, defaultResourceId, requestContext } = args;
    return this.resolveResourceId
      ? () => this.resolveResourceId!({ platform, thread: chatThread, message, defaultResourceId, requestContext })
      : defaultResourceId;
  }

  /**
   * Route an inbound chat message into the owning agent's signal pipeline.
   * The message either gets delivered into an already-running agent loop or
   * wakes the thread with an idle stream.
   */
  protected async dispatchInboundMessage(args: {
    signalContents: AgentSignalContents;
    attributes: Record<string, string | undefined>;
    signalMetadata: Record<string, unknown>;
    providerOptions: MastraProviderMetadata;
    requestContext: RequestContext;
    /** The mapped Mastra thread for the chat thread this message arrived on. */
    thread: StorageThreadType;
    memory: { thread: string; resource: string };
    /** The agent selected for this event. */
    agent: ChannelAgent;
    /** Set when the adapter can't render approval buttons, to avoid runs parking forever. */
    autoResumeSuspendedTools: true | undefined;
  }): Promise<void> {
    const {
      signalContents,
      attributes,
      signalMetadata,
      providerOptions,
      requestContext,
      memory,
      agent,
      autoResumeSuspendedTools,
    } = args;

    const result = agent.sendMessage(
      {
        contents: signalContents,
        attributes,
        ...(Object.keys(signalMetadata).length > 0 ? { metadata: signalMetadata } : {}),
        providerOptions,
      },
      {
        resourceId: memory.resource,
        threadId: memory.thread,
        ifIdle: {
          behavior: 'wake',
          streamOptions: {
            requestContext,
            memory,
            // Background results are posted to the chat by this run, which carries the
            // channel's render context, so keep it open until they finish.
            untilIdle: true,
            // Without approval-button rendering, auto-approve tools to
            // avoid getting stuck waiting for input we can't ask for.
            ...(autoResumeSuspendedTools ? { autoResumeSuspendedTools } : {}),
          },
        },
      },
    );

    // `accepted` rejects when the agent throws before a run exists (workspace,
    // instructions, tools, or model resolution). Nothing was persisted and no
    // run will render the failure, so let it propagate to the channel error
    // boundary rather than silently dropping the message.
    const accepted = await result.accepted;

    // When this call wakes a new run, drive it to completion before returning.
    // Without this, serverless runtimes (Vercel, Lambda, etc.) terminate the
    // invocation as soon as the webhook handler returns and kill the run
    // mid-flight. `consumeStream()` is idempotent and safe to call alongside
    // the existing per-thread subscription consumer.
    //
    // Only the `wake` action means this process started and owns the run.
    // Any other action (deliver/persist/discard) handed the signal off, so
    // there is nothing to drive to completion here.
    if (accepted.action === 'wake') {
      try {
        await accepted.output.consumeStream();
      } catch (err) {
        // The run already started; the output processor reports its failure.
        this.log('debug', 'accepted consume failed', { threadId: memory.thread, error: err });
      }
    } else {
      this.log(
        accepted.action === 'deliver' ? 'debug' : 'warn',
        `[dispatchInboundMessage] inbound message did not start a run (action: ${accepted.action}); the thread may be suspended awaiting tool approval`,
        { threadId: memory.thread, resourceId: memory.resource },
      );
    }
  }

  /** Set by a subclass whose dispatch needs the card's run id even when this instance didn't post it. */
  protected readonly dispatchNeedsRunId: boolean = false;

  /**
   * Answer a paused tool's card: a click on a `toolResumeButton` resumes that
   * tool call with `{ action }`. Guarded like an approval click: the card must
   * belong to a mapped thread and a paused call, only the user who triggered the
   * call may click when `toolApprovers: 'requester'`, one click per card runs at
   * a time, and a card whose run waits on another tool call is stale. The resumed
   * run edits the card in place, whether the tool suspends again or finishes.
   */
  private async handleToolResumeAction(
    event: ActionEvent,
    mastra: Mastra,
    requestContext: RequestContext,
  ): Promise<void> {
    const platform = event.adapter.name;
    const { actionId, messageId } = event;
    const parsed = parseToolResumeActionId(actionId);
    const actionEventContext = {
      platform,
      threadId: (event.thread as Thread | null)?.id,
      messageId,
      actionId,
      toolCallId: parsed?.toolCallId,
      actorId: event.user?.userId,
    };
    let inFlightKey: string | undefined;
    let cardKey: string | undefined;
    let restoreCard: (() => Promise<void>) | undefined;
    let forgetCard: (() => void) | undefined;
    /** Shows the card the tool call is paused on now, on the message whose buttons this click took off. */
    let showPausedCard: (() => Promise<void>) | undefined;
    try {
      if (!parsed) {
        this.log('info', 'Malformed tool resume action', actionEventContext);
        return;
      }
      const { toolCallId, action, tag } = parsed;
      if (!this.resumesTools()) {
        this.log('info', 'Tool resume buttons are not supported by this channels instance', actionEventContext);
        return;
      }
      const chatThread = event.thread as Thread | null;
      if (!chatThread) {
        this.log('info', 'No thread in action event', actionEventContext);
        return;
      }
      const adapterConfig = this.adapterConfigs[platform];
      if (!this.adapters[platform]) throw new Error(`No adapter for platform "${platform}"`);

      const externalThreadId = this.resolveExternalThreadId({ platform, chatThread, messageId });
      const { thread: mastraThread } = await this.findThreadMapping({
        externalThreadId,
        channelId: chatThread.channelId,
        platform,
        mastra,
      });
      if (!mastraThread) {
        this.log('warn', 'No mapped channel thread found for tool resume action', actionEventContext);
        return;
      }
      const card = { threadId: mastraThread.id, messageId, toolCallId };
      // Keyed by the button's tag, so a pause's answered mark doesn't carry over to the tool's next pause.
      cardKey = suspendedCardKey(card, tag);
      if (this.getApprovalLookup(cardKey)?.result.status === 'answered') {
        this.log('info', 'Paused tool call already answered', actionEventContext);
        return;
      }

      // The card recorded when it was posted, else the paused call in history
      // (after a restart, or when another instance posted the card).
      const recorded = this.pendingApprovalCards.get(toolCallId);
      let stashed = recorded;
      if (stashed && !stashed.card) {
        // An approval card's record: a resume id on it is forged.
        this.log('info', 'Ignoring tool resume action on an approval card', actionEventContext);
        return;
      }
      // A record offering the button shows where that button's card is.
      if (
        stashed?.card &&
        stashed.messageId &&
        stashed.messageId !== messageId &&
        offersToolResume(stashed.card, actionId)
      ) {
        this.log('info', 'Ignoring tool resume action on another message than the card', actionEventContext);
        return;
      }
      // A button this instance's record doesn't offer is either late (an older
      // card, or a card already being answered) or on a card another instance
      // showed since, which may be a new message if editing the card failed.
      // Only the run's stored suspension can tell them apart.
      let needsStoredPause = false;
      if (stashed?.card && !offersToolResume(stashed.card, actionId)) {
        stashed = undefined;
        needsStoredPause = true;
      }
      const requesterOnly = adapterConfig?.toolApprovers === 'requester';
      let runId = stashed?.runId;
      let requesterId = stashed?.requesterId;
      // A card rebuilt from the thread (a run that started outside the platform)
      // carries a run but no requester, so recover the requester from history
      // whenever the stash lacks one, not only when it lacks the run.
      if (!runId || (requesterOnly && !requesterId)) {
        const { result: lookup } = await this.lookupPersistedApproval({
          mastra,
          card,
          platform,
          suspended: true,
          tag,
        });
        if (!runId && lookup.status === 'answered') {
          this.log('info', 'Paused tool call already answered', actionEventContext);
          return;
        }
        // Without a record of the card shown, the paused call's latest suspend
        // payload says which card is on screen: a click on an earlier step is late.
        if (
          !stashed?.card &&
          lookup.status === 'pending' &&
          (!lookup.card || !offersToolResume(lookup.card, actionId))
        ) {
          this.log('info', 'Ignoring tool resume action the card no longer offers', actionEventContext);
          return;
        }
        if (lookup.status === 'pending') {
          runId ??= lookup.runId;
          if (requesterOnly && !requesterId && lookup.authors.length > 1) {
            this.log('info', 'Ignoring tool resume action: requester is ambiguous', actionEventContext);
            return;
          }
          // A message with no author may be the one that paused the tool, so in a
          // shared channel the requester is unconfirmed.
          if (requesterOnly && !requesterId && lookup.unattributed && !chatThread.isDM) {
            this.log('info', 'Ignoring tool resume action: requester is unconfirmed', actionEventContext);
            return;
          }
          requesterId ??= lookup.authors[0];
        }
      }
      if (!runId) {
        this.log('info', 'No paused tool call found', actionEventContext);
        return;
      }

      // Only the user whose message paused the tool may answer it. Unlike an
      // approval, a resume acts as the clicker (its action can connect accounts
      // to their resource), so an unknown identity on either side is refused.
      const actorId = event.user?.userId;
      if (requesterOnly && (!requesterId || !actorId)) {
        this.log('info', 'Ignoring tool resume action: the requester cannot be verified', {
          ...actionEventContext,
          requesterId,
        });
        return;
      }
      if (requesterOnly && requesterId !== actorId) {
        this.log('info', `Ignoring tool resume action from ${actorId}: only ${requesterId} may answer`, {
          ...actionEventContext,
          requesterId,
        });
        return;
      }

      // One click per card at a time, whichever of its buttons: held until the resume is accepted.
      const cardInFlightKey = suspendedCardKey(card, '');
      if (this.approvalsInFlight.has(cardInFlightKey)) {
        this.log('info', 'Ignoring tool resume action: the card is already being answered', actionEventContext);
        return;
      }
      this.approvalsInFlight.add(cardInFlightKey);
      inFlightKey = cardInFlightKey;

      const memory = { thread: mastraThread.id, resource: mastraThread.resourceId };
      // The thread's agent ran the paused call, so it's the one to read and resume it on.
      const agent = await this.getThreadDispatchAgent(memory, requestContext);
      // The run's stored suspension is what the resume acts on, and every
      // instance shares it, unlike this instance's record of the card: another
      // instance may have moved the tool on to its next pause since.
      const { state: storedPause, card: storedCard } = await this.storedPauseOf({
        agent,
        runId,
        memory,
        toolCallId,
        actionId,
      });
      if (storedPause === 'late' || (needsStoredPause && storedPause !== 'current')) {
        this.log('info', "Ignoring tool resume action for a pause the tool call isn't waiting on", {
          ...actionEventContext,
          runId,
        });
        return;
      }
      // This instance's record was for an earlier pause: drop it, the resumed run records the next card.
      if (needsStoredPause && this.pendingApprovalCards.get(toolCallId) === recorded) {
        this.pendingApprovalCards.delete(toolCallId);
      }
      if (storedPause === 'other-call') {
        this.setApprovalLookup(cardKey, {
          result: { status: 'answered' },
          expiresAt: Date.now() + APPROVAL_LOOKUP_TTL_MS,
        });
        if (stashed) this.pendingApprovalCards.delete(toolCallId);
        if (stashed?.card) {
          await this.adapters[platform]!.editMessage(chatThread.id, messageId, withoutButtons(stashed.card)).catch(
            err =>
              this.log('warn', 'Failed to take the buttons off a stale tool card', {
                ...actionEventContext,
                error: err,
              }),
          );
        }
        this.log('info', 'Ignoring stale tool resume action (run waits on another tool call)', {
          ...actionEventContext,
          runId,
        });
        return;
      }

      const { channelContext } = await this.buildEventContext({
        chatThread,
        platform,
        eventType: 'action',
        messageId,
        actor: event.user,
      });
      requestContext.set('channel', channelContext);

      // The clicker's resource ID, resolved as if they had sent a message here.
      const actor = channelActor(event.user);
      let actorResourceId: string | undefined;
      if (actor) {
        const { Message: ChatMessage } = await getChatModule();
        const clickerMessage = new ChatMessage({
          attachments: [],
          author: event.user,
          formatted: { type: 'root', children: [] },
          id: event.triggerId ?? crypto.randomUUID(),
          metadata: { dateSent: new Date(), edited: false },
          raw: event.raw,
          text: '',
          threadId: externalThreadId,
        });
        const resolved = this.resolveChannelResourceId({
          platform,
          chatThread,
          message: clickerMessage,
          defaultResourceId: `${platform}:${actor.userId}`,
          requestContext,
        });
        try {
          actorResourceId = typeof resolved === 'string' ? resolved : await resolved();
        } catch (err) {
          // An explicit refusal stops the click; the outer handler reports it.
          if (err instanceof ChannelSessionRejectedError) throw err;
          // The tool still runs; it just can't tell whose resource the clicker is.
          this.log('warn', "Failed to resolve the tool resume clicker's resource ID", {
            ...actionEventContext,
            error: err,
          });
        }
      }

      // After a restart, or on an instance that didn't show the card, the stored
      // pause is the card on screen: record it, unless the tool recorded a newer one meanwhile.
      if (!stashed && storedPause === 'current' && storedCard && !this.pendingApprovalCards.has(toolCallId)) {
        stashed = {
          messageId,
          displayName: '',
          argsSummary: '',
          startedAt: Date.now(),
          runId,
          requesterId,
          card: storedCard,
        };
        this.pendingApprovalCards.set(toolCallId, stashed);
      }

      // Take the buttons off while the tool answers, so the card can't be
      // clicked again until the tool shows its next step or finishes.
      if (stashed?.card) {
        // The card changed or the call finished while this click was checked.
        if (this.pendingApprovalCards.get(toolCallId) !== stashed) {
          this.log('info', 'Ignoring tool resume action the card no longer offers', actionEventContext);
          return;
        }
        const answering = withoutButtons(stashed.card);
        const answeringRecord = { ...stashed, card: answering };
        this.pendingApprovalCards.set(toolCallId, answeringRecord);
        // Only undo this click's strip: the tool may have shown a newer card since.
        const stillAnswering = () => this.pendingApprovalCards.get(toolCallId) === answeringRecord;
        restoreCard = async () => {
          if (!stillAnswering()) return;
          this.pendingApprovalCards.set(toolCallId, stashed);
          await this.adapters[platform]!.editMessage(chatThread.id, messageId, stashed.card!);
          // The tool may have shown its next card while this edit was in flight: put that one back.
          const current = this.pendingApprovalCards.get(toolCallId);
          if (current !== stashed && current?.card && current.messageId === messageId) {
            await this.adapters[platform]!.editMessage(chatThread.id, messageId, current.card);
          }
        };
        forgetCard = () => {
          if (stillAnswering()) this.pendingApprovalCards.delete(toolCallId);
        };
        showPausedCard = async () => {
          const { card: pausedCard } = await this.storedPauseOf({ agent, runId, memory, toolCallId, actionId });
          if (pausedCard) await this.adapters[platform]!.editMessage(chatThread.id, messageId, pausedCard);
        };
        try {
          await this.adapters[platform]!.editMessage(chatThread.id, messageId, answering);
        } catch (err) {
          this.log('warn', 'Failed to take the buttons off a clicked tool card', { ...actionEventContext, error: err });
        }
      }

      requestContext.set(
        CHAT_CHANNEL_RENDER_CONTEXT_KEY,
        this._buildRenderContext(chatThread, platform, {
          approvalContext: { toolCallId, messageId },
          requesterId,
          actor,
          actorResourceId,
        }),
      );

      // The run can move on to another pause while this click is checked: the
      // agent refuses the resume, before taking the run, unless the call is still
      // paused on a card offering this button.
      const resumeOptions = {
        runId,
        toolCallId,
        requestContext,
        memory,
        [EXPECTED_SUSPENSION]: ((suspendPayload: unknown) => {
          const pausedCard = channelCardOf(suspendPayload);
          return !!pausedCard && offersToolResume(pausedCard, actionId);
        }) satisfies ExpectedSuspension,
      };
      const resumed = await agent.resumeStream({ action }, resumeOptions);
      // The resume is accepted: the tool's next card takes clicks of its own.
      this.approvalsInFlight.delete(cardInFlightKey);
      inFlightKey = undefined;
      // Drive the run until it finishes or pauses again, inside this click's
      // lifetime, so a serverless runtime keeps the invocation alive for it.
      await resumed.consumeStream().catch(err => {
        this.log('error', 'Error consuming resumed tool stream', { error: err });
      });
    } catch (err) {
      if (err instanceof ChannelSessionRejectedError) {
        this.log('info', 'Session resolver refused the tool resume action', {
          ...actionEventContext,
          reason: err.message,
        });
        return;
      }
      // A hook failure says nothing about the run: the card stays answerable.
      const hookError = typeof err === 'object' && err !== null && this.dispatchAgentHookErrors.has(err);
      const resumeError = hookError ? undefined : classifyResumeError(err);
      if (resumeError === 'answered') {
        if (cardKey) {
          this.setApprovalLookup(cardKey, {
            result: { status: 'answered' },
            expiresAt: Date.now() + APPROVAL_LOOKUP_TTL_MS,
          });
        }
        forgetCard?.();
        this.log('info', 'Ignoring stale tool resume action (run already answered)', actionEventContext);
        return;
      }
      if (resumeError === 'in-progress') {
        // The run may be resuming another of its paused calls (or this one, from
        // elsewhere), so the card stays answerable until a click learns otherwise.
        await restoreCard?.().catch(restoreErr =>
          this.log('warn', 'Failed to restore the buttons of a tool card', {
            ...actionEventContext,
            error: restoreErr,
          }),
        );
        this.log('info', 'Ignoring tool resume action: the run is already resuming', actionEventContext);
        return;
      }
      if (resumeError === 'moved-on') {
        if (cardKey) {
          this.setApprovalLookup(cardKey, {
            result: { status: 'answered' },
            expiresAt: Date.now() + APPROVAL_LOOKUP_TTL_MS,
          });
        }
        forgetCard?.();
        this.log('info', "Ignoring tool resume action for a pause the tool call isn't waiting on", actionEventContext);
        // Another instance may have shown the next pause's card on this message before the buttons came off.
        await showPausedCard?.().catch(restoreErr =>
          this.log('warn', 'Failed to restore a tool card after a late click', {
            ...actionEventContext,
            error: restoreErr,
          }),
        );
        return;
      }
      this.log('error', 'Error handling tool resume action', { ...actionEventContext, error: err });
      // The run is still waiting, so give the card its buttons back.
      await restoreCard?.().catch(restoreErr =>
        this.log('warn', 'Failed to restore the buttons of a tool card', { ...actionEventContext, error: restoreErr }),
      );
      try {
        if (event.thread) {
          const error = err instanceof Error ? err : new Error(String(err));
          const formatted = this.adapterConfigs[platform]?.formatError?.(error, { requestContext });
          const errorMessage = formatted === undefined ? `❌ Error: ${error.message}` : formatted;
          if (errorMessage !== null) await event.thread.post(errorMessage);
        }
      } catch (postErr) {
        this.log('warn', 'Failed to post error message for action', { ...actionEventContext, error: postErr });
      }
    } finally {
      if (inFlightKey) this.approvalsInFlight.delete(inFlightKey);
    }
  }

  /**
   * Answer a pending tool call through `sendToolApproval`, which resumes the
   * thread's paused run wherever it was started. `runId` is set when this
   * instance remembers the run, which saves core a lookup.
   */
  protected async dispatchApproval(args: {
    runId?: string;
    toolCallId: string;
    requestContext: RequestContext;
    memory: { thread: string; resource: string };
  }): Promise<void> {
    await this.sendToolApproval(args, true);
  }

  /** Decline a pending tool call; see {@link dispatchApproval}. */
  protected async dispatchDecline(args: {
    runId?: string;
    toolCallId: string;
    requestContext: RequestContext;
    memory: { thread: string; resource: string };
  }): Promise<void> {
    await this.sendToolApproval(args, false);
  }

  private async sendToolApproval(
    {
      runId,
      toolCallId,
      requestContext,
      memory,
    }: {
      runId?: string;
      toolCallId: string;
      requestContext: RequestContext;
      memory: { thread: string; resource: string };
    },
    approved: boolean,
  ): Promise<void> {
    const agent = await this.getThreadDispatchAgent(memory, requestContext);
    await agent.sendToolApproval({
      threadId: memory.thread,
      resourceId: memory.resource,
      toolCallId,
      approved,
      requestContext,
      memory,
      runId,
    });
  }

  /**
   * Check if an adapter is registered for the given platform.
   */
  hasAdapter(platform: string): boolean {
    return platform in this.adapters;
  }

  /**
   * Get the underlying Chat SDK instance.
   * Available after Mastra initialization. Use this to register additional
   * event handlers or access adapter-specific methods.
   *
   * @example
   * ```ts
   * agent.getChannels()?.sdk?.onReaction((thread, reaction) => {
   *   console.log('Reaction received:', reaction);
   * });
   * ```
   */
  get sdk(): Chat | null {
    return this.chat;
  }

  /**
   * Initialize the Chat SDK, register handlers, and start gateway listeners.
   * Called by Mastra.addAgent after the server is ready.
   */
  async initialize(mastra: Mastra): Promise<void> {
    if (this.chat) return;
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      // Resolve state adapter: custom > Mastra storage > in-memory fallback
      if (this.customState) {
        this.stateAdapter = this.customState;
      } else {
        const storage = mastra.getStorage();
        const memoryStore = storage ? await storage.getStore('memory') : undefined;
        if (!memoryStore) {
          throw new Error(
            'Channels require storage to be configured on the Mastra instance. Configure a storage provider like LibSQLStore.',
          );
        }
        const leaseProvider = resolveLeaseProvider(mastra.pubsub);
        if (leaseProvider === NoopLeaseProvider) {
          this.log(
            'warn',
            'The configured pubsub cannot lease, so message dedup is per process: workers behind a load balancer may reply to the same message twice. Use a pubsub that supports leasing (e.g. @mastra/redis-streams) to share it.',
          );
        }
        // The default InMemoryServerCache is per process and capped, so the
        // adapter's own maps hold state better than it would.
        const serverCache = mastra.serverCache;
        this.stateAdapter = new MastraStateAdapter(
          memoryStore,
          () => this.getOwnerId(),
          this.logger,
          leaseProvider === NoopLeaseProvider ? undefined : leaseProvider,
          serverCache instanceof InMemoryServerCache ? undefined : serverCache,
        );
        this.log('info', 'Using MastraStateAdapter (subscriptions persist across restarts)');
      }

      const { Chat, Message: ChatMessage, ThreadImpl } = await getChatModule();
      const chat = new Chat({
        adapters: this.adapters,
        state: this.stateAdapter,
        userName: this.userName,
        // Dispatch every incoming message immediately. Concurrency and queueing
        // for the same thread are handled by the agent signals layer
        // (ifActive/ifIdle behaviors), so chat-sdk's own lock-based queue would
        // be redundant — and in serverless runtimes a stale lock from a frozen
        // Lambda can cause subsequent messages to be queued forever.
        concurrency: { strategy: 'concurrent' },
        ...this.chatOptions,
        // Not `this.logger`: that child already binds `component`, and pino would emit the key twice.
        logger: this.chatOptions.logger ?? createChatLogger(() => mastra.getLogger()),
      });

      // Register handlers with optional overrides
      const { onDirectMessage, onMention, onMessage, onSubscribedMessage, onSlashCommand, onAction } =
        this.handlerOverrides;

      // Per-message dispatch scope. The request context and the handler context
      // MUST be built per message, never once at initialize() time: a custom
      // handler may write the sender's tenant onto the request context, and a
      // shared instance would leak that tenant into the next message's run.
      // `skipped` holds the earlier messages of this sender's run (oldest first)
      // when the Chat SDK batched the dispatch under a `burst`/`debounce`/`queue`
      // concurrency strategy; `batchIds` covers the whole batch so a first
      // mention never re-fetches batched messages as thread history.
      const beginMessage = (
        skipped: readonly Message[] = [],
        batchIds?: ReadonlySet<string>,
        eventType?: ChannelContext['eventType'],
      ) => {
        const requestContext = new RequestContext();
        const signalMetadata: Record<string, unknown> = {};
        const defaultHandler = (chatThread: Thread, message: Message) =>
          this.handleChatMessage(
            chatThread,
            message,
            mastra,
            requestContext,
            signalMetadata,
            skipped,
            batchIds,
            eventType,
          );
        // Context handed to custom handlers so they can reach the resolved Mastra
        // instance without being injected with an external accessor, and
        // contribute to the request context the run will dispatch with.
        const handlerContext: ChannelHandlerContext = { mastra, requestContext, signalMetadata, skipped };
        return { defaultHandler, handlerContext };
      };

      // The SDK batches by conversation, not sender. Split the batch into runs of
      // consecutive messages from one sender and give each run its own handler
      // call and context, so a custom handler can authorize or stamp context for
      // every sender, not just the one who sent the latest message. A message
      // without a userId is never grouped with another.
      const dispatchBatch = async (
        thread: Thread,
        message: Message,
        skipped: readonly Message[] | undefined,
        handler: ChannelHandlerConfig,
        route: 'direct' | 'mention' | 'subscribed' | 'message',
      ) => {
        const all = [...(skipped ?? []), message];
        const batchIds = new Set(all.map(m => m.id));
        const runs: Message[][] = [];
        for (const m of all) {
          const last = runs[runs.length - 1];
          const userId = m.author?.userId;
          if (last && userId !== undefined && last[0]!.author?.userId === userId) last.push(m);
          else runs.push([m]);
        }
        let failure: { err: unknown } | undefined;
        for (const run of runs) {
          const runMessage = run[run.length - 1]!;
          let runHandler = handler;
          let runEventType: ChannelContext['eventType'] = thread.isDM || route === 'message' ? 'message' : 'mention';
          // The SDK selects one handler for the whole batch if any message is
          // a mention. Preserve DM/subscription precedence, but when onMessage
          // is opted in, route each new sender run independently so unmentioned
          // messages go through its filter. Without onMessage, unmentioned runs
          // keep reaching the batch's handler as before.
          if (!thread.isDM && (route === 'mention' || route === 'message')) {
            if (run.some(m => m.isMention)) {
              if (onMention === false) continue;
              runHandler = onMention;
              runEventType = 'mention';
            } else if (typeof onMessage === 'function') {
              runHandler = onMessage;
              runEventType = 'message';
            }
          }
          if (runHandler === false) continue;
          const { defaultHandler, handlerContext } = beginMessage(run.slice(0, -1), batchIds, runEventType);
          try {
            if (typeof runHandler === 'function') await runHandler(thread, runMessage, defaultHandler, handlerContext);
            else await defaultHandler(thread, runMessage);
          } catch (err) {
            // A host handler that throws for one sender must not silence later
            // senders. The first error is re-thrown after the last run so the Chat
            // SDK still sees the rejection exactly as it does for a single message.
            const fields = {
              platform: thread.adapter.name,
              threadId: thread.id,
              messageId: runMessage.id,
              authorId: runMessage.author?.userId,
              error: err,
            };
            if (failure) {
              // Only the first error is re-thrown; every later one would vanish.
              this.log('error', 'Custom channel handler failed for another sender in the batch', fields);
            } else {
              failure = { err };
              if (runs.length > 1) {
                this.log('error', 'Custom channel handler failed; continuing with later senders', fields);
              }
            }
          }
        }
        if (failure) throw failure.err;
      };

      if (onDirectMessage !== false) {
        chat.onDirectMessage((thread, message, _channel, context) =>
          dispatchBatch(thread, message, context?.skipped, onDirectMessage, 'direct'),
        );
      }

      // With onMention disabled, still register the mention route when onMessage
      // is opted in: the SDK sends a batch ending in a mention there and skips
      // the catch-all, so its unmentioned sender runs would otherwise be lost.
      // Per-run routing above drops the disabled runs.
      if (onMention !== false || typeof onMessage === 'function') {
        chat.onNewMention((thread, message, context) =>
          dispatchBatch(thread, message, context?.skipped, onMention, 'mention'),
        );
      }

      if (onSubscribedMessage !== false) {
        chat.onSubscribedMessage((thread, message, context) =>
          dispatchBatch(thread, message, context?.skipped, onSubscribedMessage, 'subscribed'),
        );
      }

      if (typeof onMessage === 'function') {
        chat.onNewMessage(/[\s\S]*/, (thread, message, context) =>
          dispatchBatch(thread, message, context?.skipped, onMessage, 'message'),
        );
      }

      if (onSlashCommand !== false) {
        chat.onSlashCommand(event => {
          const { defaultHandler: handleMessage, handlerContext } = beginMessage();
          const defaultHandler = async () => {
            const text = `${event.command} ${event.text}`.trim();
            const threadId = event.channel.id;
            const message = new ChatMessage({
              attachments: [],
              author: event.user,
              formatted: {
                type: 'root',
                children: [{ type: 'paragraph', children: [{ type: 'text', value: text }] }],
              },
              id: event.triggerId ?? crypto.randomUUID(),
              metadata: { dateSent: new Date(), edited: false },
              raw: event.raw,
              text,
              threadId,
            });
            const thread = new ThreadImpl({
              adapter: event.adapter,
              channelId: event.channel.id,
              channelVisibility: event.channel.channelVisibility,
              currentMessage: message,
              id: threadId,
              isDM: event.channel.isDM,
              stateAdapter: this.stateAdapter,
            });
            return handleMessage(thread, message);
          };

          if (typeof onSlashCommand === 'function') {
            return onSlashCommand(event, defaultHandler, handlerContext);
          }
          return defaultHandler();
        });
      }

      if (onAction !== false) {
        chat.onAction(event => {
          const { defaultHandler: handleMessage, handlerContext } = beginMessage();
          // Tool approval buttons — id is "tool_approve:<toolCallId>" or "tool_deny:<toolCallId>"
          const defaultHandler = async () => {
            const { actionId } = event;
            if (actionId === CONTINUE_RUN_ACTION_ID) {
              // A continue button on an error card: the clicker asks the agent to continue,
              // as if they had replied in the thread, so the reply route's gates still apply.
              const clickedThread = event.thread as Thread | null;
              if (!clickedThread || onSubscribedMessage === false) return;
              // A card posted at the top level of a conversation reports itself as the thread.
              const threadId = this.resolveExternalThreadId({
                platform: event.adapter.name,
                chatThread: clickedThread,
                messageId: event.messageId,
              });
              const text = CONTINUE_RUN_MESSAGE;
              const message = new ChatMessage({
                attachments: [],
                author: event.user,
                formatted: {
                  type: 'root',
                  children: [{ type: 'paragraph', children: [{ type: 'text', value: text }] }],
                },
                id: event.triggerId ?? crypto.randomUUID(),
                isMention: true,
                metadata: { dateSent: new Date(), edited: false },
                raw: event.raw,
                text,
                threadId,
              });
              const chatThread =
                threadId === clickedThread.id
                  ? clickedThread
                  : new ThreadImpl({
                      adapter: event.adapter,
                      channelId: clickedThread.channelId,
                      channelVisibility: clickedThread.channelVisibility,
                      currentMessage: message,
                      id: threadId,
                      isDM: clickedThread.isDM,
                      stateAdapter: this.stateAdapter,
                    });
              // The click's own scope, so context a custom onAction set reaches the run.
              if (typeof onSubscribedMessage === 'function') {
                return onSubscribedMessage(chatThread, message, handleMessage, handlerContext);
              }
              return handleMessage(chatThread, message);
            }
            if (actionId.startsWith(TOOL_RESUME_ACTION_PREFIX)) {
              return this.handleToolResumeAction(event, mastra, handlerContext.requestContext);
            }
            if (!actionId.startsWith('tool_approve:') && !actionId.startsWith('tool_deny:')) return;
            const platform = event.adapter.name;
            const messageId = event.messageId;
            const actionEventContext = {
              platform,
              threadId: (event.thread as Thread | null)?.id,
              messageId,
              actionId,
              toolCallId: actionId.slice(actionId.indexOf(':') + 1),
              actorId: event.user?.userId,
            };
            // Set once the card's Mastra thread is known.
            let card: ApprovalCardKey | undefined;
            // Set while this click owns the card's in-flight mark.
            let inFlightKey: string | undefined;
            try {
              const approved = actionId.startsWith('tool_approve:');
              const toolCallId = actionEventContext.toolCallId;
              if (!toolCallId) {
                this.log('info', 'Missing toolCallId in action event', actionEventContext);
                return;
              }

              const chatThread = event.thread as Thread | null;
              if (!chatThread) {
                this.log('info', 'No thread in action event', actionEventContext);
                return;
              }
              const adapter = this.adapters[platform];
              const adapterConfig = this.adapterConfigs[platform];
              if (!adapter) throw new Error(`No adapter for platform "${platform}"`);

              const externalThreadId = this.resolveExternalThreadId({ platform, chatThread, messageId });
              const { thread: mastraThread } = await this.findThreadMapping({
                externalThreadId,
                channelId: chatThread.channelId,
                platform,
                mastra,
              });
              if (!mastraThread) {
                // Approval cards can only continue runs on threads created by an
                // earlier message. Do not mint a replacement from the clicker's
                // identity when that durable mapping is missing.
                this.log('warn', 'No mapped channel thread found for tool approval action', actionEventContext);
                return;
              }
              card = { threadId: mastraThread.id, messageId, toolCallId };
              if (this.getApprovalLookup(approvalCardKey(card))?.result.status === 'answered') {
                this.log('info', 'Tool approval already answered', actionEventContext);
                return;
              }

              // `sendToolApproval` finds the paused run itself, here or on any other
              // instance, so the click needs no run id. A card this instance posted
              // still names the tool, and who asked for it.
              const stashed = this.pendingApprovalCards.get(toolCallId);
              if (stashed?.card) {
                // A paused tool's card, not an approval: an approve/deny id on it is forged.
                this.log('info', 'Ignoring tool approval action on a paused tool card', actionEventContext);
                return;
              }
              let runId = stashed?.runId;
              let toolName = stashed?.toolName;
              let toolArgs = stashed?.args;
              let requesterId = stashed?.requesterId;
              const posted = postedApprovalTool(event.value);

              // Opt-in: only the person whose message triggered the call may answer.
              // A card this instance didn't post finds them, and a subclass that
              // needs the run finds it, in the thread's history. In a shared channel
              // the request is checked there even when this instance knows who asked,
              // so every instance refuses the same unclear request.
              const requesterOnly = adapterConfig?.toolApprovers === 'requester';
              if ((requesterOnly && (!requesterId || !chatThread.isDM)) || (this.dispatchNeedsRunId && !runId)) {
                const { result: lookup } = await this.lookupPersistedApproval({
                  mastra,
                  card,
                  platform,
                  knownRunId: runId,
                });
                if (lookup.status === 'answered') {
                  this.log('info', 'Tool approval already answered', actionEventContext);
                  return;
                }
                if (lookup.status === 'missing' && !runId) {
                  this.log('info', 'No pending approval found', actionEventContext);
                  return;
                }
                if (lookup.status === 'pending') {
                  // If the user turn that led to the approval has messages from
                  // more than one author we can't tell who triggered the tool, so
                  // no one may answer the card.
                  if (requesterOnly && lookup.authors.length > 1) {
                    this.log('info', 'Ignoring tool approval action: requester is ambiguous', actionEventContext);
                    return;
                  }
                  // A message with no author may be the one that asked. In a shared
                  // channel that leaves the requester unconfirmed, so no one may answer;
                  // a direct message has only its one person.
                  if (requesterOnly && lookup.unattributed && !chatThread.isDM) {
                    this.log('info', 'Ignoring tool approval action: requester is unconfirmed', actionEventContext);
                    return;
                  }
                  requesterId ??= lookup.authors[0];
                  runId ??= lookup.runId;
                  toolName ??= lookup.toolName;
                  toolArgs ??= lookup.args;
                }
              }

              // Skip the check when either identity is unknown.
              const actorId = event.user?.userId;
              if (requesterOnly && requesterId && actorId && requesterId !== actorId) {
                this.log('info', `Ignoring tool approval action from ${actorId}: only ${requesterId} may answer`, {
                  ...actionEventContext,
                  requesterId,
                });
                return;
              }

              const cardKey = approvalCardKey(card);
              if (this.approvalsInFlight.has(cardKey)) {
                this.log(
                  'info',
                  'Ignoring tool approval action: the card is already being answered',
                  actionEventContext,
                );
                return;
              }
              this.approvalsInFlight.add(cardKey);
              inFlightKey = cardKey;

              // Build the card header with tool name and args
              const displayName = stripToolPrefix(toolName ?? posted?.toolName ?? 'tool');
              const argsSummary = toolArgs ? formatArgsSummary(toolArgs) : (posted?.argsSummary ?? '');
              // Resolve the tool display mode so the approve/deny edit matches
              // the original card's rendering (cards → Block Kit, text → plain).
              // Streaming is irrelevant here — we're outside the agent loop.
              const { resolved: toolDisplay, fn: toolDisplayFn } = this.resolveToolDisplay(
                platform,
                adapterConfig?.toolDisplay,
                false,
                adapterConfig?.cards,
                adapterConfig?.formatToolCall,
              );
              const useCards = toolDisplay === 'cards';
              // Name of the user who clicked, shown on the resolved card. Omitted in
              // DMs, where the only possible clicker is obvious.
              const byUser = chatThread.isDM ? undefined : event.user.fullName || event.user.userName || 'User';
              // Let a function-form `toolDisplay` own the resolved card. Only
              // non-blank `post` results are honored; anything else (or a
              // throwing renderer) falls back to the default formatter.
              const renderResolved = (
                decision: { kind: 'approved'; byUser?: string } | { kind: 'denied'; byUser?: string },
              ): PostableMessage | undefined => {
                if (!toolDisplayFn) return undefined;
                try {
                  const result = toolDisplayFn(
                    {
                      ...decision,
                      toolCallId,
                      toolName: toolName ?? displayName,
                      displayName,
                      argsSummary,
                      args: toolArgs,
                    },
                    { mode: 'static', platform },
                  );
                  if (result?.kind !== 'post' || result.message == null) return undefined;
                  const message = result.message;
                  const blank =
                    typeof message === 'string'
                      ? message.trim().length === 0
                      : 'markdown' in message && message.markdown.trim().length === 0;
                  return blank ? undefined : message;
                } catch (err) {
                  this.log('debug', `toolDisplay threw for ${decision.kind} event`, {
                    ...actionEventContext,
                    error: err,
                  });
                  return undefined;
                }
              };

              if (!approved) {
                // Resume the suspended run with a denial so the agent can produce a
                // follow-up message (e.g. acknowledging the rejection). Stash the
                // render context so `ChatChannelOutputProcessor` renders the output
                // inline — same path as processChatMessage and the approve branch.
                const { channelContext } = await this.buildEventContext({
                  chatThread,
                  platform,
                  eventType: 'action',
                  messageId,
                  actor: event.user,
                });
                const { requestContext } = handlerContext;
                requestContext.set('channel', channelContext);

                const renderContext = this._buildRenderContext(chatThread, platform, { requesterId });
                requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, renderContext);

                try {
                  await this.dispatchDecline({
                    runId,
                    toolCallId,
                    requestContext,
                    memory: {
                      thread: mastraThread.id,
                      resource: mastraThread.resourceId,
                    },
                  });
                } finally {
                  // Stash entry is no longer needed; the resumed decline stream
                  // won't emit a tool-result for this call.
                  this.pendingApprovalCards.delete(toolCallId);
                }
                // Edited once core takes the answer, so a refused click leaves the card as it was.
                try {
                  await adapter.editMessage(
                    chatThread.id,
                    messageId,
                    renderResolved({ kind: 'denied', byUser }) ??
                      formatToolDenied(displayName, argsSummary, byUser, useCards),
                  );
                } catch (err) {
                  this.log('debug', 'Failed to edit denied card', { ...actionEventContext, error: err });
                }
                return;
              }

              // Build request context for the resumed stream. Stash the render
              // context so `ChatChannelOutputProcessor` renders the tool-result
              // and any follow-up output inline — same path as processChatMessage.
              const { channelContext } = await this.buildEventContext({
                chatThread,
                platform,
                eventType: 'action',
                messageId,
                actor: event.user,
              });
              const { requestContext } = handlerContext;
              requestContext.set('channel', channelContext);

              // A stream of this run still open in this process (an inbound
              // message's, kept until idle) renders the result, so mark the card
              // it holds too; the resumed run's own stream gets `approvalContext`.
              if (stashed) this.pendingApprovalCards.set(toolCallId, { ...stashed, messageId, approval: { byUser } });
              const renderContext = this._buildRenderContext(chatThread, platform, {
                approvalContext: { toolCallId, messageId, byUser },
                requesterId,
              });
              requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, renderContext);

              await this.dispatchApproval({
                runId,
                toolCallId,
                requestContext,
                memory: {
                  thread: mastraThread.id,
                  resource: mastraThread.resourceId,
                },
              });

              // Show "Approved" and remove the buttons once core takes the answer, so a
              // refused click leaves the card as it was. The resumed run edits it again
              // with the result.
              try {
                await adapter.editMessage(
                  chatThread.id,
                  messageId,
                  renderResolved({ kind: 'approved', byUser }) ??
                    formatToolApproved(displayName, argsSummary, useCards, byUser),
                );
              } catch (err) {
                this.log('debug', 'Failed to edit approved card', { ...actionEventContext, error: err });
              }
            } catch (err) {
              // The resolver also runs on approval continuations, so a refusal
              // here means this clicker isn't allowed to act — same silence as the
              // inbound path (see handleChatMessage).
              // Checked first: a refusal is about this click, not the run, so it must
              // never mark the card answered.
              if (err instanceof ChannelSessionRejectedError) {
                this.log('info', 'Session resolver refused the tool approval action', {
                  ...actionEventContext,
                  reason: err.message,
                });
                return;
              }
              // A hook failure says nothing about the run: the card stays answerable.
              const hookError = typeof err === 'object' && err !== null && this.dispatchAgentHookErrors.has(err);
              const resumeError = hookError ? undefined : classifyResumeError(err);
              if (resumeError === 'answered') {
                // Remember it, so later clicks on this card neither resume nor read history.
                if (card) {
                  this.setApprovalLookup(approvalCardKey(card), {
                    result: { status: 'answered' },
                    expiresAt: Date.now() + APPROVAL_LOOKUP_TTL_MS,
                  });
                }
                this.log('info', 'Ignoring stale tool approval action (run already answered)', actionEventContext);
                return;
              }
              if (resumeError === 'in-progress') {
                this.log('info', 'Ignoring tool approval action: the run is already resuming', actionEventContext);
                return;
              }
              this.log('error', 'Error handling tool approval action', { ...actionEventContext, error: err });
              try {
                const thread = event.thread;
                if (thread) {
                  const error = err instanceof Error ? err : new Error(String(err));
                  const adapterConfig = this.adapterConfigs[event.adapter.name];
                  const formatted = adapterConfig?.formatError?.(error, {
                    requestContext: handlerContext.requestContext,
                  });
                  const errorMessage = formatted === undefined ? `❌ Error: ${error.message}` : formatted;
                  if (errorMessage !== null) await thread.post(errorMessage);
                }
              } catch (err) {
                this.log('warn', 'Failed to post error message for action', { ...actionEventContext, error: err });
              }
            } finally {
              if (inFlightKey) this.approvalsInFlight.delete(inFlightKey);
            }
          };

          if (typeof onAction === 'function') {
            return onAction(event, defaultHandler, handlerContext);
          }
          return defaultHandler();
        });
      }
      await chat.initialize();
      this.chat = chat;

      // Start gateway listeners for adapters that support it (e.g. Discord)
      for (const [name, adapter] of Object.entries(this.adapters)) {
        if (!(this.adapterConfigs[name]?.gateway ?? true)) continue;

        const adapterAny = adapter as unknown as Record<string, unknown>;
        if (typeof adapterAny.startGatewayListener === 'function') {
          const startGateway = adapterAny.startGatewayListener.bind(adapter) as (
            options: { waitUntil: (p: Promise<unknown>) => void },
            durationMs?: number,
          ) => Promise<Response>;

          this.startGatewayLoop(name, startGateway);
        }
      }
    })();

    try {
      await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  /**
   * Returns API routes for receiving webhook events from each adapter.
   * One POST route per adapter at `/api/agents/{agentId}/channels/{platform}/webhook`.
   * Skips platforms that are externally managed (e.g., by SlackProvider).
   */
  getWebhookRoutes(): ApiRoute[] {
    if (!this.getOwnerId()) return [];

    const basePath = this.getWebhookBasePath();
    const routes: ApiRoute[] = [];

    for (const platform of Object.keys(this.adapters)) {
      // Skip platforms where routes are managed externally (e.g., SlackProvider)
      if (this.externallyManagedPlatforms.has(platform)) {
        continue;
      }
      const self = this;
      routes.push({
        path: `${basePath}/channels/${platform}/webhook`,
        method: 'POST',
        requiresAuth: false,
        _mastraInternal: true,
        cors: this.adapterConfigs[platform]?.cors,
        createHandler: async () => {
          return async c => {
            // Await initialization to handle serverless cold starts where
            // the first request arrives before initialize() completes.
            if (self.initPromise) {
              try {
                await self.initPromise;
              } catch {
                return c.json({ error: 'Chat initialization failed' }, 503);
              }
            }

            const sdkInstance = self.chat;
            if (!sdkInstance) {
              return c.json({ error: 'Chat not initialized' }, 503);
            }
            // `webhooks` is an internal Chat SDK property (not in public typings)
            const webhookHandler = (sdkInstance as any).webhooks?.[platform] as Function | undefined;
            if (!webhookHandler) {
              return c.json({ error: `No webhook handler for ${platform}` }, 404);
            }

            // Pass platform execution context (e.g. Vercel/Cloudflare waitUntil)
            // to the Chat SDK so background processing survives serverless responses.
            // Resolution order: bare `waitUntil` fn from config → user resolver → default.
            const waitUntilFn =
              self.channelConfig.waitUntil ?? self.channelConfig.resolveWaitUntil?.(c) ?? resolveWaitUntil(c);
            return webhookHandler(c.req.raw, waitUntilFn ? { waitUntil: waitUntilFn } : undefined);
          };
        },
      });
    }

    return routes;
  }

  /**
   * Handle a webhook event from an external source (e.g., SlackProvider).
   * Use this when a ChannelProvider manages its own routes but wants AgentChannels
   * to process the actual message handling (threading, agent responses, etc.).
   *
   * @param platform - The platform name (e.g., 'slack')
   * @param request - The raw HTTP request
   * @param options - Optional execution context for serverless environments
   * @returns The response from the Chat SDK webhook handler
   */
  async handleWebhookEvent(
    platform: string,
    request: Request,
    options?: { waitUntil?: (p: Promise<unknown>) => void },
  ): Promise<Response> {
    // Ensure initialization is complete
    if (this.initPromise) {
      try {
        await this.initPromise;
      } catch {
        return new Response(JSON.stringify({ error: 'Channel initialization failed' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    const sdkInstance = this.chat;
    if (!sdkInstance) {
      return new Response(JSON.stringify({ error: 'Chat not initialized' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Access the internal webhook handler from Chat SDK
    const webhookHandler = (sdkInstance as any).webhooks?.[platform] as Function | undefined;
    if (!webhookHandler) {
      return new Response(JSON.stringify({ error: `No webhook handler for ${platform}` }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return webhookHandler(request, options);
  }

  /**
   * Returns channel input processors (e.g. system prompt injection).
   *
   * - Skipped entirely when `channels.threadContext.addSystemMessage` is `false`.
   * - Skipped if the user already added a processor with the same id.
   */
  getInputProcessors(configuredProcessors: InputProcessorOrWorkflow[] = []): InputProcessor[] {
    const has = (id: string) => configuredProcessors.some(p => !isProcessorWorkflow(p) && p.id === id);
    const processors: InputProcessor[] = [];
    if (this.channelConfig.threadContext?.addSystemMessage !== false && !has('chat-channel-context')) {
      processors.push(new ChatChannelProcessor(this));
    }
    if (this.generativeUIEnabled && !has(GENERATIVE_UI_PROCESSOR_ID)) {
      processors.push(new ChatChannelGenerativeUIProcessor(this));
    }
    if (this.replyModeEnabled && !has(REPLY_MODE_PROCESSOR_ID)) {
      processors.push(
        new ChannelReplyModeProcessor({
          resolveRender: (requestContext, state) => this.resolveRunRender(requestContext, state),
          adapter: platform => this.adapterConfigs[platform],
          memoryStore: async () => this.getMastra()?.getStorage()?.getStore('memory'),
        }),
      );
    }
    return processors;
  }

  private get replyModeEnabled(): boolean {
    return Object.values(this.adapterConfigs).some(cfg => cfg.replyMode);
  }

  /**
   * The chat thread a run posts to: the one it came in on, else the one its
   * thread (the controller's, or memory's) is linked to. Cached on `state`
   * when given; `null` remembers a thread that isn't channel-backed.
   */
  private async resolveRunRender(
    requestContext: RequestContext | undefined,
    state?: Record<string, unknown>,
  ): Promise<ChatChannelRenderContext | undefined> {
    const inbound = requestContext?.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY);
    // A replica restores this entry from JSON as a method-less husk; rebuild from the thread instead.
    if (isUsableRenderContext(inbound)) return inbound;
    if (state && 'render' in state) return (state.render as ChatChannelRenderContext | null) ?? undefined;
    const render = await resolveChannelRenderContext(requestContext, () => this);
    if (state) state.render = render ?? null;
    return render;
  }

  /** Whether the Slack adapter opted into `generativeUI` (the only platform it supports). */
  private get generativeUIEnabled(): boolean {
    return this.adapterConfigs.slack?.generativeUI === true;
  }

  /**
   * Returns channel output processors that render the agent's stream to the
   * originating chat platform. The processor resolves its render context from
   * the inbound `requestContext` marker set by `processChatMessage` when
   * present, and otherwise reconstructs it from the run's thread via the bound
   * `AgentChannels` (so schedule / Studio / custom-UI runs on a channel-backed
   * thread still post back). Non-channel runs pass through untouched.
   *
   * Skipped if the user already added a processor with the same id.
   */
  /**
   * @deprecated No longer needed — `AgentChannels` no longer holds stateful resources that require cleanup.
   * Kept as a no-op for backwards compatibility with existing `ChannelProvider` implementations.
   */
  close(): void {
    // no-op
  }

  getOutputProcessors(configuredProcessors: OutputProcessorOrWorkflow[] = []): OutputProcessor[] {
    const has = (id: string) => configuredProcessors.some(p => !isProcessorWorkflow(p) && p.id === id);
    const processors: OutputProcessor[] = [];
    // Ahead of the render processor, so the link's text reaches the thread.
    if (Object.values(this.adapterConfigs).some(cfg => cfg.threadLink) && !has(THREAD_LINK_PROCESSOR_ID)) {
      processors.push(
        new ChannelThreadLinkProcessor(requestContext => {
          // `channel` survives the request-context snapshot a replica restores; the
          // render context does not, so read the platform from the entry that does
          // and a restored run still links the thread it answers in (#31310). For
          // the same reason the text display comes from the adapter config: hidden
          // text never reaches the thread, so there is nothing to link.
          const platform =
            (requestContext.get('channel') as ChannelContext | undefined)?.platform ??
            (requestContext.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY) as ChatChannelRenderContext | undefined)?.platform;
          const cfg = platform ? this.adapterConfigs[platform] : undefined;
          return cfg && cfg.textDisplay !== 'hidden' ? threadLinkOptions(cfg.threadLink) : undefined;
        }),
      );
    }
    if (!has('chat-channel-render')) processors.push(new ChatChannelOutputProcessor(this));
    if (this.replyModeEnabled && !has(REPLY_STREAM_PROCESSOR_ID)) {
      processors.push(
        new ChannelReplyStreamProcessor(
          requestContext => this.resolveRunRender(requestContext),
          requestContext => {
            const platform = (requestContext.get('channel') as ChannelContext | undefined)?.platform;
            return !!platform && !!this.adapterConfigs[platform]?.replyMode;
          },
          async () => this.getMastra()?.getStorage()?.getStore('memory'),
        ),
      );
    }
    return processors;
  }

  /**
   * Returns generic channel tools (add_reaction, remove_reaction) that resolve
   * the target adapter from the current request context.
   *
   * These are not injected into the agent automatically — pass them explicitly
   * if the agent should react to channel messages:
   *
   * ```ts
   * const agent = new Agent({
   *   channels,
   *   tools: { ...channels.getTools() },
   * });
   * ```
   *
   * Replies don't need a tool: the agent's response streams back to the
   * channel through the output processor.
   */
  getTools(): Record<string, unknown> {
    if (!this.toolsEnabled) return {};
    return this.makeChannelTools();
  }

  /**
   * The conversation a channel tool call runs in, for `createChannelTools`.
   * @internal
   */
  async __resolveToolScope(
    context: { requestContext?: RequestContext; agent?: { threadId?: string } } | undefined,
    settings: ChannelToolsSettings,
  ): Promise<ChannelToolScope> {
    const { adapter, threadId } = await this.getAdapterFromContext(context ?? {});
    if (!this.chat) throw new Error('Channels are not initialized yet.');
    const platform = Object.keys(this.adapters).find(key => this.adapters[key] === adapter) ?? adapter.name;
    return createChannelToolScope({ chat: this.chat, adapter, platform, threadId, settings });
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  /**
   * Resolve the adapter and chat thread for the current conversation. A run
   * started by an inbound message carries them on request context. Any other
   * run (a schedule, Studio, a woken run) finds them through its memory
   * thread's persisted channel coordinates, the same way
   * `ChatChannelOutputProcessor` posts its reply.
   */
  private async getAdapterFromContext(context: {
    requestContext?: RequestContext;
    agent?: { threadId?: string };
  }): Promise<{ adapter: Adapter; threadId: string }> {
    const channel = context.requestContext?.get('channel') as ChannelContext | undefined;
    if (channel?.platform && channel.threadId) {
      const adapter = this.adapters[channel.platform];
      if (!adapter) {
        throw new Error(`No adapter registered for platform "${channel.platform}"`);
      }
      return { adapter, threadId: channel.threadId };
    }
    const memoryThreadId =
      context.agent?.threadId ?? parseMemoryRequestContext(context.requestContext)?.thread?.id ?? undefined;
    const render = memoryThreadId ? await this.buildRenderContextForThread(memoryThreadId) : null;
    if (!render) {
      throw new Error('No channel context — cannot determine platform or thread');
    }
    return { adapter: render.adapter, threadId: render.chatThread.id };
  }

  /**
   * Derive the three per-event shapes we hand off to downstream systems from one set of
   * inputs. Keeping this in one place ensures the LLM (`attributes`), input processors
   * (`requestContext`), and memory (`metadata`) all see consistent author / thread facts.
   *
   *   - `channelContext` — goes on `requestContext` under the 'channel' key, consumed by
   *     `ChatChannelProcessor` and other input processors.
   *   - `attributes` — serialized as XML on the user message element the LLM sees (e.g. on
   *     `<user messageId=... authorId=... />`). Strings only.
   *   - `providerOptions` — written to the stored message's `content.providerMetadata`
   *     under `mastra.channels.<platform>` so UI/query callers can read author/channel
   *     facts off the message (e.g. show a Slack icon + author name) without unpacking
   *     the signal envelope. The LLM ignores `providerOptions.mastra.*` since only
   *     provider-keyed entries (openai, anthropic, …) are forwarded to the model.
   */
  /**
   * Resolve the external thread id to use when looking up a Mastra thread for
   * a tool-approval flow. Dispatches to per-platform compat shims that work
   * around quirks in how adapters surface threading on inbound action events.
   * Add new platform branches here as their compat shims land in `./compat/*`.
   */
  private resolveExternalThreadId(params: { platform: string; chatThread: Thread; messageId?: string }): string {
    const { platform, chatThread, messageId } = params;
    const adapter = this.adapters[platform];
    if (!adapter) return chatThread.id;

    switch (platform) {
      case 'slack':
        return (
          resolveSlackTopLevelThreadId({ platform, adapter, chatThreadId: chatThread.id, messageId }) ?? chatThread.id
        );
      default:
        return chatThread.id;
    }
  }

  /**
   * Resolve the bot's current profile display name through the adapter, once per platform and bot user.
   * Keyed by `botUserId` because one adapter can serve several installations, each with its own bot.
   * Adapters may report a stale handle as `userName` (e.g. Slack `auth.test` keeps the original
   * username after an app rename) while inbound mentions render the current display name.
   */
  private resolveBotDisplayName(platform: string): Promise<string | undefined> {
    const adapter = this.adapters[platform]!;
    const botUserId = adapter.botUserId;
    if (!botUserId || !adapter.getUser) return Promise.resolve(undefined);

    const key = `${platform}:${botUserId}`;
    const cached = this.botDisplayNames.get(key);
    if (cached) return cached;

    const pending = adapter.getUser(botUserId).then(
      user => {
        const name = user?.userName || user?.fullName || undefined;
        if (!name) this.botDisplayNames.delete(key);
        return name;
      },
      err => {
        this.botDisplayNames.delete(key);
        this.log('debug', 'Failed to resolve bot display name', { platform, error: err });
        return undefined;
      },
    );
    this.botDisplayNames.set(key, pending);
    return pending;
  }

  private async buildEventContext(params: {
    chatThread: Thread;
    platform: string;
    eventType: string;
    messageId: string | undefined;
    actor: { userId: string; userName?: string; fullName?: string; isBot?: boolean | 'unknown' };
  }): Promise<{
    channelContext: ChannelContext;
    attributes: Record<string, string | undefined>;
    providerOptions: MastraProviderMetadata;
  }> {
    const { chatThread, platform, eventType, messageId, actor } = params;
    const adapter = this.adapters[platform]!;
    const botUserId = adapter.botUserId;
    const botMention = botUserId ? chatThread.mentionUser(botUserId) : undefined;
    const actorName = actor.fullName || actor.userName;
    const actorMention = actor.userId ? chatThread.mentionUser(actor.userId) : undefined;
    const displayName = await this.resolveBotDisplayName(platform);
    const botDisplayName = displayName && displayName !== adapter.userName ? displayName : undefined;

    const channelContext: ChannelContext = {
      platform,
      eventType,
      isDM: chatThread.isDM,
      threadId: chatThread.id,
      channelId: chatThread.channelId,
      messageId,
      userId: actor.userId,
      userName: actorName,
      botUserId,
      botUserName: adapter.userName,
      ...(botDisplayName ? { botDisplayName } : {}),
      botMention,
    };

    // Attributes: short, flat, strings only — they're rendered as XML attrs on the signal.
    // `platform` tells the model this message came in over the channel, not from another
    // client on the same thread. In DMs the author is stable for the whole conversation
    // (already in the system message), so we keep the rest minimal to avoid noise on every turn.
    const attributes: Record<string, string | undefined> = { platform, messageId };
    if (!chatThread.isDM) {
      attributes.authorName = actorName;
      attributes.authorId = actor.userId;
      attributes.authorMention = actorMention;
      if (actor.isBot) attributes.isBot = 'true';
    }

    const providerOptions: MastraProviderMetadata = {
      mastra: {
        channels: {
          [platform]: {
            ...(messageId !== undefined ? { messageId } : {}),
            author: {
              userId: actor.userId,
              ...(actor.userName !== undefined ? { userName: actor.userName } : {}),
              ...(actor.fullName !== undefined ? { fullName: actor.fullName } : {}),
              ...(actorMention !== undefined ? { mention: actorMention } : {}),
              ...(actor.isBot !== undefined ? { isBot: actor.isBot } : {}),
            },
          },
        },
      },
    };

    return { channelContext, attributes, providerOptions };
  }

  /**
   * Default handler behind Chat SDK's onDirectMessage, onNewMention, and
   * onSubscribedMessage. Dispatches one sender's run (the message plus that
   * sender's earlier batched messages in `skipped`), streaming the Mastra agent
   * response and updating the channel message in real-time via edits. Never
   * throws to the host: run failures are logged or posted by `handleRunError`.
   */
  private async handleChatMessage(
    chatThread: Thread,
    message: Message,
    mastra: Mastra,
    requestContext: RequestContext,
    signalMetadata: Record<string, unknown>,
    skipped: readonly Message[] = [],
    batchIds?: ReadonlySet<string>,
    eventType?: ChannelContext['eventType'],
  ): Promise<void> {
    try {
      await this.processChatMessage(
        chatThread,
        message,
        mastra,
        requestContext,
        signalMetadata,
        skipped,
        batchIds,
        eventType,
      );
    } catch (err) {
      await this.handleRunError(chatThread, message, err, requestContext);
    }
  }

  private async handleRunError(
    chatThread: Thread,
    message: Message,
    err: unknown,
    requestContext: RequestContext,
  ): Promise<void> {
    const error = err instanceof Error ? err : new Error(String(err));
    // A refused request is not a malfunction: the host decided this sender
    // gets nothing. Log it and stop — posting would echo the host's
    // authorization message into the chat thread and confirm the bot is
    // present to a sender who was just turned away.
    if (err instanceof ChannelSessionRejectedError) {
      this.log('info', 'Session resolver refused the message', {
        platform: chatThread.adapter.name,
        threadId: chatThread.id,
        messageId: message.id,
        authorId: message.author?.userId,
        reason: error.message,
      });
      return;
    }
    let loggedError;
    try {
      const message = extractErrorMessage(err);
      const cause =
        typeof err === 'object' && err !== null && 'cause' in err ? extractErrorMessage(err.cause) : undefined;
      const { id, domain, category } = err instanceof MastraError ? err : {};
      loggedError = {
        message: typeof message === 'string' && message.length > 0 ? message : 'Unknown error',
        ...(typeof id === 'string' ? { code: id } : {}),
        ...(typeof domain === 'string' ? { domain } : {}),
        ...(typeof category === 'string' ? { category } : {}),
        ...(typeof cause === 'string' && cause.length > 0 ? { cause: { message: cause } } : {}),
      };
    } catch {
      loggedError = { message: 'Error details unavailable' };
    }
    const diagnostic = {
      platform: chatThread.adapter.name,
      threadId: chatThread.id,
      messageId: message.id,
      authorId: message.author?.userId,
      error: loggedError,
    };
    this.log('error', `Error handling message ${JSON.stringify(diagnostic)}`, diagnostic);
    try {
      const adapterConfig = this.adapterConfigs[chatThread.adapter.name];
      const formatted = adapterConfig?.formatError?.(error, { requestContext });
      const errorMessage = formatted === undefined ? `❌ Error: ${error.message}` : formatted;
      if (errorMessage !== null) await chatThread.post(errorMessage);
    } catch (postErr) {
      this.log('warn', 'Failed to post error message to thread', {
        platform: chatThread.adapter.name,
        threadId: chatThread.id,
        error: postErr,
      });
    }
  }

  private async processChatMessage(
    chatThread: Thread,
    message: Message,
    mastra: Mastra,
    requestContext: RequestContext,
    signalMetadata: Record<string, unknown> = {},
    skipped: readonly Message[] = [],
    historyExcludeIds: ReadonlySet<string> = new Set([...skipped, message].map(m => m.id)),
    eventType: ChannelContext['eventType'] = chatThread.isDM ? 'message' : 'mention',
  ): Promise<void> {
    const platform = chatThread.adapter.name;
    // Messages batched by a concurrency strategy, oldest first, then the current one.
    const batch = [...skipped, message].filter(m => !this.isContentlessMessage(m));

    // Some adapters lift platform side-channel events (read receipts, delivery
    // acks) into inbound messages carrying no text and no attachments. Running
    // the agent on nothing still produces a reply, which produces another
    // receipt, which wakes the agent again — a self-sustaining loop. There is
    // nothing to answer here, so drop it before any thread, memory, or run
    // work happens. Custom handlers run ahead of this and still see the
    // message if they want it.
    if (batch.length === 0) {
      this.log('debug', 'Skipping message with no text and no attachments', {
        platform,
        messageId: message.id,
      });
      return;
    }

    const { channelContext, attributes, providerOptions } = await this.buildEventContext({
      chatThread,
      platform,
      eventType,
      messageId: message.id,
      actor: message.author,
    });
    // `eventType` stays 'mention' for subscribed-thread messages too, so mark
    // the ones that actually tag the bot; the prompt tells the model to always
    // answer those.
    if (!chatThread.isDM && batch.some(m => m.isMention)) attributes.mentioned = 'true';

    // NOTE: `requestContext` is constructed per message at the handler boundary
    // (see `beginMessage` in initialize) so a custom handler can contribute to
    // it — e.g. stamping the tenant — before the run dispatches. Core only
    // enriches it here. Set it before thread mapping and attachments: the
    // workspace caches the filesystem it resolves per request context, so a
    // channel-aware resolver must see the channel on its first call, even
    // from a resolveResourceId/resolveThreadId hook.
    requestContext.set('channel', channelContext);

    // Map to a Mastra thread for memory/history.
    // chatThread.id encodes channel + threadTs, so it's stable per conversation:
    // each Slack thread (including top-level DM, DM thread reply, channel mention, and
    // channel thread reply) gets its own mastra thread.
    const externalThreadId = chatThread.id;
    const defaultResourceId = `${platform}:${message.author.userId}`;
    const ownerResourceId = this.resolveChannelResourceId({
      platform,
      chatThread,
      message,
      defaultResourceId,
      requestContext,
    });
    // The author's resource ID for `getChannelRun`. A `resolveResourceId` hook only
    // runs when this message creates the thread, so otherwise it stays unknown.
    let authorResourceId = typeof ownerResourceId === 'string' ? ownerResourceId : undefined;
    const mastraThread = await this.getOrCreateThread({
      externalThreadId,
      channelId: chatThread.channelId,
      platform,
      // Lazily resolved: the hook only runs when we're actually creating a new
      // thread, never when reusing an existing one (which keeps its stored owner).
      resourceId:
        typeof ownerResourceId === 'string'
          ? ownerResourceId
          : async () => (authorResourceId = await ownerResourceId()),
      // Same laziness for the thread id hook; it runs after the resourceId
      // resolves so hosts can align the two (e.g. thread id = session id).
      threadId: this.resolveThreadId
        ? (resourceId: string, defaultThreadId: string) =>
            this.resolveThreadId!({
              platform,
              thread: chatThread,
              message,
              resourceId,
              defaultThreadId,
              requestContext,
            })
        : undefined,
      onCreate: () => markNewChannelThread(requestContext),
      mastra,
    });

    // Use the thread's resourceId for memory, not the current message author.
    // In multi-user threads (e.g. Slack channels), the thread is owned by whoever
    // started it. Other participants' messages are still part of that thread's history.
    const threadResourceId = mastraThread.resourceId;
    const threadMemory = { thread: mastraThread.id, resource: threadResourceId };
    // Resolved once so history, attachments, and execution all use the same
    // agent, and a failing hook stops the event before anything is persisted.
    const agent = await this.getThreadDispatchAgent(threadMemory, requestContext);

    if (!message.author.isMe) {
      await this.rememberThreadFacts(mastraThread, chatThread, message, mastra).catch(error =>
        this.log('warn', `Could not record channel facts on thread ${mastraThread.id}: ${String(error)}`),
      );
    }

    // On a non-DM first mention (not yet subscribed), persist the platform
    // thread's prior messages into the Mastra thread as individual attributed
    // user signals so the agent sees them as separate turns with their own
    // author, message id, timestamp and attachments. Once subscribed, memory
    // carries the history. Agents without memory can't persist rows, so they
    // keep receiving the history as one text block ahead of the trigger.
    let legacyHistoryBlock: string | undefined;
    const maxMessages = this.threadContext.maxMessages ?? 10;
    if (maxMessages > 0 && !chatThread.isDM) {
      const alreadySubscribed = await chatThread.isSubscribed();
      if (!alreadySubscribed) {
        const logContext = {
          platform,
          threadId: chatThread.id,
          mastraThreadId: mastraThread.id,
          messageId: message.id,
        };
        this.log('debug', 'Fetching thread history for first mention', { ...logContext, maxMessages });
        const history = await collectThreadHistory(chatThread, historyExcludeIds, maxMessages, this.log.bind(this));
        this.log('debug', 'Fetched thread history', {
          ...logContext,
          fetched: history.recent.length + (history.root ? 1 : 0),
          omitted: formatOmittedCount(history),
        });
        const hasHistory = history.root !== undefined || history.recent.length > 0;
        if (hasHistory) {
          const persisted = await this.persistThreadHistorySignals({
            buildSignals: () =>
              this.buildThreadHistorySignals({
                history,
                chatThread,
                platform,
                mastraThread,
                agent,
                requestContext,
              }),
            agent,
            requestContext,
            thread: mastraThread,
            memory: threadMemory,
            logContext,
          });
          if (!persisted) legacyHistoryBlock = formatLegacyHistoryBlock(history, chatThread, platform);
        }
      } else {
        this.log('debug', 'Skipping thread history fetch, thread already subscribed', {
          platform,
          threadId: chatThread.id,
          mastraThreadId: mastraThread.id,
          messageId: message.id,
        });
      }
    }

    const messageTexts = batch.map(m => messageText(m));
    const text = [legacyHistoryBlock, ...messageTexts].filter(Boolean).join('\n\n');
    const attachments = batch.flatMap(m => m.attachments ?? []).filter(a => a.url || a.fetchData);
    this.log('debug', 'Attachments', {
      platform,
      threadId: chatThread.id,
      count: attachments.length,
      attachments: attachments.map(a => ({
        type: a.type,
        mimeType: a.mimeType,
        url: a.url,
        hasData: !!a.fetchData,
      })),
    });
    const parts: Exclude<AgentSignalContents, string> = [
      { type: 'text', text },
      ...(await this.attachmentsToParts(attachments, requestContext, agent)),
    ];

    // Promote URLs in message text to file parts based on `inlineLinks` config.
    if (this.inlineLinkRules && text) {
      const urls = extractUrls(text);
      for (const url of urls) {
        const rule = findInlineLinkRule(url, this.inlineLinkRules);
        if (!rule) continue;

        if (rule.forcedMimeType) {
          // Object entry with forced mime type — skip HEAD, always promote.
          parts.push({ type: 'file', data: url, mediaType: rule.forcedMimeType });
        } else {
          // String entry — HEAD to determine Content-Type, then check inlineMedia.
          const contentType = await headContentType(url, this.logger);
          if (contentType && this.shouldInline(contentType)) {
            parts.push({ type: 'file', data: url, mediaType: contentType });
          }
        }
      }
    }

    // Route the message through the agent's signal pipeline. The subscription is opened
    // lazily on first message per Mastra thread so any signals — ours or others sent to the
    // same thread — render through a single consumer. sendSignal then either delivers the
    // message into an already-running agent loop or wakes the thread with an idle stream
    // using the same options we used to pass to agent.stream().
    const adapterConfig = this.adapterConfigs[platform];
    // Auto-approve suspended tools when there's no way to render an
    // approval card with buttons. Block Kit cards have buttons; plain
    // `'text'` mode has only a "reply approve/deny" hint with no
    // first-class affordance, so we auto-approve to avoid getting stuck.
    const { resolved: toolDisplay, fn: toolDisplayFn } = this.resolveToolDisplay(
      platform,
      adapterConfig?.toolDisplay,
      this.resolveStreaming(adapterConfig?.streaming).enabled,
      adapterConfig?.cards,
      adapterConfig?.formatToolCall,
    );
    const canRenderApprovalButtons =
      toolDisplayFn !== undefined ||
      toolDisplay === 'cards' ||
      toolDisplay === 'timeline' ||
      toolDisplay === 'grouped' ||
      // `'hidden'` still posts approval cards, but only adapters with
      // interactive buttons can act on them. Button-less surfaces (SMS,
      // iMessage, custom gateways) must auto-resume or the thread gets stuck.
      (toolDisplay === 'hidden' && (adapterConfig?.approvalButtons ?? APPROVAL_BUTTON_PLATFORMS.has(platform)));

    this.log('info', 'Tool approval config', {
      platform,
      toolDisplay,
      toolDisplayFn: !!toolDisplayFn,
      canRenderApprovalButtons,
      autoResumeSuspendedTools: canRenderApprovalButtons ? undefined : true,
    });

    // Stash the per-event render deps so `ChatChannelOutputProcessor` can
    // route the agent's stream to the chat platform. The processor opens an
    // async queue on the first chunk and hands the iterable to the existing
    // streaming/static driver. This replaces the previous per-thread
    // subscription consumer: rendering now happens inline with the run that
    // produces the chunks, so only the Lambda that won the wake race
    // (signals reservation) renders the reply.
    const renderContext = this._buildRenderContext(chatThread, platform, {
      requesterId: message.author?.userId,
      actor: channelActor(message.author),
      actorResourceId: authorResourceId,
    });
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, renderContext);

    void chatThread.subscribe().catch(err => {
      this.log('debug', 'chatThread.subscribe failed', { platform, threadId: chatThread.id, error: err });
    });

    // When the message is text-only, pass the bare string to the signal pipeline.
    // Otherwise pass the parts array directly — both shapes match AgentSignalContents.
    const signalContents: AgentSignalContents = parts.length === 1 && parts[0]?.type === 'text' ? parts[0].text : parts;

    await this.dispatchInboundMessage({
      signalContents,
      attributes,
      signalMetadata,
      providerOptions,
      requestContext,
      thread: mastraThread,
      memory: threadMemory,
      agent,
      autoResumeSuspendedTools: canRenderApprovalButtons ? undefined : true,
    });
  }

  /** A message with neither text nor attachments gives the agent nothing to run on. */
  private isContentlessMessage(message: Message): boolean {
    if (message.attachments?.length) return false;
    if (message.text?.trim()) return false;
    return !messageText(message)?.trim();
  }

  /**
   * Route attachments based on `inlineMedia` config (see DEFAULT_INLINE_MEDIA_TYPES).
   * Inline types are sent as file parts (the LLM adapter converts image/* to
   * image content automatically). Non-inline text-like types (text/*, JSON,
   * YAML, XML, …) that come with an authenticated `fetchData` are decoded and
   * sent as text. Other non-inline types are described as text
   * metadata so the agent is aware of them without crashing models that
   * reject unsupported media (e.g. OpenAI rejects video/mp4). When the agent
   * has a writable workspace, those with `fetchData` are saved there and the
   * description carries the workspace path instead of the URL.
   */
  private async attachmentsToParts(
    attachments: Attachment[],
    requestContext: RequestContext,
    agent: ChannelAgent,
  ): Promise<Exclude<AgentSignalContents, string>> {
    const parts: Exclude<AgentSignalContents, string> = [];
    let filesystem: Promise<WorkspaceFilesystem | undefined> | undefined;
    for (const att of attachments) {
      if (!att.url && !att.fetchData) continue;
      const mimeType = att.mimeType || (att.type === 'image' ? 'image/png' : undefined);
      if (!mimeType) continue;

      const inline = this.shouldInline(mimeType);
      const filename = att.name || att.url?.split('/').pop() || 'file';
      if (inline) {
        let data: string | undefined;
        let fetchFailed = false;
        if (att.fetchData) {
          // Prefer authenticated fetch (e.g. Slack CDN requires auth)
          try {
            const buf = await att.fetchData();
            const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
            const base64 = Buffer.from(bytes).toString('base64');
            data = `data:${mimeType};base64,${base64}`;
          } catch (err) {
            this.log('warn', 'Attachment fetchData failed', { mimeType, error: err });
            fetchFailed = true;
          }
        } else {
          // Public URL (e.g. Discord CDN) — let the provider fetch directly
          data = att.url;
        }
        if (data) {
          parts.push({
            type: 'text',
            text: `[Attached ${mimeType} file${att.name ? `: ${att.name}` : ''}]`,
          });
          parts.push({
            type: 'file',
            data,
            mediaType: mimeType,
            ...(att.name ? { filename: att.name } : {}),
          });
        } else if (fetchFailed) {
          parts.push({
            type: 'text',
            text: `[Attachment unavailable: ${filename} (${mimeType}) — the file could not be loaded, it may have been deleted before processing]`,
          });
        }
      } else if (
        att.fetchData &&
        isTextMimeType(mimeType) &&
        !(att.size !== undefined && att.size > MAX_ATTACHMENT_DOWNLOAD_BYTES)
      ) {
        // Text-like files behind an authenticated fetch (e.g. Slack's
        // url_private) are decoded and handed to the agent as text, since the
        // URL alone is unreadable without the adapter's credentials.
        try {
          const buf = await att.fetchData();
          const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
          const truncated = bytes.byteLength > MAX_TEXT_ATTACHMENT_BYTES;
          const content = new TextDecoder().decode(truncated ? bytes.subarray(0, MAX_TEXT_ATTACHMENT_BYTES) : bytes);
          parts.push({
            type: 'text',
            text:
              `[Attached file: ${filename} (${mimeType})]\n${content}` +
              (truncated
                ? `\n[Truncated: showing the first ${MAX_TEXT_ATTACHMENT_BYTES} of ${bytes.byteLength} bytes]`
                : ''),
          });
        } catch (err) {
          this.log('warn', 'Attachment fetchData failed', { mimeType, error: err });
          parts.push({
            type: 'text',
            text: `[Attachment unavailable: ${filename} (${mimeType}) — the file could not be loaded, it may have been deleted before processing]`,
          });
        }
      } else {
        // Binary files behind an authenticated fetch (e.g. Slack's url_private)
        // go to the workspace so tools can open them. The URL stays as the
        // fallback: some adapters with fetchData (Discord) have public URLs.
        let savedPath: string | undefined;
        if (att.fetchData && !(att.size !== undefined && att.size > MAX_ATTACHMENT_DOWNLOAD_BYTES)) {
          filesystem ??= this.resolveAttachmentFilesystem(requestContext, agent);
          const fs = await filesystem;
          if (fs) savedPath = await this.saveAttachmentToWorkspace(fs, att, att.fetchData, filename, mimeType);
        }
        parts.push({
          type: 'text',
          text: savedPath
            ? `[Attached file: ${filename} (${mimeType}) — saved in the workspace at ${savedPath}]`
            : `[Attached file: ${filename} (${mimeType})${att.url ? ` — ${att.url}` : ''}]`,
        });
      }
    }
    return parts;
  }

  /**
   * The agent's workspace filesystem when one is configured and writable, and
   * the workspace lets the agent write files without approval. Saving follows
   * the same policy as the write tool so a deployer who disables or gates
   * writes doesn't get channel participants' files written anyway.
   */
  private async resolveAttachmentFilesystem(
    requestContext: RequestContext,
    agent: ChannelAgent,
  ): Promise<WorkspaceFilesystem | undefined> {
    try {
      const workspace = await agent?.getWorkspace?.({ requestContext });
      if (!workspace) return undefined;
      const writeConfig = await resolveToolConfig(workspace.getToolsConfig(), WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE, {
        requestContext: Object.fromEntries(requestContext.entries()),
        workspace,
      });
      if (!writeConfig.enabled || writeConfig.requireApproval !== false) return undefined;
      const fs = await workspace.resolveFilesystem({ requestContext });
      return fs && !fs.readOnly ? fs : undefined;
    } catch (err) {
      this.log('warn', 'Could not resolve the agent workspace for attachments', { error: err });
      return undefined;
    }
  }

  /**
   * Save an attachment under `channel-attachments/<hash>/<name>` (inside the
   * first writable mount of a composite filesystem) and return
   * the path, or undefined when it cannot be downloaded or written, or when
   * it would push the folder over `maxAttachmentStorageBytes`. The folder
   * hashes the URL so history walks reuse a saved file without refetching;
   * attachments without a URL hash their downloaded bytes, so different
   * files never share a path.
   */
  private async saveAttachmentToWorkspace(
    fs: WorkspaceFilesystem,
    att: Attachment,
    fetchData: () => Promise<Buffer | ArrayBuffer>,
    filename: string,
    mimeType: string,
  ): Promise<string | undefined> {
    const dir = attachmentDirFor(fs);
    if (!dir) return undefined;
    const safeName = filename.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '') || 'file';
    const pathFor = (source: string | Uint8Array) =>
      `${dir}/${createHash('sha256').update(source).digest('hex').slice(0, 16)}/${safeName}`;
    const limit = this.maxAttachmentStorageBytes;
    const overLimit = (used: number, size: number) => {
      if (used + size <= limit) return false;
      this.log('warn', 'Attachment storage limit reached, not saved', { mimeType, bytes: size, used, limit });
      return true;
    };
    try {
      if (att.url && (await fs.exists(pathFor(att.url)))) return pathFor(att.url);
      const used = await storedAttachmentBytes(fs, dir);
      if (att.size !== undefined && overLimit(used, att.size)) return undefined;
      const buf = await fetchData();
      const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
      if (bytes.byteLength > MAX_ATTACHMENT_DOWNLOAD_BYTES) {
        this.log('warn', 'Attachment exceeds the download ceiling, not saved', { mimeType, bytes: bytes.byteLength });
        return undefined;
      }
      const path = pathFor(att.url ?? bytes);
      if (!att.url && (await fs.exists(path))) return path;
      if (overLimit(used, bytes.byteLength)) return undefined;
      await fs.writeFile(path, bytes, { recursive: true, mimeType });
      return path;
    } catch (err) {
      this.log('warn', 'Attachment could not be saved to the workspace', { mimeType, error: err });
      return undefined;
    }
  }

  /**
   * Build the history rows, in order: root, gap marker (when messages were
   * omitted), then the recent window oldest first. Each row carries the same
   * attribution the live path emits plus `source: 'thread-history'`, its
   * platform timestamp, and its attachments routed like live attachments.
   */
  private async buildThreadHistorySignals(args: {
    history: ThreadHistoryWindow;
    chatThread: Thread;
    platform: string;
    mastraThread: Pick<StorageThreadType, 'id'>;
    agent: ChannelAgent;
    requestContext: RequestContext;
  }): Promise<AgentSignalInput[]> {
    const { history, chatThread, platform, mastraThread, agent, requestContext } = args;
    const ordered: Array<{ message: Message; gapAfter: boolean }> = [];
    if (history.root) ordered.push({ message: history.root, gapAfter: history.omitted > 0 });
    for (const message of history.recent) ordered.push({ message, gapAfter: false });

    const signals: AgentSignalInput[] = [];
    // Rows without a valid platform timestamp get monotonic fallbacks. The
    // base is the earliest real timestamp in the window (so an untimestamped
    // first row cannot land after later rows), else "now" minus the row count
    // so every row still precedes the trigger. Timestamps are also clamped
    // nondecreasing so MessageList's createdAt sort keeps thread order.
    const validDateSent = (message: Message): Date | undefined => {
      const dateSent = message.metadata?.dateSent;
      return dateSent instanceof Date && !Number.isNaN(dateSent.getTime()) ? dateSent : undefined;
    };
    const earliest = Math.min(...ordered.map(({ message }) => validDateSent(message)?.getTime() ?? Infinity));
    let previousCreatedAt = new Date((Number.isFinite(earliest) ? earliest : Date.now()) - ordered.length - 2);
    const resolveCreatedAt = (message: Message): Date => {
      const valid = validDateSent(message);
      previousCreatedAt =
        valid && valid.getTime() > previousCreatedAt.getTime() ? valid : new Date(previousCreatedAt.getTime() + 1);
      return previousCreatedAt;
    };

    for (const { message, gapAfter } of ordered) {
      const createdAt = resolveCreatedAt(message);
      const text = messageText(message);
      const parts: Exclude<AgentSignalContents, string> = [
        ...(text ? [{ type: 'text' as const, text }] : []),
        ...(await this.attachmentsToParts(message.attachments ?? [], requestContext, agent)),
      ];
      if (parts.length > 0) {
        const { attributes, providerOptions } = await this.buildEventContext({
          chatThread,
          platform,
          eventType: 'mention',
          messageId: message.id,
          actor: message.author,
        });
        signals.push({
          id: `thread-history:${mastraThread.id}:${message.id}`,
          type: 'user',
          tagName: 'user',
          contents: parts.length === 1 && parts[0]?.type === 'text' ? parts[0].text : parts,
          attributes: { ...attributes, source: 'thread-history' },
          providerOptions,
          createdAt,
        });
      }
      if (gapAfter) {
        const omitted = formatOmittedCount(history);
        previousCreatedAt = new Date(createdAt.getTime() + 1);
        signals.push({
          id: `thread-history:${mastraThread.id}:gap`,
          type: 'user',
          tagName: 'user',
          contents: formatOmittedMarker(platform, omitted),
          attributes: { platform, source: 'thread-history', kind: 'gap', omitted },
          // Channel context without an author: clients render the platform
          // badge on the marker without attributing it to anyone.
          providerOptions: { mastra: { channels: { [platform]: {} } } },
          createdAt: previousCreatedAt,
        });
      }
    }
    return signals;
  }

  /**
   * Persist the history rows into the Mastra thread without waking the agent.
   * Returns `false` when the rows were not persisted (the agent has no
   * memory, or the write failed), in which case the caller falls back to the
   * legacy text block. History is only collected on the first mention; the
   * thread is subscribed right after, so a failure here is the only chance
   * the agent gets at this context. `buildSignals` downloads attachments, so
   * it is only called once persistence is known to be possible. A failure
   * building the rows logs and still returns `true`: the legacy block could
   * not be built from the same input either. The deterministic row ids keep
   * deliveries that race before the subscription lands from duplicating rows.
   *
   * The rows are written straight to memory in one batch rather than sent
   * through `agent.sendSignal(..., { behavior: 'persist' })`: the runtime
   * rebroadcasts every persisted signal as a short pseudo-run, and a thread
   * subscriber that observes it marks the thread active, so the trigger that
   * follows would attach to that pseudo-run instead of waking the agent.
   *
   * Overridden by `AgentControllerChannels`, which resolves memory through its
   * session's agent and never reads `this.agent`.
   */
  protected async persistThreadHistorySignals(args: {
    /** Builds the rows (downloads attachments); call only after deciding persistence is possible. */
    buildSignals: () => Promise<AgentSignalInput[]>;
    /** The agent selected for this event. */
    agent: ChannelAgent;
    requestContext: RequestContext;
    thread: StorageThreadType;
    memory: { thread: string; resource: string };
    /** Platform and message identifiers for log lines. */
    logContext: ThreadHistoryLogContext;
  }): Promise<boolean> {
    const memory = await args.agent.getMemory({ requestContext: args.requestContext });
    if (!memory) return false;
    return this.saveThreadHistorySignals({ ...args, memory, target: args.memory });
  }

  /**
   * Builds the rows and writes them to `memory` in one batch. Never throws.
   * Returns `false` only when the write itself failed. The rows may then be
   * missing, so the caller falls back to the legacy text block; a store that
   * applied part of the batch before failing shows some history twice, which
   * beats losing it.
   */
  protected async saveThreadHistorySignals(args: {
    buildSignals: () => Promise<AgentSignalInput[]>;
    memory: MastraMemory;
    target: { thread: string; resource: string };
    logContext: ThreadHistoryLogContext;
  }): Promise<boolean> {
    const { platform } = args.logContext;
    let signals: AgentSignalInput[];
    try {
      signals = await args.buildSignals();
    } catch (err) {
      this.log('warn', 'Failed to build thread history messages', {
        ...args.logContext,
        error: err,
      });
      return true;
    }
    if (signals.length === 0) return true;
    try {
      await args.memory.saveMessages({
        messages: signals.map(signal =>
          createSignal(signal).toDBMessage({ resourceId: args.target.resource, threadId: args.target.thread }),
        ),
      });
      this.log('debug', 'Persisted thread history', { ...args.logContext, rows: signals.length });
      return true;
    } catch (err) {
      this.log('warn', 'Failed to persist thread history messages', {
        ...args.logContext,
        rows: signals.length,
        error: err,
      });
      return false;
    }
  }

  /**
   * Build the per-event render dependencies stashed on `requestContext` for
   * `ChatChannelOutputProcessor`. Captures the adapter, driver mode,
   * tool-display config, approval-card stash callbacks, and the typing-status
   * wrapper as a callable so the processor can apply it after the queue is
   * created. The returned object is plain data — no streams, no promises —
   * so it's safe to stash on `requestContext` for the processor to read later.
   *
   * @internal Used by `processChatMessage` and the approve/decline paths.
   */
  _buildRenderContext(
    chatThread: Thread,
    platform: string,
    {
      approvalContext,
      requesterId,
      actor,
      actorResourceId,
    }: Pick<ChannelRunRenderContext, 'approvalContext' | 'actor' | 'actorResourceId'> & { requesterId?: string } = {},
  ): ChannelRunRenderContext {
    const adapter = this.adapters[platform]!;
    const adapterConfig = this.adapterConfigs[platform];
    const streaming = this.resolveStreaming(adapterConfig?.streaming);
    const { resolved: toolDisplay, fn: toolDisplayFn } = this.resolveToolDisplay(
      platform,
      adapterConfig?.toolDisplay,
      streaming.enabled,
      adapterConfig?.cards,
      adapterConfig?.formatToolCall,
    );

    const typingGate = { active: false };

    const onApprovalPosted = (toolCallId: string, record: PendingApprovalRecord) => {
      this.pendingApprovalCards.set(toolCallId, { ...record, requesterId: record.requesterId ?? requesterId });
    };
    const getPendingApproval = (id: string) => this.pendingApprovalCards.get(id);
    const takePendingApproval = (id: string) => {
      const r = this.pendingApprovalCards.get(id);
      if (r) this.pendingApprovalCards.delete(id);
      return r;
    };

    return markChannelRunContext({
      adapter,
      chatThread,
      platform,
      streaming,
      toolDisplay,
      toolDisplayFn,
      channelToolNames: this.channelToolNames,
      resumesTools: this.resumesTools(),
      logger: this.logger,
      onApprovalPosted,
      getPendingApproval,
      takePendingApproval,
      wrapStream: stream => this.withTypingStatus(stream, chatThread, platform, adapterConfig, typingGate),
      typingGate,
      formatError: adapterConfig?.formatError,
      textFormat: adapterConfig?.textFormat,
      textDisplay: adapterConfig?.textDisplay,
      generativeUI: platform === 'slack' && adapterConfig?.generativeUI === true,
      onAbort: adapterConfig?.onAbort,
      approvalContext,
      actor,
      actorResourceId,
    });
  }

  /**
   * Whether a `tool-call-approval` chunk for `toolName` should render
   * Approve/Deny controls in the chat. The base class always renders them;
   * subclasses that resolve approval policy themselves (e.g. an agent
   * controller auto-approving `allow` tools) return `false` when no human
   * decision is actually pending.
   *
   * @internal
   */
  async shouldRenderToolApproval(_requestContext: RequestContext | undefined, _toolName: string): Promise<boolean> {
    return true;
  }

  /**
   * Reconstruct a {@link ChatChannelRenderContext} for a Mastra thread that is
   * backed by a channel, without an inbound platform event.
   *
   * The inbound webhook paths (`processChatMessage`, approve/decline) stash a
   * render context on `requestContext` because they already hold the live
   * `Thread` handle from `event.thread`. Runs that did NOT originate from a
   * platform message (schedule fires, Studio, custom UI, user code) have no such
   * handle, so `ChatChannelOutputProcessor` calls this to rebuild it from the
   * thread's persisted channel coordinates.
   *
   * Returns `null` when the thread is not channel-backed (no `channel_platform`
   * metadata) or its platform adapter isn't configured on this instance — the
   * processor then passes the run through untouched.
   *
   * Delegates to the same {@link _buildRenderContext} used by the inbound paths,
   * so both paths produce an identical render context (single source of truth).
   * The only per-fire inputs are `platform` (a persisted string) and the live
   * `Thread` handle, which the Chat SDK materializes from the stored external id
   * via `chat.thread(externalThreadId)`.
   */
  async buildRenderContextForThread(threadId: string): Promise<ChatChannelRenderContext | null> {
    return (await this.loadChannelThread(threadId))?.render ?? null;
  }

  /**
   * The channel context and render context for a run on a channel-backed
   * thread that did not start from a platform message. The channel context is
   * built exactly as an inbound message's would be, around the thread's last
   * sender, so `ChatChannelProcessor` gives both kinds of run the same system
   * prompt and a host switching between them keeps its prompt cache.
   */
  async buildChannelContextForThread(
    threadId: string,
  ): Promise<{ channel: ChannelContext; render: ChatChannelRenderContext } | null> {
    const loaded = await this.loadChannelThread(threadId);
    if (!loaded) return null;
    const { render, sender } = loaded;
    const { channelContext } = await this.buildEventContext({
      chatThread: render.chatThread,
      platform: render.platform,
      eventType: 'thread',
      messageId: undefined,
      actor: sender?.author ?? { userId: '' },
    });
    return { channel: channelContext, render };
  }

  private async loadChannelThread(
    threadId: string,
  ): Promise<{ render: ChatChannelRenderContext; sender: LastSender | undefined } | null> {
    const mastra = this.getMastra();
    const storage = mastra?.getStorage();
    if (!storage) return null;

    const memoryStore = await storage.getStore('memory');
    if (!memoryStore) return null;

    const thread = await memoryStore.getThreadById({ threadId });
    if (!thread) return null;

    const platform = thread.metadata?.channel_platform;
    const externalThreadId = thread.metadata?.channel_externalThreadId;
    if (typeof platform !== 'string' || platform.length === 0) return null;
    if (typeof externalThreadId !== 'string' || externalThreadId.length === 0) return null;
    if (!this.adapters[platform]) return null;

    // `Mastra` starts initialization without awaiting it, so a run that starts right after the
    // agent is registered (a signal or schedule wake) can get here first.
    if (platform === 'slack' && !this.chat && this.initPromise) await this.initPromise.catch(() => {});
    const chat = this.chat;
    if (!chat) return null;

    const chatThread = chat.thread(externalThreadId);
    const sender = parseLastSender(thread.metadata?.[LAST_SENDER_KEY]);
    const storedIsDM = thread.metadata?.[IS_DM_KEY];
    const isDM = typeof storedIsDM === 'boolean' ? storedIsDM : chatThread.isDM;
    if (!sender && isDM === chatThread.isDM) return { render: this._buildRenderContext(chatThread, platform), sender };

    // Rebuild the thread the way an inbound message would: around the last
    // person who wrote in it, and with the DM flag the platform event carried
    // (not every adapter can tell from the id). Some adapters key behavior off
    // the current message: Slack only streams natively when it knows who the
    // reply is for, and otherwise posts and then edits in coarse chunks.
    const { Message: ChatMessage, ThreadImpl } = await getChatModule();
    const currentMessage =
      sender &&
      new ChatMessage({
        attachments: [],
        author: sender.author,
        formatted: { type: 'root', children: [] },
        id: '',
        metadata: { dateSent: new Date(), edited: false },
        raw: sender.raw,
        text: '',
        threadId: externalThreadId,
      });
    const rebuilt = new ThreadImpl({
      adapter: chatThread.adapter,
      channelId: chatThread.channelId,
      channelVisibility: chatThread.channelVisibility,
      ...(currentMessage ? { currentMessage } : {}),
      id: externalThreadId,
      isDM,
      stateAdapter: this.stateAdapter,
    });
    return { render: this._buildRenderContext(rebuilt, platform), sender };
  }

  /**
   * Remembers who last wrote in a channel-backed thread and whether it is a
   * DM, so a run on it that didn't start from a message gets the same prompt
   * and replies the same way an inbound one would (see
   * {@link buildChannelContextForThread}). Writes only when either changes.
   */
  private async rememberThreadFacts(
    thread: StorageThreadType,
    chatThread: Thread,
    message: Message,
    mastra: Mastra,
  ): Promise<void> {
    const sender = lastSenderOf(message);
    const metadata = (thread.metadata ?? {}) as Record<string, unknown>;
    if (
      JSON.stringify(metadata[LAST_SENDER_KEY]) === JSON.stringify(sender) &&
      metadata[IS_DM_KEY] === chatThread.isDM
    ) {
      return;
    }
    const memoryStore = await mastra.getStorage()?.getStore('memory');
    if (!memoryStore) return;
    // Only these two keys: the stores merge them into the latest metadata, so keys other
    // writers set meanwhile (reply claims, the reply reminder's clock) survive.
    await memoryStore.updateThreadMetadata({
      id: thread.id,
      update: () => ({ [LAST_SENDER_KEY]: sender, [IS_DM_KEY]: chatThread.isDM }),
    });
  }

  /**
   * Normalize the per-adapter `streaming` option (`boolean | { updateIntervalMs? }`)
   * into a flat `{ enabled, options }` shape so call-sites don't have to
   * re-derive both from the raw union.
   */
  private resolveStreaming(raw: StreamingConfig | undefined): {
    enabled: boolean;
    options?: { updateIntervalMs?: number };
  } {
    if (raw === undefined || raw === false) return { enabled: false };
    if (raw === true) return { enabled: true, options: {} };
    return { enabled: true, options: raw };
  }

  /**
   * Pass-through async generator that yields chunks unchanged but emits
   * typing-status updates (`startTyping`) along the way. Lives outside the
   * drivers so both drivers benefit from the same dedup + gate logic.
   *
   * The streaming driver flips `typingGate.active = true` while a
   * `StreamingPlan` post is in flight — Slack's `assistant.threads.setStatus`
   * (what `startTyping` maps to) only auto-clears on `chat.postMessage`, not
   * on `chat.stopStream`, so a status set during streaming would stick after
   * the run ends. The static driver leaves the gate `false` so typing works
   * normally in cards/hidden modes.
   *
   * When the run's stream ends, an empty status is sent to clear any status
   * left on the thread — set by this run or by a channel handler before it
   * dispatched — so runs that end without posting a message (e.g. terminated
   * by `stopWhen` on a tool call, or aborted) don't leave a stale status
   * pinned to the thread.
   */
  private async *withTypingStatus(
    stream: AsyncIterable<AgentChunkType<any>>,
    chatThread: Thread,
    platform: string,
    adapterConfig: ChannelAdapterConfig | undefined,
    typingGate: { active: boolean },
  ): AsyncGenerator<AgentChunkType<any>> {
    const typingStatusOption = adapterConfig?.typingStatus;
    const typingStatusFn: TypingStatusFn | null =
      typingStatusOption === false
        ? null
        : typeof typingStatusOption === 'function'
          ? typingStatusOption
          : defaultTypingStatus;

    let currentTypingStatus: string | undefined;

    try {
      for await (const chunk of stream) {
        if (typingStatusFn && !typingGate.active) {
          let result: ReturnType<TypingStatusFn>;
          try {
            const ctx: TypingStatusContext = {
              platform,
              threadId: chatThread.id,
              currentStatus: currentTypingStatus,
              channelTools: this.channelToolNames,
            };
            result = typingStatusFn(chunk, ctx);
          } catch (e) {
            this.log('debug', 'typingStatus function threw (continuing)', {
              platform,
              threadId: chatThread.id,
              error: e,
            });
            result = undefined;
          }
          if (typeof result === 'string' && result.length > 0 && result !== currentTypingStatus) {
            currentTypingStatus = result;
            chatThread.startTyping(result).catch(e => {
              this.log('debug', 'Typing indicator failed (best-effort)', {
                platform,
                threadId: chatThread.id,
                error: e,
              });
            });
          }
        }
        // Reset the dedup state on per-step run boundaries so the next step can
        // re-emit its first status even if it matches the previous step's last
        // status.
        if (chunk.type === 'finish' || chunk.type === 'error' || chunk.type === 'abort') {
          currentTypingStatus = undefined;
        }
        yield chunk;
      }
    } finally {
      // End of the run's stream (the session queue closed on the terminal
      // step-finish / error / abort, or the driver stopped consuming). Slack's
      // `assistant.threads.setStatus` only auto-clears on `chat.postMessage`,
      // so a status left by a run that never posted a message would stay
      // pinned on the thread indefinitely. Send an empty status to clear it —
      // a no-op when a post already cleared it. Clear even when this run's
      // stream set no status itself: a channel handler may have set one before
      // dispatching (e.g. an early "is thinking..." acknowledgement), and a
      // custom `typingStatus` that ignores every chunk of the run would never
      // replace it. Skip the clear while the streaming gate is active: the
      // in-flight streaming post clears the status when it completes.
      if (typingStatusFn && !typingGate.active) {
        chatThread.startTyping('').catch(e => {
          this.log('debug', 'Typing clear failed (best-effort)', { platform, threadId: chatThread.id, error: e });
        });
      }
    }
  }

  /**
   * Find a pending tool approval in Memory for a click that missed the
   * in-memory card cache (e.g. after a rebuild or restart). Results are cached
   * per card and concurrent lookups for the same card share one read, so
   * repeated clicks cannot each force a history scan.
   */
  private async lookupPersistedApproval(args: {
    mastra: Mastra;
    card: ApprovalCardKey;
    platform: string;
    /** A paused tool's card (`suspendedTools`) rather than an approval card (`pendingToolApprovals`). */
    suspended?: boolean;
    /** The tag of the paused tool's button that was clicked. */
    tag?: string;
    /** The run this instance saw post the card; see {@link readPersistedApproval}. */
    knownRunId?: string;
  }): Promise<{ result: ApprovalLookupResult; cached: boolean }> {
    const key = args.suspended ? suspendedCardKey(args.card, args.tag ?? '') : approvalCardKey(args.card);
    const cached = this.getApprovalLookup(key);
    if (cached) return { result: cached.result, cached: true };
    const inFlight = this.approvalLookupsInFlight.get(key);
    if (inFlight) return { result: await inFlight, cached: false };

    // Entries are per card, so a card posted later for a reused toolCallId
    // gets its own key and needs no invalidation.
    const promise = this.readPersistedApproval({
      mastra: args.mastra,
      platform: args.platform,
      metadataKey: args.suspended ? 'suspendedTools' : 'pendingToolApprovals',
      knownRunId: args.knownRunId,
      ...args.card,
    });
    this.approvalLookupsInFlight.set(key, promise);
    try {
      const result = await promise;
      this.setApprovalLookup(key, {
        result,
        expiresAt: Date.now() + (result.status === 'missing' ? APPROVAL_LOOKUP_MISSING_TTL_MS : APPROVAL_LOOKUP_TTL_MS),
      });
      return { result, cached: false };
    } finally {
      this.approvalLookupsInFlight.delete(key);
    }
  }

  /**
   * Where a click stands against the run's stored suspension, which every
   * instance shares, with the card the tool call is paused on: `'current'` when the tool call is paused on a card
   * offering the button, `'late'` when it is paused on another card,
   * `'other-call'` when the run waits on other tool calls only, and
   * `'unknown'` when there's no stored suspension to read.
   */
  private async storedPauseOf(args: {
    agent: ChannelAgent | undefined;
    runId: string;
    memory: { thread: string; resource: string };
    toolCallId: string;
    actionId: string;
  }): Promise<{ state: 'current' | 'late' | 'other-call' | 'unknown'; card?: CardElement }> {
    const pausedCalls = await this.suspendedToolCallsOf(args);
    if (!pausedCalls?.length) return { state: 'unknown' };
    const pausedCall = pausedCalls.find(toolCall => toolCall.toolCallId === args.toolCallId);
    if (!pausedCall) return { state: 'other-call' };
    const card = channelCardOf(pausedCall.suspendPayload);
    return { state: card && offersToolResume(card, args.actionId) ? 'current' : 'late', card };
  }

  /**
   * The tool calls run `runId` is suspended on, from its stored snapshot.
   * Undefined when the run is not suspended (finished, still resuming, or not
   * stored yet), or without an agent: AgentControllerChannels' armed approval
   * gate rejects a stale target itself.
   */
  private async suspendedToolCallsOf(args: {
    agent: ChannelAgent | undefined;
    runId: string;
    memory: { thread: string; resource: string };
  }): Promise<AgentRunToolCall[] | undefined> {
    const { agent } = args;
    if (!agent) return undefined;
    const { runs } = await agent.listSuspendedRuns({
      threadId: args.memory.thread,
      resourceId: args.memory.resource,
    });
    return runs.find(run => run.runId === args.runId)?.toolCalls;
  }

  /** The cached entry for a card, or undefined when missing or expired. */
  private getApprovalLookup(key: string): CachedApprovalLookup | undefined {
    const entry = this.approvalLookups.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.approvalLookups.delete(key);
      return undefined;
    }
    return entry;
  }

  private setApprovalLookup(key: string, entry: CachedApprovalLookup): void {
    // Re-insert so Map order tracks recency, then drop the oldest entries.
    this.approvalLookups.delete(key);
    this.approvalLookups.set(key, entry);
    for (const oldest of this.approvalLookups.keys()) {
      if (this.approvalLookups.size <= APPROVAL_LOOKUP_CACHE_SIZE) break;
      this.approvalLookups.delete(oldest);
    }
  }

  /**
   * Read history newest-first, one page at a time, until the approval and the
   * user turn that triggered it are found. Storage cannot filter on the nested
   * `pendingToolApprovals` entries, so this scans. There is deliberately no page
   * cap: any fixed limit would strand approvals behind it again (#29186). The
   * cost is bounded instead by `lookupPersistedApproval`, which runs this at
   * most once per card per `APPROVAL_LOOKUP_TTL_MS` for pending or answered
   * approvals and per `APPROVAL_LOOKUP_MISSING_TTL_MS` for unknown ones.
   */
  private async readPersistedApproval({
    mastra,
    threadId,
    toolCallId,
    platform,
    metadataKey = 'pendingToolApprovals',
    knownRunId,
  }: {
    mastra: Mastra;
    threadId: string;
    toolCallId: string;
    platform: string;
    metadataKey?: 'pendingToolApprovals' | 'suspendedTools';
    /**
     * Set when this instance posted the card. A store that never updates a saved
     * message keeps the tool call without its pending entry, so history can't
     * tell whether it was answered; the read then only finds who asked, and core
     * decides whether the run still waits.
     */
    knownRunId?: string;
  }): Promise<ApprovalLookupResult> {
    const storage = mastra.getStorage();
    const memoryStore = storage ? await storage.getStore('memory') : undefined;
    if (!memoryStore) {
      throw new Error('Storage is required for tool approval lookups');
    }

    let found: PersistedPendingApproval | undefined;
    // Messages older than the approval, newest-first.
    let earlier: MastraDBMessage[] = [];
    // Inbound channel messages are stored as user signals rather than user messages.
    // Imported thread history is stored the same way but keeps its original
    // authors, so it ends the turn instead of joining it.
    const isUserTurn = (m: MastraDBMessage) => {
      if (m.role === 'user') return true;
      const signal = m.role === 'signal' ? m.content?.metadata?.signal : undefined;
      if (!signal || typeof signal !== 'object') return false;
      const { type, attributes } = signal as { type?: unknown; attributes?: { source?: unknown } };
      if (attributes?.source === 'thread-history') return false;
      return type === 'user' || type === 'user-message';
    };
    const turnBounds = () => {
      const start = earlier.findIndex(isUserTurn);
      const end = earlier.findIndex((m, i) => i > start && !isUserTurn(m));
      return { start, end };
    };
    for (let page = 0; ; page++) {
      const { messages, hasMore } = await memoryStore.listMessages({
        threadId,
        page,
        perPage: APPROVAL_LOOKUP_PAGE_SIZE,
        orderBy: { field: 'createdAt', direction: 'DESC' },
        includeTotal: false,
      });
      if (found) {
        earlier.push(...messages);
      } else {
        for (const [index, msg] of messages.entries()) {
          const pending = msg.content?.metadata?.[metadataKey] as Record<string, PersistedPendingApproval> | undefined;
          found = pending && Object.values(pending).find(entry => entry.toolCallId === toolCallId);
          if (found) {
            earlier = messages.slice(index + 1);
            break;
          }
          // Agents store the pending entry on the newest assistant message that
          // carries the tool call, so reaching that message without one means
          // the approval was answered; older history cannot hold it.
          const call =
            msg.role === 'assistant'
              ? (msg.content?.parts ?? []).find(
                  part => part.type === 'tool-invocation' && part.toolInvocation.toolCallId === toolCallId,
                )
              : undefined;
          if (call?.type === 'tool-invocation') {
            if (!knownRunId) return { status: 'answered' };
            const { toolName, args } = call.toolInvocation;
            found = { toolCallId, runId: knownRunId, toolName, args: storedToolArgsSchema.safeParse(args).data ?? {} };
            earlier = messages.slice(index + 1);
            break;
          }
        }
      }
      // Stop once the user turn that led to the approval is fully read.
      const turn = turnBounds();
      if (found && turn.start !== -1 && turn.end !== -1) break;
      if (!hasMore || messages.length === 0) break;
    }

    if (!found) return { status: 'missing' };

    // Recover the card's owner from the user turn that led to it.
    const turn = turnBounds();
    const turnAuthors = (
      turn.start === -1 ? [] : earlier.slice(turn.start, turn.end === -1 ? undefined : turn.end)
    ).map(
      m =>
        // SAFETY: inbound channel messages store their author here; optional chaining handles any other shape.
        (
          m.content?.providerMetadata?.mastra as
            | { channels?: Record<string, { author?: { userId?: string } }> }
            | undefined
        )?.channels?.[platform]?.author?.userId,
    );
    const authors = new Set(turnAuthors.filter((id): id is string => !!id));
    return {
      status: 'pending',
      runId: found.parentRunId ?? found.runId,
      toolName: found.toolName,
      args: found.args,
      authors: [...authors],
      card: channelCardOf(found.suspendPayload),
      unattributed: turnAuthors.some(id => !id),
    };
  }

  /**
   * Look up a channel-backed Mastra thread and retain the store/metadata needed
   * by the create path when no mapping exists.
   */
  private async findThreadMapping({
    externalThreadId,
    channelId,
    platform,
    mastra,
  }: {
    externalThreadId: string;
    channelId: string;
    platform: string;
    mastra: Mastra;
  }) {
    const storage = mastra.getStorage();
    if (!storage) {
      throw new Error('Storage is required for channel thread mapping. Configure storage in your Mastra instance.');
    }

    const memoryStore = await storage.getStore('memory');
    if (!memoryStore) {
      throw new Error(
        'Memory store is required for channel thread mapping. Configure storage in your Mastra instance.',
      );
    }

    const legacyMetadata = {
      channel_platform: platform,
      channel_externalThreadId: externalThreadId,
      channel_externalChannelId: channelId,
    };

    const ownerId = this.getOwnerId();
    if (ownerId === null) {
      // No owner bound yet - scoping is impossible; behave exactly as before
      // and never stamp a null owner id.
      const { threads } = await memoryStore.listThreads({
        filter: { metadata: legacyMetadata },
        perPage: 1,
      });
      return { thread: threads[0], memoryStore, metadata: legacyMetadata };
    }

    const metadata = { ...legacyMetadata, channel_ownerId: ownerId };

    // Primary lookup: threads already scoped to this agent.
    const { threads: scoped } = await memoryStore.listThreads({
      filter: { metadata },
      perPage: 1,
    });
    if (scoped[0]) return { thread: scoped[0], memoryStore, metadata };

    // Legacy fallback: pre-upgrade threads carry no channel_ownerId. Metadata
    // filters match subsets, so this query also returns threads claimed by
    // OTHER agents - post-filter to unclaimed rows only, oldest first so
    // adoption deterministically picks the original thread. If a conversation
    // somehow accumulates more than 10 candidate rows, an unclaimed one past
    // the page could be missed and a fresh thread created - acceptable
    // degradation.
    const { threads: candidates } = await memoryStore.listThreads({
      filter: { metadata: legacyMetadata },
      perPage: 10,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    const unclaimed = candidates.find(candidate => {
      const candidateMeta = (candidate.metadata ?? {}) as Record<string, unknown>;
      return !('channel_ownerId' in candidateMeta);
    });
    if (unclaimed) {
      // Lazily adopt the legacy thread: the first agent to touch it claims it
      // by stamping its own id, preserving all existing metadata.
      const claimed = await memoryStore.patchThread({
        id: unclaimed.id,
        metadata: { ...((unclaimed.metadata ?? {}) as Record<string, unknown>), channel_ownerId: ownerId },
      });
      return { thread: claimed, memoryStore, metadata };
    }

    return { thread: undefined, memoryStore, metadata };
  }

  /**
   * Map a chat thread to a Mastra thread (creating the mapping if needed) and
   * subscribe to it, so follow-up replies reach the agent without a mention.
   *
   * Use this for threads the bot started itself, e.g. a scheduled digest posted
   * to Slack. Inbound messages create the mapping automatically, but a thread
   * the bot opened has none until someone mentions it. An existing mapping is
   * reused and keeps its original owner.
   *
   * @example
   * ```ts
   * const sent = await channel.post('Daily digest');
   * await agent.getChannels()!.subscribeThread({ thread: sent.thread, resourceId: 'digest-bot' });
   * ```
   */
  async subscribeThread({
    thread,
    resourceId,
    threadId,
  }: {
    thread: Thread;
    /** Owner of the Mastra thread when a new mapping is created. */
    resourceId: string;
    /** Id for a newly created Mastra thread. Defaults to a random UUID. */
    threadId?: string;
  }): Promise<StorageThreadType> {
    const mastra = this.getMastra();
    if (!mastra) {
      throw new Error('subscribeThread requires the agent to be registered with a Mastra instance.');
    }
    await this.initialize(mastra);

    const mastraThread = await this.getOrCreateThread({
      externalThreadId: thread.id,
      channelId: thread.channelId,
      platform: thread.adapter.name,
      resourceId,
      threadId: threadId ? () => threadId : undefined,
      mastra,
    });
    await this.stateAdapter.subscribe(thread.id);
    return mastraThread;
  }

  /**
   * Resolves an existing Mastra thread for the given external IDs, or creates one.
   */
  private async getOrCreateThread({
    externalThreadId,
    channelId,
    platform,
    resourceId,
    threadId,
    onCreate,
    mastra,
  }: {
    externalThreadId: string;
    channelId: string;
    platform: string;
    /**
     * The owner for a newly-created thread. Pass a function to defer resolution
     * until we know a new thread is actually needed; it is never called when an
     * existing thread is reused.
     */
    resourceId: string | (() => string | Promise<string>);
    /**
     * The id for a newly-created thread, resolved lazily after the owner —
     * never called when an existing thread is reused (which keeps its id).
     * Omitted: a random UUID.
     */
    threadId?: (resolvedResourceId: string, defaultThreadId: string) => string | Promise<string>;
    /** Called once when a new thread is created, never when one is reused. */
    onCreate?: () => void;
    mastra: Mastra;
  }): Promise<StorageThreadType> {
    const {
      thread: existingThread,
      memoryStore,
      metadata,
    } = await this.findThreadMapping({
      externalThreadId,
      channelId,
      platform,
      mastra,
    });
    if (existingThread) return existingThread;
    onCreate?.();

    const resolvedResourceId = typeof resourceId === 'function' ? await resourceId() : resourceId;
    const defaultThreadId = crypto.randomUUID();
    let resolvedThreadId = threadId ? await threadId(resolvedResourceId, defaultThreadId) : defaultThreadId;

    // saveThread upserts by id, so a resolver id that already belongs to another
    // thread would overwrite it. Fall back to the generated id instead.
    if (resolvedThreadId && resolvedThreadId !== defaultThreadId) {
      const existing = await memoryStore.getThreadById({ threadId: resolvedThreadId }).catch(() => null);
      if (existing) {
        this.log(
          'warn',
          `resolveThreadId returned "${resolvedThreadId}" which already belongs to an existing thread; using a generated id instead`,
        );
        resolvedThreadId = defaultThreadId;
      }
    }

    return memoryStore.saveThread({
      thread: {
        id: resolvedThreadId || defaultThreadId,
        title: '',
        resourceId: resolvedResourceId,
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata,
      },
    });
  }

  /**
   * Generate generic channel tools that resolve the adapter from request context.
   * Tool names are platform-agnostic (e.g. `add_reaction`, not `discord_add_reaction`).
   */
  private makeChannelTools() {
    return {
      add_reaction: createTool({
        id: 'add_reaction',
        description: 'Add an emoji reaction to a message.',
        inputSchema: z.object({
          messageId: z.string().describe('The ID of the message to react to'),
          emoji: z.string().describe('The emoji to react with (e.g. "thumbsup")'),
        }),
        execute: async ({ messageId, emoji }, context) => {
          const { adapter, threadId } = await this.getAdapterFromContext(context);
          await adapter.addReaction(threadId, messageId, emoji);
          return { ok: true };
        },
      }),

      remove_reaction: createTool({
        id: 'remove_reaction',
        description: 'Remove an emoji reaction from a message.',
        inputSchema: z.object({
          messageId: z.string().describe('The ID of the message to remove reaction from'),
          emoji: z.string().describe('The emoji to remove'),
        }),
        execute: async ({ messageId, emoji }, context) => {
          const { adapter, threadId } = await this.getAdapterFromContext(context);
          await adapter.removeReaction(threadId, messageId, emoji);
          return { ok: true };
        },
      }),
    };
  }

  /**
   * Persistent reconnection loop for Gateway-based adapters (e.g. Discord).
   */
  private startGatewayLoop(
    name: string,
    startGateway: (options: { waitUntil: (p: Promise<unknown>) => void }, durationMs?: number) => Promise<Response>,
  ): void {
    const DURATION = 24 * 60 * 60 * 1000;
    const RETRY_DELAY = 5000;

    const reconnect = async () => {
      while (true) {
        try {
          let resolve: () => void;
          let reject: (err: unknown) => void;
          const done = new Promise<void>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          await startGateway(
            {
              waitUntil: (p: Promise<unknown>) => {
                void p.then(
                  () => resolve!(),
                  err => reject!(err),
                );
              },
            },
            DURATION,
          );
          await done;
          this.log('info', 'Gateway session ended, reconnecting...', { platform: name });
        } catch (err) {
          this.log('error', `Gateway error, retrying in ${RETRY_DELAY / 1000}s`, { platform: name, error: err });
          await new Promise(r => setTimeout(r, RETRY_DELAY));
        }
      }
    };

    void reconnect();
  }

  /**
   * Resolve the tool-display mode for a run.
   *
   *  - `'timeline'` / `'grouped'` push `task_update` chunks into a streaming
   *    Plan widget, so they require `streaming: true`. Without streaming we
   *    fall back to `'cards'`.
   *  - `'cards'` posts discrete Block-Kit cards via `chatThread.post`/`edit`,
   *    which the streaming driver doesn't render (everything inside a
   *    `StreamingPlan` post is one message). With streaming enabled we fall
   *    back to `'timeline'`.
   *
   * Both fallbacks log a one-time warning per platform so the misconfiguration
   * is visible without spamming on every run.
   */
  private resolveToolDisplay(
    platform: string,
    requested: ToolDisplay | undefined,
    streamingEnabled: boolean,
    deprecatedCards?: boolean,
    deprecatedFormatToolCall?: (info: {
      toolName: string;
      args: Record<string, unknown>;
      result: unknown;
      isError?: boolean;
    }) => PostableMessage | null,
  ): { resolved: 'cards' | 'text' | 'timeline' | 'grouped' | 'hidden'; fn?: ToolDisplayFn } {
    // Function form: drivers call the fn directly. The resolved mode is
    // the default `'cards'` — drivers use it only for any event the fn
    // doesn't render (returns `undefined`).
    let fn = typeof requested === 'function' ? requested : undefined;
    const requestedMode = typeof requested === 'function' ? undefined : requested;
    // Deprecated `cards: boolean` only applies when `toolDisplay` is not set
    // (in any form — string mode or function): `cards: true` → `'cards'`,
    // `cards: false` → `'text'`. The `@deprecated` JSDoc surfaces in IDEs so
    // we don't bother with a runtime warning. The discriminated union also
    // makes `cards` + `toolDisplay` a type error, but we still guard at
    // runtime so casts/JS callers don't get surprising fallback behavior
    // when the fn returns `undefined`.
    const fromDeprecatedCards =
      requested === undefined && deprecatedCards !== undefined ? (deprecatedCards ? 'cards' : 'text') : undefined;
    // Deprecated `formatToolCall` is shimmed into a `ToolDisplayFn`. The old
    // callback only fired on `tool-result`/`tool-error` and returned a
    // message (or `null` to skip), so the shim mirrors that contract: emit
    // `{ kind: 'post', message }` for those two events and `undefined` for
    // everything else so the built-in renderer handles the `running` /
    // `approval` events.
    if (!fn && deprecatedFormatToolCall) {
      fn = event => {
        if (event.kind !== 'result' && event.kind !== 'error') return undefined;
        const value = event.kind === 'result' ? event.result : event.error;
        const message = deprecatedFormatToolCall({
          toolName: event.toolName,
          args: (event.args ?? {}) as Record<string, unknown>,
          result: value,
          isError: event.kind === 'error' ? true : event.isError,
        });
        if (message == null) return undefined;
        return { kind: 'post', message };
      };
    }
    // Default is always `'cards'`: `'timeline'`/`'grouped'` need
    // `StreamingPlan` (not supported on every platform) so users opt in
    // explicitly. `'cards'` works under both streaming and static modes
    // — the streaming driver closes the session, posts the card, and
    // reopens on the next chunk.
    const toolDisplay = requestedMode ?? fromDeprecatedCards ?? 'cards';

    // `'timeline'` and `'grouped'` push `task_update`/`plan_update` chunks
    // that only render inside a chat-SDK `StreamingPlan`. Without streaming
    // there's no Plan to push into, so warn and fall back to `'cards'`.
    // `'cards'` and `'text'` work under both streaming and static modes:
    // the streaming driver closes the session, posts the per-tool message,
    // and reopens on the next chunk — same lifecycle as a `ToolDisplayFn`
    // returning `{ kind: 'post' }`.
    const isStreamingOnlyMode = toolDisplay === 'timeline' || toolDisplay === 'grouped';
    if (isStreamingOnlyMode && !streamingEnabled) {
      if (!this.warnedToolDisplayFallback.has(platform)) {
        this.warnedToolDisplayFallback.add(platform);
        this.log('warn', `toolDisplay: '${toolDisplay}' requires streaming: true; falling back to 'cards'.`, {
          platform,
        });
      }
      return { resolved: 'cards', fn };
    }
    return { resolved: toolDisplay, fn };
  }

  /**
   * Single entry point for channel logs. `fields.platform` also prefixes the
   * message as `[platform]`, and `fields.error` is normalized so it serializes
   * with its message, code and cause instead of as `{}`.
   */
  protected log(level: 'info' | 'warn' | 'error' | 'debug', message: string, fields?: ChannelLogContext): void {
    if (!this.logger) return;
    const prefixed = fields?.platform ? `[${fields.platform}] ${message}` : message;
    if (!fields) {
      this.logger[level](prefixed);
      return;
    }
    // Already-sanitized diagnostics (plain objects) pass through untouched.
    const payload = fields.error instanceof Error ? { ...fields, error: getErrorFromUnknown(fields.error) } : fields;
    this.logger[level](prefixed, payload);
  }
}

const LAST_SENDER_KEY = 'channel_lastSender';
const IS_DM_KEY = 'channel_isDM';

interface LastSender {
  author: Message['author'];
  /** Only the workspace/team ids from the platform event; adapters read the recipient's team from these. */
  raw: Record<string, unknown>;
}

function lastSenderOf(message: Message): LastSender {
  const raw = (message.raw ?? {}) as Record<string, unknown>;
  const user = raw.user as Record<string, unknown> | undefined;
  const team = raw.team as Record<string, unknown> | string | undefined;
  const kept: Record<string, unknown> = {};
  if (typeof raw.team_id === 'string') kept.team_id = raw.team_id;
  if (typeof team === 'string') kept.team = team;
  else if (team && typeof team.id === 'string') kept.team = { id: team.id };
  if (user && typeof user.team_id === 'string') kept.user = { team_id: user.team_id };
  const { userId, userName, fullName, isBot, isMe } = message.author;
  return { author: { userId, userName, fullName, isBot, isMe }, raw: kept };
}

function parseLastSender(value: unknown): LastSender | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { author, raw } = value as Partial<LastSender>;
  if (!author || typeof author.userId !== 'string') return undefined;
  return { author, raw: raw && typeof raw === 'object' ? raw : {} };
}

/**
 * Folder for saved attachments. A composite filesystem only accepts paths
 * under one of its mounts, so the folder goes in the first writable mount.
 */
function attachmentDirFor(fs: WorkspaceFilesystem): string | undefined {
  if (!(fs instanceof CompositeFilesystem)) return ATTACHMENT_DIR;
  // A "/" mount is skipped: CompositeFilesystem only routes the exact path "/" to it.
  const mount = fs.mountPaths.find(path => path !== '/' && !fs.mounts.get(path)?.readOnly);
  return mount === undefined ? undefined : `${mount}/${ATTACHMENT_DIR}`;
}

/** Total size of the files under `dir` (0 when the folder doesn't exist yet). */
async function storedAttachmentBytes(fs: WorkspaceFilesystem, dir: string, root = true): Promise<number> {
  if (root && !(await fs.exists(dir))) return 0;
  let total = 0;
  for (const entry of await fs.readdir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.type === 'directory') total += await storedAttachmentBytes(fs, path, false);
    else total += entry.size ?? (await fs.stat(path)).size;
  }
  return total;
}

const REPLY_MODE_PROCESSOR_ID = 'channel-reply-mode';
const REPLY_STREAM_PROCESSOR_ID = 'channel-reply-stream';
const THREAD_LINK_PROCESSOR_ID = 'channel-thread-link';

/** Reply mode keeps reply text and tool calls out of the thread and shows progress in the status, unless set. */
function withReplyModeDefaults(cfg: ChannelAdapterConfig): ChannelAdapterConfig {
  const legacyCards = 'cards' in cfg && cfg.cards !== undefined;
  // An explicit `undefined` means "not set", so it must not clear a default.
  const set = Object.fromEntries(Object.entries(cfg).filter(([, value]) => value !== undefined));
  const textDisplay = cfg.textDisplay ?? 'hidden';
  return {
    textDisplay,
    ...(legacyCards ? {} : { toolDisplay: 'hidden' }),
    typingStatus: channelReplyTypingStatus(textDisplay),
    ...set,
  } as ChannelAdapterConfig;
}
