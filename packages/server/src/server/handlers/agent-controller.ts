import type { Agent } from '@mastra/core/agent';
import type {
  AgentController,
  AgentControllerDisplayState,
  AgentControllerEvent,
  ErrorCarryingAgentControllerEvent,
  JsonReadyAgentControllerEvent,
  ReservedThreadMetadataKey,
  Session,
  TokenUsage,
  WireDisplayState,
} from '@mastra/core/agent-controller';
import { toPersistedErrorIdentity } from '@mastra/core/error';
import type { Mastra } from '@mastra/core/mastra';
import type { MastraMemory } from '@mastra/core/memory';
import type { RequestContext } from '@mastra/core/request-context';
import { validateStorageMetadataFilter } from '@mastra/core/storage';
// Type-only import: erased at runtime, so this cannot crash against an older
// @mastra/core that lacks the `./agent-controller` subpath export. Controller
// resolution at runtime goes through mastra.getAgentController?.(), never a
// value import.
import { z } from 'zod/v4';

import { MASTRA_USER_KEY } from '../constants';
import { MastraFGAPermissions } from '../fga-permissions';
import { HTTPException } from '../http-exception';
import {
  agentObjectiveResponseSchema,
  agentPromptSuggestionResponseSchema,
  setAgentObjectiveBodySchema,
  updateAgentObjectiveBodySchema,
} from '../schemas/agents';
import { filterSchema, includeSchema, messageOrderBySchema } from '../schemas/memory';
import { createRoute } from '../server-adapter/routes/route-builder';
import { shareStreamChunk } from '../server-adapter/serialize';
import { handleError } from './error';
import {
  authorizeMemoryThreadAccess,
  authorizeThreadBranchTree,
  createMemoryThreadIfAbsent,
  filterThreadsByBranchAccess,
  inspectVisibleMemoryThread,
} from './thread-branching';
import { createThreadBranchError } from './thread-branching-compat';
import { enforceThreadAccess } from './utils';

/**
 * AgentController session routes.
 *
 * An AgentController registered on a Mastra instance (via
 * `new Mastra({ agentControllers })`) exposes its sessions over HTTP so
 * non-terminal clients — e.g. a browser-based MastraCode — can create sessions,
 * send messages, stream events, and drive run-control. Each route resolves its
 * target AgentController by id, then operates on the session addressed by
 * `sessionId` (which works on the threads and memory of its `resourceId`).
 * Mutating routes use get-or-create resolution so reconnects
 * resume rather than fork the conversation; read routes only inspect existing
 * live sessions.
 */

/**
 * Internal thread-metadata keys that `Session.loadMetadata()` reads back as
 * runtime bookkeeping (selected model/mode, observer/reflector config, token
 * usage). They share the flat thread `metadata` bag with user-provided session
 * scoping tags, so they must never be treated as tags here.
 *
 * Importing core's list as a value would exceed this package's peer-dependency
 * floor, so it is mirrored under `satisfies`: tsc rejects a missing or extra key.
 */
const RESERVED_THREAD_METADATA_KEYS = {
  currentModelId: true,
  modelPersistenceVersion: true,
  currentModeId: true,
  observerModelId: true,
  reflectorModelId: true,
  observerModelSelection: true,
  reflectorModelSelection: true,
  observationThreshold: true,
  reflectionThreshold: true,
  tokenUsage: true,
  ownerId: true,
  createdBy: true,
  toolGrants: true,
  thinkingLevel: true,
  notifications: true,
  permissionRules: true,
} satisfies Record<ReservedThreadMetadataKey, true>;

function isReservedThreadMetadataKey(key: string): boolean {
  return (
    key === '__mastra_thread_branch' ||
    Object.hasOwn(RESERVED_THREAD_METADATA_KEYS, key) ||
    key.startsWith('modeModelId_') ||
    key.startsWith('sessionPreferences')
  );
}

function storageTagFilter(tags: Record<string, string>) {
  try {
    return validateStorageMetadataFilter(tags);
  } catch {
    return undefined;
  }
}

function getRequestMessageAuthor(requestContext?: RequestContext): { id: string } | undefined {
  const user = requestContext?.get(MASTRA_USER_KEY);
  if (!user || typeof user !== 'object' || Array.isArray(user)) return undefined;
  const id = (user as Record<string, unknown>).id;
  return typeof id === 'string' && id ? { id } : undefined;
}

/**
 * Resolves a controller by id via the canonical `mastra.getAgentController`
 * accessor, throwing a 404 if no controller is registered under that id.
 */
function getAgentControllerOrThrow(
  mastra: {
    getAgentController?: (id: string) => AgentController<any> | undefined;
  },
  controllerId: string,
): AgentController<any> {
  const controller = mastra.getAgentController?.(controllerId);
  if (!controller) {
    throw new HTTPException(404, { message: `agent controller "${controllerId}" not found` });
  }
  return controller;
}

/**
 * The resource of the session addressed by `sessionId`, without materializing
 * it: the live session's resource, else the resource of the thread sharing the
 * session's id, else `sessionId` itself (the default when a session is created
 * without a `sessionId`).
 */
async function resolveSessionResourceId(controller: AgentController<any>, sessionId: string): Promise<string> {
  const live = await controller.getSession(sessionId);
  if (live) return live.identity.getResourceId();
  const thread = await controller.queryThreadById({ threadId: sessionId });
  return thread?.resourceId ?? sessionId;
}

/**
 * Authorizes the current thread of a live session for the caller.
 *
 * Session routes act on whatever thread the session is bound to, so the
 * per-thread branch/ownership check has to run against that thread rather
 * than a request parameter. `Session` exposes the thread id and resource; the
 * callers of this helper have already resolved and authorized execute access
 * through `getSession`/`getExistingSession`.
 */
async function authorizeActiveControllerSession({
  mastra,
  controller,
  session,
  requestContext,
  permission = MastraFGAPermissions.MEMORY_WRITE,
}: {
  mastra: any;
  controller: AgentController<any>;
  session: Session<any>;
  requestContext: RequestContext;
  permission?: Parameters<typeof enforceThreadAccess>[0]['permission'];
}): Promise<void> {
  const threadId = session.thread.getId();
  if (!threadId) {
    throw new HTTPException(404, { message: 'Thread not found' });
  }
  await authorizeControllerThreadAccess({
    mastra,
    controller,
    session,
    requestContext,
    threadId,
    resourceId: session.identity.getResourceId() ?? threadId,
    permission,
  });
}

/**
 * Resolve the session addressed by `sessionId` that every route other than create acts on: the live one, or a
 * lost one (e.g. after a restart) rebuilt from storage. When a thread with the session's id exists, the session
 * resumes on that thread under the thread's resource (hosts that use `sessionId === threadId` recover their own
 * thread even when many sessions share one resource); otherwise it resumes on `resourceId = sessionId`, the
 * default `POST /sessions` applies when no `sessionId` is sent. Never starts a conversation, so a write that
 * arrives before the session was started fails instead of landing on a thread nobody reads.
 */
async function getSession(
  controller: AgentController<any>,
  sessionId: string,
  requestContext?: RequestContext,
): Promise<Session<any>> {
  await controller.init();
  // Registry probe only: authorization runs in createSession below.
  const live = await controller.getSession(sessionId);
  const thread = live ? null : await controller.queryThreadById({ threadId: sessionId });
  try {
    return await controller.createSession({
      id: sessionId,
      resourceId: live?.identity.getResourceId() ?? thread?.resourceId ?? sessionId,
      ownerId: controller.id,
      threadId: thread ? sessionId : undefined,
      resumeOnly: true,
      requestContext,
    });
  } catch (error) {
    // Matched by code, not class: this module may only import types from @mastra/core/agent-controller.
    if (error instanceof Error && (error as { code?: unknown }).code === 'SESSION_NOT_STARTED') {
      throw new HTTPException(404, {
        message: `No session "${sessionId}" has been started. Create it with POST /agent-controller/:controllerId/sessions first.`,
        cause: error,
      });
    }
    throw error;
  }
}

async function getExistingSession(
  controller: AgentController<any>,
  sessionId: string,
  requestContext?: RequestContext,
): Promise<Session<any>> {
  await controller.init();
  const session = await controller.getSession(sessionId, requestContext);
  if (session) return session;

  // Read routes inspect an existing session with read permission. If the
  // in-memory session was lost after a restart, recover it from its stored
  // thread through the execute-authorized path.
  return getSession(controller, sessionId, requestContext);
}

async function authorizeControllerThreadAccess({
  mastra,
  controller,
  session,
  requestContext,
  threadId,
  resourceId,
  permission = MastraFGAPermissions.MEMORY_READ,
  allowCreate = false,
}: {
  mastra: any;
  controller: AgentController<any>;
  session?: Session<any>;
  requestContext: RequestContext;
  threadId: string;
  resourceId: string;
  permission?: Parameters<typeof enforceThreadAccess>[0]['permission'];
  allowCreate?: boolean;
}): Promise<MastraMemory | undefined> {
  const memoryResolvers = controller as AgentController<any> & {
    resolveSessionMemory?: (
      session: Session<any>,
      requestContext?: RequestContext,
    ) => Promise<MastraMemory | undefined>;
    resolveMemoryForRequestContext?: (requestContext: RequestContext) => Promise<MastraMemory | undefined>;
  };
  const memory = session
    ? await memoryResolvers.resolveSessionMemory?.call(controller, session, requestContext)
    : await memoryResolvers.resolveMemoryForRequestContext?.call(controller, requestContext);
  if (!memory) {
    const storageController = controller as AgentController<any> & {
      queryThreadById?: (input: { threadId: string }) => Promise<any>;
      queryThreads?: (input: { resourceId?: string; includeForkedSubagents?: boolean }) => Promise<any[]>;
    };
    const thread = storageController.queryThreadById
      ? await storageController.queryThreadById.call(controller, { threadId })
      : null;
    const threads = storageController.queryThreads
      ? await storageController.queryThreads.call(controller, { resourceId, includeForkedSubagents: true })
      : thread
        ? [thread]
        : [];
    const threadMetadata = thread?.metadata as Record<string, unknown> | undefined;
    const hasBranchMetadata = Boolean(threadMetadata && Object.hasOwn(threadMetadata, '__mastra_thread_branch'));
    const branchMetadata = threadMetadata?.__mastra_thread_branch;
    if (
      hasBranchMetadata &&
      branchMetadata &&
      typeof branchMetadata === 'object' &&
      (branchMetadata as { state?: unknown }).state === 'pending'
    ) {
      throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
    }
    const isBranchParticipant =
      hasBranchMetadata ||
      threads.some(candidate => {
        const metadata = (candidate.metadata as Record<string, unknown> | undefined)?.__mastra_thread_branch;
        return (
          metadata &&
          typeof metadata === 'object' &&
          ((candidate.id === threadId && (metadata as { state?: unknown }).state === 'ready') ||
            ((metadata as { parentThreadId?: unknown; state?: unknown }).parentThreadId === threadId &&
              (metadata as { state?: unknown }).state === 'ready'))
        );
      });
    if (isBranchParticipant) {
      throw createThreadBranchError(
        'BRANCHING_UNSUPPORTED',
        'Thread branching is not supported by the configured memory.',
      );
    }
    if (!thread && !allowCreate) {
      throw new HTTPException(404, { message: `thread ${threadId} not found` });
    }
    try {
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId,
        thread: thread ?? undefined,
        effectiveResourceId: resourceId,
        permission,
      });
    } catch (error) {
      if (error instanceof HTTPException && error.status === 403) {
        throw new HTTPException(404, { message: 'Thread not found' });
      }
      throw error;
    }
    return undefined;
  }

  const branchState = await inspectVisibleMemoryThread(memory, threadId, { allowCreate });
  const thread = branchState.state === 'absent' ? null : await memory.getThreadById({ threadId });
  if (!thread) {
    if (!allowCreate) {
      throw new HTTPException(404, { message: `thread ${threadId} not found` });
    }
    await enforceThreadAccess({
      mastra,
      requestContext,
      threadId,
      effectiveResourceId: resourceId,
      permission,
    });
    return memory;
  }

  try {
    const authorize =
      permission === MastraFGAPermissions.MEMORY_READ ? authorizeMemoryThreadAccess : authorizeThreadBranchTree;
    await authorize({
      mastra,
      requestContext,
      memory,
      thread,
      effectiveResourceId: resourceId,
      permission,
    });
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) {
      throw new HTTPException(404, { message: 'Thread not found' });
    }
    throw error;
  }
  return memory;
}

/**
 * Acknowledges a session operation that keeps running after the response is
 * sent.
 *
 * The messages/steer/follow-up routes answer `{ ok: true }` as soon as the
 * message is handed to the session: the reply itself arrives on the session's
 * SSE stream, so the request must not block for the whole turn. Those session
 * methods can still reject — `sendMessage` deliberately rejects when signal
 * submission fails before a stream starts — and a bare `void promise` turns
 * that into an unhandled rejection, which terminates the process on Node's
 * default `--unhandled-rejections=throw`.
 *
 * Observing the promise keeps the immediate acknowledgement while logging the
 * failure and emitting an `error` event on the session, so a client streaming
 * the session is told the turn died instead of waiting for an `agent_end` that
 * will never come.
 */
function ackBackgroundSessionWork({
  work,
  session,
  mastra,
  operation,
}: {
  work: Promise<unknown>;
  session: Session<any>;
  mastra: { getLogger?: () => { error?: (message: string, context?: Record<string, unknown>) => void } | undefined };
  operation: string;
}): void {
  void work.catch((error: unknown) => {
    const failure = error instanceof Error ? error : new Error(String(error));
    mastra.getLogger?.()?.error?.(`AgentController ${operation} failed after the request was acknowledged`, {
      operation,
      error: failure,
    });
    try {
      session.emit({ type: 'error', error: failure });
    } catch {
      // A session that can no longer accept events (e.g. torn down mid-flight)
      // must not turn a logged failure into a second unhandled rejection.
    }
  });
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const controllerIdPathParams = z.object({ controllerId: z.string() });
const sessionPathParams = z.object({ controllerId: z.string(), sessionId: z.string() });
/**
 * Sessions used to be addressed by `resourceId` plus `sessionScope`. The param is gone: reject it
 * rather than drop it, so an older client's scoped session can't quietly merge into another one.
 */
const removedSessionScope = z.never({ error: 'sessionScope was removed; address the session by sessionId' }).optional();
const sessionQuerySchema = z.object({ sessionScope: removedSessionScope });
const sessionStateQuerySchema = sessionQuerySchema.extend({ threadId: z.string().optional() });

const createSessionBodySchema = z
  .object({
    /**
     * Whose threads and memory the session works on. Optional when `sessionId` is
     * sent: the session then resumes on the resource it already has (the live
     * session's, or the resource of the thread with the session's id), falling
     * back to the session id.
     */
    resourceId: z.string().optional(),
    /** Address of the session. Defaults to `resourceId`. */
    sessionId: z.string().optional(),
    sessionScope: removedSessionScope,
    tags: z.record(z.string(), z.string()).optional(),
    threadId: z.string().optional(),
  })
  .refine(body => body.resourceId !== undefined || body.sessionId !== undefined, {
    message: 'resourceId or sessionId is required',
  });
// Server-side attachment limits mirroring the web composer caps (10MB per
// file, 20MB total), adjusted for base64 overhead (~4/3x).
const MAX_FILE_DATA_LENGTH = 14 * 1024 * 1024;
const MAX_TOTAL_FILE_DATA_LENGTH = 28 * 1024 * 1024;
/**
 * Optional client-supplied request context, merged into the server-derived
 * request context by the adapter context middleware (reserved keys are
 * server-controlled). Declared on run-triggering body schemas so the OpenAPI
 * spec documents it.
 */
const bodyRequestContextSchema = z.record(z.string(), z.unknown()).optional();

// Optional attachments (e.g. pasted images). `data` is base64-encoded.
const messageFilesSchema = z
  .array(
    z.object({
      data: z.string().max(MAX_FILE_DATA_LENGTH),
      mediaType: z.string(),
      filename: z.string().optional(),
    }),
  )
  .max(20)
  .refine(files => files.reduce((total, file) => total + file.data.length, 0) <= MAX_TOTAL_FILE_DATA_LENGTH, {
    message: 'Total attachment size exceeds limit',
  })
  .optional();

const sendMessageBodySchema = z.object({
  message: z.string(),
  requestContext: bodyRequestContextSchema,
  files: messageFilesSchema,
});
const steerBodySchema = z.object({
  message: z.string(),
  requestContext: bodyRequestContextSchema,
  files: messageFilesSchema,
});
const toolApprovalBodySchema = z
  .object({
    toolCallId: z.string(),
    approved: z.boolean(),
    /**
     * Grants the gated tool's category to the thread that owns the call, then
     * approves — the same "always allow" the in-process TUI offers. Requires
     * `approved: true`.
     */
    alwaysAllowCategory: z.boolean().optional(),
    requestContext: bodyRequestContextSchema,
  })
  .refine(body => !body.alwaysAllowCategory || body.approved, {
    message: 'alwaysAllowCategory requires approved: true',
    path: ['alwaysAllowCategory'],
  });
const toolSuspensionBodySchema = z.object({
  toolCallId: z.string().min(1),
  runId: z.string().min(1).optional(),
  // Free-form resume payload. For ask_user this is a string (or string[] for
  // multi-select); for submit_plan it's `{ action, feedback? }`; for
  // request_access it's "Yes"/"No".
  resumeData: z.unknown(),
  requestContext: bodyRequestContextSchema,
});
const switchModeBodySchema = z.object({ modeId: z.string() });
const switchModelBodySchema = z.object({
  modelId: z.string(),
  thinkingLevel: z.enum(['off', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
});
const switchThreadBodySchema = z.object({ threadId: z.string() });
const createThreadBodySchema = z.object({ title: z.string().optional() });
const renameThreadBodySchema = z.object({ title: z.string() });
const threadPathParams = z.object({ controllerId: z.string(), sessionId: z.string(), threadId: z.string() });
const cloneThreadBodySchema = z.object({
  sourceThreadId: z.string().optional(),
  title: z.string().optional(),
});
const controllerPaginationNumber = z.coerce.number().int().min(0);
const listMessagesQuerySchema = z
  .object({
    sessionScope: removedSessionScope,
    /** @deprecated Use page and perPage instead. */
    limit: controllerPaginationNumber.optional(),
    page: controllerPaginationNumber.optional(),
    perPage: z
      .preprocess(value => (value === 'false' ? false : value), z.union([z.literal(false), controllerPaginationNumber]))
      .optional(),
    orderBy: messageOrderBySchema,
    include: includeSchema,
    filter: filterSchema,
  })
  .superRefine((value, ctx) => {
    if (value.limit === undefined) return;

    for (const field of ['perPage', 'orderBy', 'include', 'filter'] as const) {
      if (value[field] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `limit cannot be combined with ${field}; use perPage instead`,
          path: ['limit'],
        });
      }
    }
  });
/**
 * `tags` arrives as a JSON-encoded object in the query string (query params are
 * flat strings). It scopes the listing to threads whose metadata matches every
 * tag — e.g. `{ projectPath }` so git worktrees sharing a resourceId each see
 * only their own threads. Malformed JSON is treated as "no filter".
 */
const listThreadsQuerySchema = z.object({
  sessionScope: removedSessionScope,
  limit: z.coerce.number().optional(),
  tags: z
    .preprocess(value => {
      if (typeof value !== 'string' || value.length === 0) return undefined;
      try {
        return JSON.parse(value);
      } catch {
        return undefined;
      }
    }, z.record(z.string(), z.string()).optional())
    .optional(),
});
const followUpBodySchema = z.object({
  message: z.string(),
  requestContext: bodyRequestContextSchema,
  files: messageFilesSchema,
});

const sendNotificationBodySchema = z.object({
  source: z.string(),
  kind: z.string(),
  summary: z.string(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  payload: z.unknown().optional(),
  sourceId: z.string().optional(),
  dedupeKey: z.string().optional(),
  coalesceKey: z.string().optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const listAgentControllersResponseSchema = z.object({
  agentControllers: z.array(z.object({ id: z.string() })),
});
const createSessionResponseSchema = z.object({
  controllerId: z.string(),
  sessionId: z.string(),
  resourceId: z.string(),
  threadId: z.string().optional(),
});
const ackResponseSchema = z.object({
  ok: z.boolean(),
});
const transferOwnershipResponseSchema = ackResponseSchema.extend({ ownerId: z.string() });

const toolCommandAckResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.enum(['not_pending', 'stale_tool_call', 'aborting', 'no_pending_suspension']).optional(),
});
/**
 * Status-line relevant slice of the session's observational-memory progress.
 * Mirrors the TUI status line: `msg pending/threshold ↓removal` (the active
 * message window before an observation fires) and `mem observed/reflection
 * ↓savings` (accumulated observations before a reflection fires).
 */
const omProgressSummarySchema = z.object({
  status: z.string(),
  pendingTokens: z.number(),
  threshold: z.number(),
  thresholdPercent: z.number(),
  observationTokens: z.number(),
  reflectionThreshold: z.number(),
  reflectionThresholdPercent: z.number(),
  /** Tokens the next observation will remove from the message window. */
  projectedMessageRemoval: z.number(),
  /** Tokens the next reflection is projected to save. */
  projectedReflectionSavings: z.number(),
});
const tokenUsageSchema = z.object({
  promptTokens: z.number(),
  completionTokens: z.number(),
  totalTokens: z.number(),
  reasoningTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  cacheCreationInputTokens: z.number().optional(),
  cacheCreationInputTokens5m: z.number().optional(),
  cacheCreationInputTokens1h: z.number().optional(),
  raw: z.unknown().optional(),
}) satisfies z.ZodType<TokenUsage>;
const sessionSettingsSchema = z.object({
  yolo: z.boolean(),
  /** Session override only — absent when the session inherits a configured default. */
  thinkingLevel: z.enum(['off', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  notifications: z.enum(['off', 'bell', 'system', 'both']),
  smartEditing: z.boolean(),
});
const taskSnapshotSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
  activeForm: z.string(),
});
type SessionTaskSnapshot = z.infer<typeof taskSnapshotSchema>;
const sessionStateResponseSchema = z.object({
  controllerId: z.string(),
  sessionId: z.string(),
  resourceId: z.string(),
  threadId: z.string().optional(),
  modeId: z.string(),
  modelId: z.string(),
  /** Whether the agent is currently executing a run (for initial UI hydration). */
  running: z.boolean().optional(),
  tasks: z.array(taskSnapshotSchema).optional(),
  omProgress: omProgressSummarySchema.optional(),
  tokenUsage: tokenUsageSchema.optional(),
  settings: sessionSettingsSchema.optional(),
});
const listModesResponseSchema = z.object({
  modes: z.array(z.object({ id: z.string(), name: z.string().optional() })),
});
const listThreadsResponseSchema = z.object({
  threads: z.array(
    z.object({
      id: z.string(),
      title: z.string().optional(),
      updatedAt: z.string().optional(),
      /** The session scoping tags stamped on this thread (e.g. `{ projectPath }`). */
      tags: z.record(z.string(), z.string()).optional(),
      /** Whether a run is currently executing on this thread ('active') or not ('idle'). */
      state: z.enum(['active', 'idle']).optional(),
    }),
  ),
});
const threadResponseSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  resourceId: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
const messagePartSchema = z
  .object({
    type: z.string(),
  })
  .passthrough();
// Mirrors the persisted `MastraMessageContentV2` shape (AI-SDK-v4 `UIMessage`-style):
// `format: 2` plus a nested `parts` array, with optional companion fields preserved.
const messageContentV2Schema = z
  .object({
    format: z.literal(2),
    parts: z.array(messagePartSchema),
  })
  .passthrough();
const listMessagesResponseSchema = z.object({
  messages: z.array(
    z.object({
      id: z.string(),
      role: z.enum(['user', 'assistant', 'system', 'tool', 'signal']),
      content: messageContentV2Schema,
      createdAt: z.string().optional(),
      threadId: z.string().optional(),
      resourceId: z.string().optional(),
      type: z.string().optional(),
    }),
  ),
  total: z.number(),
  page: z.number(),
  perPage: z.union([z.number(), z.literal(false)]),
  hasMore: z.boolean(),
});
const listModelsResponseSchema = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      provider: z.string(),
      modelName: z.string(),
      releaseDate: z.string().optional(),
      hasApiKey: z.boolean(),
      useCount: z.number(),
    }),
  ),
});
const workspaceStatusResponseSchema = z.object({
  hasWorkspace: z.boolean(),
  isReady: z.boolean(),
});
const omRecordResponseSchema = z.object({
  record: z.unknown().optional(),
});
const permissionPolicyEnum = z.enum(['allow', 'ask', 'deny']);
const toolCategoryEnum = z.enum(['read', 'edit', 'execute', 'mcp', 'other']);
const permissionRulesResponseSchema = z.object({
  categories: z.record(z.string(), permissionPolicyEnum).optional(),
  tools: z.record(z.string(), permissionPolicyEnum).optional(),
  grants: z
    .object({
      categories: z.array(toolCategoryEnum),
      tools: z.array(z.string()),
    })
    .optional()
    .describe(
      'Categories the user chose "Always allow" for on the current thread, and tools the host allows for the whole session.',
    ),
});
const categoryGrantPathParams = sessionPathParams.extend({ category: toolCategoryEnum });
const revokeCategoryGrantResponseSchema = z.object({ ok: z.literal(true), revoked: z.boolean() });
const setCategoryPermissionBodySchema = z.object({
  category: toolCategoryEnum,
  policy: permissionPolicyEnum,
});
const setToolPermissionBodySchema = z.object({
  toolName: z.string(),
  policy: permissionPolicyEnum,
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const LIST_AGENT_CONTROLLERS_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller',
  responseType: 'json' as const,
  responseSchema: listAgentControllersResponseSchema,
  summary: 'List agent controllers',
  description: 'Lists the agent controllers hosted on this Mastra instance.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra }) => {
    try {
      const ids = new Set<string>();
      if (mastra.listAgentControllers) {
        for (const id of Object.keys(mastra.listAgentControllers())) ids.add(id);
      }
      return { agentControllers: Array.from(ids).map(id => ({ id })) };
    } catch (error) {
      return handleError(error, 'error listing agent controllers');
    }
  },
});

export const CREATE_AGENT_CONTROLLER_SESSION_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: controllerIdPathParams,
  bodySchema: createSessionBodySchema,
  responseSchema: createSessionResponseSchema,
  summary: 'Create or resume a controller session',
  description:
    'Creates the session addressed by `sessionId` on the given resourceId, or returns the existing one (get-or-create), so reconnects resume the conversation. Without a `sessionId` the session is addressed by `resourceId`; without a `resourceId` it resumes on the resource it already has. Every other session route requires a started session and returns 404 until one exists or can be recovered from a stored thread.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, resourceId, sessionId, tags, threadId, requestContext }) => {
    try {
      if (tags && Object.keys(tags).some(isReservedThreadMetadataKey)) {
        throw new HTTPException(400, { message: 'Session tags contain reserved metadata.' });
      }
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      await controller.init();
      const id = (sessionId ?? resourceId)!;
      const session = await controller.createSession({
        id,
        resourceId: resourceId ?? (await resolveSessionResourceId(controller, id)),
        ownerId: controller.id,
        tags,
        threadId,
        requestContext,
      });
      return {
        controllerId,
        sessionId: session.identity.getId(),
        resourceId: session.identity.getResourceId(),
        threadId: session.thread.getId() ?? undefined,
      };
    } catch (error) {
      return handleError(error, 'error creating controller session');
    }
  },
});

/**
 * Copy a display-state value as `JSON.stringify` would read it now: `toJSON` is
 * resolved and every object and array is copied, so the reducer's in-place
 * updates (tool status and results, input buffers, file operations, subagent
 * progress) cannot reach a queued frame. Primitives are immutable and shared, so
 * message text and large tool results are not duplicated per snapshot the way
 * `structuredClone` duplicates them. `copies` preserves shared and circular
 * references.
 */
function snapshotForWire(value: unknown, key: string, copies: Map<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (copies.has(value)) return copies.get(value);
  if (ArrayBuffer.isView(value)) {
    const copy = structuredClone(value);
    copies.set(value, copy);
    return copy;
  }
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  let source: unknown = typeof toJSON === 'function' ? toJSON.call(value, key) : value;
  // `JSON.stringify` writes a boxed number, string or boolean as its primitive.
  if (source instanceof Number || source instanceof String || source instanceof Boolean) source = source.valueOf();
  if (source === null || typeof source !== 'object') {
    copies.set(value, source);
    return source;
  }
  if (Array.isArray(source)) {
    const copy: unknown[] = new Array(source.length);
    copies.set(value, copy);
    for (let index = 0; index < source.length; index++) {
      copy[index] = snapshotForWire(source[index], String(index), copies);
    }
    return copy;
  }
  const copy: Record<string, unknown> = {};
  copies.set(value, copy);
  for (const field of Object.keys(source)) {
    const fieldCopy = snapshotForWire((source as Record<string, unknown>)[field], field, copies);
    if (field === '__proto__') {
      // Parsed JSON can hold an own `__proto__` key; assigning it would set the
      // copy's prototype and drop the key from the wire.
      Object.defineProperty(copy, field, { value: fieldCopy, enumerable: true, writable: true, configurable: true });
    } else {
      copy[field] = fieldCopy;
    }
  }
  return copy;
}

/**
 * `display_state_changed` Maps JSON-serialize to `{}`, so convert them to
 * records, and snapshot the live display state so queued wire events retain
 * point-in-time state.
 */
function toWireDisplayState(displayState: AgentControllerDisplayState): WireDisplayState {
  const copies = new Map<object, unknown>();
  const wire: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(displayState)) {
    wire[field] =
      value instanceof Map
        ? Object.fromEntries(Array.from(value, ([id, entry]) => [id, snapshotForWire(entry, String(id), copies)]))
        : snapshotForWire(value, field, copies);
  }
  return wire as WireDisplayState;
}

/**
 * The frame of the display-state event being dispatched. Every stream of a
 * session receives the same event object in one synchronous dispatch, so they
 * share one snapshot, and its JSON, rather than each building its own.
 */
let dispatchedDisplayFrame: { event: AgentControllerEvent; frame: JsonReadyAgentControllerEvent } | undefined;

function toWireDisplayEvent(
  event: Extract<AgentControllerEvent, { displayState: AgentControllerDisplayState }>,
): JsonReadyAgentControllerEvent {
  if (dispatchedDisplayFrame?.event === event) {
    // A second stream of the session: from here on the frame is fanned out, so
    // serialize it once. A lone stream never pays for the shared-JSON entry.
    return shareStreamChunk(dispatchedDisplayFrame.frame);
  }
  const frame = { ...event, displayState: toWireDisplayState(event.displayState) };
  dispatchedDisplayFrame = { event, frame };
  // The live state may change after this dispatch, so a later emit of the same
  // event object must snapshot again.
  queueMicrotask(() => {
    if (dispatchedDisplayFrame?.event === event) dispatchedDisplayFrame = undefined;
  });
  return frame;
}

/**
 * A stream whose client is this far behind is closed. The client reconnects
 * and starts again from current state, instead of the server holding an
 * ever-growing backlog for it.
 */
const SSE_MAX_PENDING_FRAMES = 5_000;
const SSE_MAX_PENDING_AGE_MS = 60_000;

type PendingFrame = { frame: unknown; queuedAt: number; turn?: number };

/**
 * Counts event-loop turns, advancing only while snapshots are being queued. A
 * client that keeps up takes everything one synchronous dispatch queued before
 * the event loop moves on, so only a snapshot still waiting in a later turn
 * means the client is behind. Its bytes stay exactly what they were.
 */
let loopTurn = 0;
let loopTurnScheduled = false;
function currentLoopTurn(): number {
  if (!loopTurnScheduled) {
    loopTurnScheduled = true;
    const next = () => {
      loopTurnScheduled = false;
      loopTurn++;
    };
    if (typeof setImmediate === 'function') setImmediate(next);
    else setTimeout(next, 0);
  }
  return loopTurn;
}

function isDisplayStateFrame(frame: unknown): boolean {
  return typeof frame === 'object' && frame !== null && (frame as { type?: unknown }).type === 'display_state_changed';
}

/** Metrics are best-effort: a failing sink must never break a client's stream. */
function emitStreamMetric(mastra: Mastra, name: string, value: number, labels: Record<string, string>): void {
  try {
    mastra.metrics?.emit(name, value, labels);
  } catch {}
}

function carriesError(event: AgentControllerEvent): event is ErrorCarryingAgentControllerEvent & { error: Error } {
  return 'error' in event && event.error instanceof Error;
}

/**
 * An `Error`'s `message`/`name` are non-enumerable, so flatten it before JSON
 * serialization, into the same identity a saved error part keeps. Compact
 * message updates and ends are already JSON-safe and pass through unchanged;
 * only `message_start` carries a message snapshot.
 */
function toWireEvent(event: AgentControllerEvent): JsonReadyAgentControllerEvent {
  if ('displayState' in event) {
    return toWireDisplayEvent(event);
  }
  if (carriesError(event)) {
    return { ...event, error: toPersistedErrorIdentity(event.error) };
  }
  return event;
}

export const STREAM_AGENT_CONTROLLER_SESSION_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId/stream',
  queryParamSchema: sessionQuerySchema.extend({
    displayState: z.preprocess(value => {
      if (value === 'true') return true;
      if (value === 'false') return false;
      return value;
    }, z.boolean().optional()),
  }),
  responseType: 'stream' as const,
  streamFormat: 'sse' as const,
  sseFlushOnConnect: true,
  pathParamSchema: sessionPathParams,
  summary: 'Stream controller session events',
  description: 'Subscribes to a session\u2019s event bus and streams events to the client over SSE.',
  tags: ['AgentController', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, sessionId, displayState, abortSignal, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getExistingSession(controller, sessionId, requestContext);

      let cleanedUp = false;
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      let stream!: ReadableStreamDefaultController;
      // Frames wait here, not in the ReadableStream, so the backlog of a client
      // that reads slower than the session emits can be bounded.
      const pending: PendingFrame[] = [];
      // Waiting snapshots, oldest first, all from the turn of the newest one.
      let snapshots: PendingFrame[] = [];
      let droppedSnapshots = 0;
      // The adapter asked for a frame and none was waiting.
      let wanted = false;
      const clearHeartbeat = () => {
        if (heartbeat) {
          clearTimeout(heartbeat);
          heartbeat = undefined;
        }
      };
      const cleanup = (closeStream = false) => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearHeartbeat();
        unsubscribe?.();
        pending.length = 0;
        snapshots = [];
        if (droppedSnapshots > 0) {
          emitStreamMetric(mastra, 'mastra_agent_controller_sse_snapshots_dropped_total', droppedSnapshots, {
            controllerId,
          });
        }
        if (closeStream) {
          try {
            stream.close();
          } catch {}
        }
      };
      const closeBehind = (reason: 'max_pending' | 'max_wait') => {
        mastra.getLogger()?.warn('Closing agent controller stream: the client is too far behind', {
          controllerId,
          sessionId,
          reason,
          pendingFrames: pending.length,
          oldestPendingMs: Date.now() - pending[0]!.queuedAt,
          droppedSnapshots,
        });
        emitStreamMetric(mastra, 'mastra_agent_controller_sse_slow_client_closes_total', 1, { controllerId, reason });
        cleanup(true);
      };
      const checkBacklog = () => {
        if (pending.length > SSE_MAX_PENDING_FRAMES) closeBehind('max_pending');
        else if (pending.length > 0 && Date.now() - pending[0]!.queuedAt > SSE_MAX_PENDING_AGE_MS) {
          closeBehind('max_wait');
        }
      };
      const push = (frame: unknown) => {
        if (cleanedUp) return;
        if (wanted) {
          wanted = false;
          try {
            stream.enqueue(frame);
          } catch {
            cleanup();
          }
          return;
        }
        const entry: PendingFrame = { frame, queuedAt: Date.now() };
        if (isDisplayStateFrame(frame)) {
          // A newer snapshot carries everything an older one does, so a
          // snapshot still waiting from an earlier turn is removed. Other
          // events are never dropped and keep their order. Every event is
          // followed by a snapshot, so an older one sits near the end.
          const turn = currentLoopTurn();
          snapshots = snapshots.filter(older => {
            if (older.turn === turn) return true;
            const index = pending.lastIndexOf(older);
            if (index !== -1) pending.splice(index, 1);
            droppedSnapshots++;
            return false;
          });
          entry.turn = turn;
          snapshots.push(entry);
        }
        pending.push(entry);
        checkBacklog();
      };
      const takeNext = (): PendingFrame | undefined => {
        const entry = pending.shift();
        if (entry && snapshots[0] === entry) snapshots.shift();
        return entry;
      };

      // The stream yields raw event objects plus `:`-prefixed SSE comments
      // (heartbeats); the server adapter frames events and passes comments
      // through verbatim. With no internal buffer, the adapter gets a frame
      // only once it has written the previous one.
      return new ReadableStream<unknown>(
        {
          start(controller) {
            stream = controller;
            const scheduleHeartbeat = () => {
              if (cleanedUp) return;
              clearHeartbeat();
              heartbeat = setTimeout(() => {
                heartbeat = undefined;
                if (cleanedUp) return;
                // A waiting frame keeps the connection busy already; a client
                // that stopped reading is closed once its oldest frame is too old.
                if (pending.length > 0) checkBacklog();
                else push(': heartbeat\n\n');
                scheduleHeartbeat();
              }, 25_000);
            };

            // Live events are not replayed, so seed a late subscriber with the
            // session's current state: the display state snapshot by default, or
            // the equivalent events for a client that opted out of snapshots.
            // This runs before subscribe() so it precedes the buffered workspace
            // events subscribe() replays; both are synchronous, so no event slips
            // between.
            if (displayState === false) {
              for (const event of session.initialStateEvents()) push(toWireEvent(event));
            } else {
              push(toWireEvent({ type: 'display_state_changed', displayState: session.displayState.get() }));
            }

            unsubscribe = session.subscribe(event => {
              if (cleanedUp || (displayState === false && event.type === 'display_state_changed')) return;
              try {
                // Queue the raw event object. The server adapter is responsible
                // for SSE framing (`data: <json>\n\n`); queuing a pre-framed
                // string here would double-encode it.
                push(toWireEvent(event));
                scheduleHeartbeat();
              } catch {
                cleanup();
              }
            });

            const abortCleanup = () => cleanup(true);
            if (abortSignal?.aborted) {
              abortCleanup();
              return;
            }
            abortSignal?.addEventListener('abort', abortCleanup, { once: true });
            scheduleHeartbeat();
          },
          pull(controller) {
            const next = takeNext();
            if (next) controller.enqueue(next.frame);
            else wanted = !cleanedUp;
          },
          cancel() {
            cleanup();
          },
        },
        { highWaterMark: 0 },
      );
    } catch (error) {
      return handleError(error, 'error streaming controller session');
    }
  },
});

export const SEND_AGENT_CONTROLLER_MESSAGE_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/messages',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: sendMessageBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Send a message to a controller session',
  description: 'Sends a user message to the session. The reply streams as events on the session\u2019s SSE stream.',
  tags: ['AgentController', 'Streaming'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, message, files, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      // Forward the server middleware's requestContext so identity injected in
      // `server.middleware` reaches dynamic instructions and tools (same as the
      // plain agent message route).
      const author = getRequestMessageAuthor(requestContext);
      ackBackgroundSessionWork({
        work: session.sendMessage({
          content: message,
          files,
          requestContext,
          ...(author ? { author } : {}),
        }),
        session,
        mastra,
        operation: 'sendMessage',
      });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error sending controller message');
    }
  },
});

export const ABORT_AGENT_CONTROLLER_SESSION_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/abort',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  responseSchema: ackResponseSchema,
  summary: 'Abort a controller session run',
  description: 'Aborts the in-flight run for the session, if any.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      // Reply once the denial of any parked tool call is stored, so a client that
      // refetches the thread right after the ack sees it.
      await session.abort();
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error aborting controller session');
    }
  },
});

export const AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/tool-approval',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: toolApprovalBodySchema,
  responseSchema: toolCommandAckResponseSchema,
  summary: 'Respond to a controller tool approval',
  description: 'Approves or declines a pending tool call surfaced by the session.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, toolCallId, approved, alwaysAllowCategory, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      // Resolve the parked approval gate so the session's own run loop drives the
      // continuation and emits its events to subscribers (the open SSE stream).
      // Calling approveToolCall/declineToolCall directly would bypass the gate,
      // leaving the run loop hung and duplicating the resumed stream.
      // Pass toolCallId so a stale request cannot resolve a different pending gate.
      const gated = toolCallId ? session.approval.isArmed({ toolCallId }) : session.approval.isArmed();
      if (gated || !toolCallId) {
        const result = session.respondToToolApproval({
          toolCallId,
          decision: !approved ? 'decline' : alwaysAllowCategory ? 'always_allow_category' : 'approve',
          requestContext,
        });
        if (!result.accepted) return { ok: false, reason: result.reason };
      } else {
        if (!(await session.hasPersistedToolApproval(toolCallId))) {
          // Other approvals still waiting means the caller answered an outdated card.
          return {
            ok: false,
            reason: session.approval.isArmed() ? ('stale_tool_call' as const) : ('not_pending' as const),
          };
        }
        // Nothing parked for this call (e.g. a card restored from history after a
        // restart): resume the stored suspended run that owns it. Claim synchronously
        // after the lookup so a concurrent duplicate decision is rejected.
        if (!session.claimToolResponse(toolCallId)) return { ok: false, reason: 'not_pending' as const };
        ackBackgroundSessionWork({
          work: session
            .respondToPersistedToolApproval({ toolCallId, approved, alwaysAllowCategory, requestContext })
            .finally(() => session.releaseToolResponse(toolCallId)),
          session,
          mastra,
          operation: 'respondToPersistedToolApproval',
        });
      }
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error responding to controller tool approval');
    }
  },
});

export const AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/tool-suspension',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: toolSuspensionBodySchema,
  responseSchema: toolCommandAckResponseSchema,
  summary: 'Respond to a suspended controller tool',
  description:
    'Resumes a suspended interactive tool (ask_user, request_access, submit_plan) with the provided resume data.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, toolCallId, runId, resumeData, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      // A resumed tool drives the run to its next terminal or suspension boundary.
      // Awaiting it holds this request open until the continuation finishes, which
      // can trip the request timeout and leave CORS mutating an already-sent response.
      // Claim the parked suspension before acking so a concurrent duplicate answer
      // (e.g. while an approved submit_plan awaits its mode switch) is rejected.
      // A run parked by a process that has since gone away is only in storage.
      // Older @mastra/core peers lack it; they only claim in-memory suspensions.
      if (typeof session.restoreStoredToolSuspension === 'function') {
        await session.restoreStoredToolSuspension(toolCallId, runId);
      }
      const claim = session.claimToolSuspension(toolCallId, runId);
      if (!claim.accepted) return { ok: false, reason: claim.reason };
      ackBackgroundSessionWork({
        work: session
          .respondToToolSuspension({ address: claim.address, resumeData, requestContext })
          .finally(() => session.releaseToolResponse(claim.claimKey)),
        session,
        mastra,
        operation: 'respondToToolSuspension',
      });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error responding to controller tool suspension');
    }
  },
});

export const STEER_AGENT_CONTROLLER_SESSION_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/steer',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: steerBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Steer the in-flight run',
  description: 'Injects a message into the running turn (interjection) without starting a new run.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, message, files, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      const author = getRequestMessageAuthor(requestContext);
      ackBackgroundSessionWork({
        work: session.steer({ content: message, files, requestContext, ...(author ? { author } : {}) }),
        session,
        mastra,
        operation: 'steer',
      });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error steering controller session');
    }
  },
});

export const SWITCH_AGENT_CONTROLLER_MODE_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/mode',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: switchModeBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Switch the session mode',
  description: 'Switches the active mode (e.g. build, plan) for the session.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, modeId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      await session.mode.switch({ modeId });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error switching controller mode');
    }
  },
});

export const SWITCH_AGENT_CONTROLLER_MODEL_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/model',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: switchModelBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Switch the session model',
  description:
    'Switches the model for the session and persists it to the active thread. Optionally applies and persists a thinking level with the model.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, modelId, thinkingLevel, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      await session.model.switch(modelId, { thinkingLevel });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error switching controller model');
    }
  },
});

export const SWITCH_AGENT_CONTROLLER_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/thread',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: switchThreadBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Switch the session thread',
  description: 'Switches the session to an existing thread (rebinding its stream and state).',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, threadId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      if (session.thread.getId() !== threadId) {
        await session.thread.switch({ threadId, requestContext });
      }
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error switching controller thread');
    }
  },
});

export const TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/threads/:threadId/owner',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: threadPathParams,
  responseSchema: transferOwnershipResponseSchema,
  summary: 'Take ownership of a thread',
  description:
    "Transfers ownership of the specified thread to the authenticated user from the request context. The thread must belong to the session's resource, and the caller needs memory write access to it. The session's active thread does not change.",
  tags: ['AgentController', 'Threads'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, threadId, requestContext }) => {
    try {
      const ownerId = getRequestMessageAuthor(requestContext)?.id;
      if (!ownerId) {
        throw new HTTPException(401, { message: 'An authenticated user is required to transfer thread ownership' });
      }
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      await controller.init();
      const resourceId = await resolveSessionResourceId(controller, sessionId);
      const thread = await controller.queryThreadById({ threadId });
      if (!thread || thread.resourceId !== resourceId) {
        throw new HTTPException(404, { message: 'Thread not found' });
      }
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId,
        thread,
        effectiveResourceId: resourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      const session = await getSession(controller, sessionId, requestContext);
      await session.thread.transferOwnership({ toOwnerId: ownerId, threadId });
      return { ok: true, ownerId };
    } catch (error) {
      return handleError(error, 'error transferring controller thread ownership');
    }
  },
});

export const GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId',
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  queryParamSchema: sessionStateQuerySchema,
  responseSchema: sessionStateResponseSchema,
  summary: 'Get session state',
  description: 'Returns the current mode, model, thread, and durable tasks for initial UI hydration.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, sessionId, threadId: requestedThreadId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getExistingSession(controller, sessionId, requestContext);
      const resourceId = session.identity.getResourceId();
      const ds = session.displayState.get();
      const threadId = requestedThreadId ?? session.thread.getId() ?? undefined;
      const storage = mastra.getStorage();
      if (threadId) {
        try {
          await authorizeControllerThreadAccess({
            mastra,
            controller,
            session,
            requestContext,
            threadId,
            resourceId,
          });
        } catch (error) {
          if (error instanceof HTTPException && error.status === 404) {
            throw new HTTPException(404, { message: `thread "${threadId}" not found` });
          }
          throw error;
        }
      }
      const threadState = threadId ? await storage?.getStore('threadState') : undefined;
      const storedTasks = threadId ? await threadState?.getState<unknown>({ threadId, type: 'task' }) : undefined;
      const parsedTasks = taskSnapshotSchema.array().safeParse(storedTasks);
      const tasks: SessionTaskSnapshot[] = parsedTasks.success ? parsedTasks.data : [];
      const om = ds.omProgress;
      const reflectionSavings =
        om.buffered.reflection.inputObservationTokens - om.buffered.reflection.observationTokens;
      const st = session.state.get() as Record<string, unknown>;
      const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
        allowed.includes(value as T) ? (value as T) : fallback;
      const oneOfOptional = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
        allowed.includes(value as T) ? (value as T) : undefined;
      return {
        controllerId,
        sessionId: session.identity.getId(),
        resourceId,
        threadId,
        modeId: session.mode.get(),
        modelId: session.model.get(),
        running: ds.isRunning === true,
        tasks,
        omProgress: {
          status: om.status,
          pendingTokens: om.pendingTokens,
          threshold: om.threshold,
          thresholdPercent: om.thresholdPercent,
          observationTokens: om.observationTokens,
          reflectionThreshold: om.reflectionThreshold,
          reflectionThresholdPercent: om.reflectionThresholdPercent,
          projectedMessageRemoval: om.buffered.observations.projectedMessageRemoval,
          projectedReflectionSavings: reflectionSavings > 0 ? reflectionSavings : 0,
        },
        tokenUsage: ds.tokenUsage,
        settings: {
          yolo: st.yolo === true,
          // No session override → omit, so clients don't mistake an inherited
          // configured default (resolved at request time) for an explicit 'off'.
          thinkingLevel: oneOfOptional(st.thinkingLevel, ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const),
          notifications: oneOf(st.notifications, ['off', 'bell', 'system', 'both'] as const, 'off'),
          smartEditing: st.smartEditing !== false,
        },
      };
    } catch (error) {
      return handleError(error, 'error reading controller session state');
    }
  },
});

export const LIST_AGENT_CONTROLLER_MODES_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/modes',
  responseType: 'json' as const,
  pathParamSchema: controllerIdPathParams,
  responseSchema: listModesResponseSchema,
  summary: 'List controller modes',
  description: 'Lists the modes configured on the controller (e.g. build, plan).',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      return {
        modes: controller.listModes().map(mode => ({ id: mode.id, name: mode.name })),
      };
    } catch (error) {
      return handleError(error, 'error listing controller modes');
    }
  },
});

const listActiveRunsResponseSchema = z.object({
  runs: z.array(
    z.object({
      runId: z.string(),
      resourceId: z.string().optional(),
      threadId: z.string(),
    }),
  ),
});

export const LIST_AGENT_CONTROLLER_ACTIVE_RUNS_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/active-runs',
  responseType: 'json' as const,
  pathParamSchema: controllerIdPathParams,
  responseSchema: listActiveRunsResponseSchema,
  summary: 'List active controller runs',
  description:
    'Lists the runs in flight on the controller across all resources, without creating or touching a session.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const runs = [];
      for (const run of controller.listActiveThreadRuns()) {
        try {
          await authorizeControllerThreadAccess({
            mastra,
            controller,
            requestContext,
            threadId: run.threadId,
            resourceId: run.resourceId ?? '',
          });
          runs.push(run);
        } catch (error) {
          const id = error && typeof error === 'object' ? (error as { id?: unknown }).id : undefined;
          if ((!(error instanceof HTTPException) || error.status !== 404) && id !== 'BRANCH_NOT_FOUND') {
            throw error;
          }
        }
      }
      return { runs };
    } catch (error) {
      return handleError(error, 'error listing active controller runs');
    }
  },
});

export const LIST_AGENT_CONTROLLER_THREADS_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId/threads',
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  queryParamSchema: listThreadsQuerySchema,
  responseSchema: listThreadsResponseSchema,
  summary: 'List session threads',
  description:
    'Lists every thread of the session\u2019s resource (not only the session\u2019s own threads), most-recently-updated first. Pass `limit` to return only the newest N (e.g. for a sidebar). Pass `tags` (a JSON-encoded object) to scope the list to threads matching every tag \u2014 e.g. `{ projectPath }` so git worktrees sharing a resourceId each see only their own threads.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, sessionId, limit, tags, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const resourceId = await resolveSessionResourceId(controller, sessionId);
      const tagEntries = tags ? Object.entries(tags).filter(([key]) => !isReservedThreadMetadataKey(key)) : [];
      // Read-only route: query storage directly instead of constructing a
      // Session. `createSession` triggers workspace/sandbox initialization
      // (5–17s stall, cost per provisioned sandbox) as a side effect — reads
      // shouldn't pay that. Session creation happens on the write path.
      // `queryThreads` lazily initializes storage (not workspace) on its own.
      const storageTags = storageTagFilter(Object.fromEntries(tagEntries));
      const max = Number(limit);
      const capped = Number.isFinite(max) && max > 0;
      const normalizedLimit = capped ? Math.floor(max) : undefined;
      // Only page in storage when it applies every tag; otherwise the tag filter
      // below runs in memory and needs the whole resource.
      const threads = await controller.queryThreads({
        resourceId,
        metadata: storageTags,
        limit: normalizedLimit !== undefined && (tagEntries.length === 0 || storageTags) ? normalizedLimit : undefined,
        matchesScope:
          tagEntries.length === 0
            ? undefined
            : thread => {
                const values = (thread.metadata as Record<string, unknown> | undefined) ?? {};
                return tagEntries.every(([key, value]) => values[key] === value);
              },
      });
      // Resolve memory once for the whole page: authorizing each thread through
      // the controller would re-query the resource for every row.
      const memoryResolvers = controller as AgentController<any> & {
        resolveMemoryForRequestContext?: (requestContext: RequestContext) => Promise<MastraMemory | undefined>;
      };
      const listMemory = await memoryResolvers.resolveMemoryForRequestContext?.call(controller, requestContext);
      const accessibleThreads = listMemory
        ? await filterThreadsByBranchAccess({
            mastra,
            requestContext,
            memory: listMemory,
            threads,
            effectiveResourceId: resourceId,
          })
        : threads;
      // A thread's metadata mixes the session scoping tags (stamped at creation,
      // e.g. `projectPath`) with internal session bookkeeping that
      // `Session.loadMetadata()` reads back (selected model/mode, observer/
      // reflector config, token usage). Return only the string-valued scoping
      // tags, skipping reserved internal keys so they never leak out as "tags"
      // or become matchable via the `tags` filter.
      const getTags = (t: { metadata?: unknown }): Record<string, string> => {
        const metadata = (t.metadata as Record<string, unknown> | undefined) ?? {};
        const result: Record<string, string> = {};
        for (const [key, value] of Object.entries(metadata)) {
          if (typeof value === 'string' && !isReservedThreadMetadataKey(key)) result[key] = value;
        }
        return result;
      };
      // A single resourceId can be shared across git worktrees of the same repo
      // (the id is derived from the git URL). When tags are supplied, scope to
      // threads whose metadata matches every tag and drop the rest, so worktree A
      // never shows worktree B's threads. Mirrors the controller's tag-aware
      // selection and the TUI's worktree-strict listing. Reserved internal keys
      // are ignored as filter tags so callers can't match on session bookkeeping.
      const scoped =
        tagEntries.length > 0
          ? accessibleThreads.filter(t => {
              const metadata = (t.metadata as Record<string, unknown> | undefined) ?? {};
              return tagEntries.every(([key, value]) => metadata[key] === value);
            })
          : accessibleThreads;
      const toTime = (t: { updatedAt?: Date; createdAt?: Date }) => (t.updatedAt ?? t.createdAt)?.getTime() ?? 0;
      const sorted = [...scoped].sort((a, b) => toTime(b) - toTime(a));
      const limited = normalizedLimit !== undefined ? sorted.slice(0, normalizedLimit) : sorted;
      // Thread run state comes from the controller-wide active-run registry,
      // which unions per-agent active thread runs across all backing agents.
      // Keyed by resourceId + threadId so it covers runs started by any session
      // on this resource — including sessions scoped to other git worktrees.
      // Using this controller-level accessor (rather than resolving an agent
      // via a Session) keeps the read path free of session/workspace
      // side-effects.
      const activeThreadIds = new Set(
        controller
          .listActiveThreadRuns()
          .filter(r => r.resourceId === resourceId)
          .map(r => r.threadId),
      );
      return {
        threads: limited.map(t => {
          const threadTags = getTags(t);
          return {
            id: t.id,
            title: t.title,
            tags: Object.keys(threadTags).length > 0 ? threadTags : undefined,
            updatedAt: t.updatedAt instanceof Date ? t.updatedAt.toISOString() : undefined,
            state: activeThreadIds.has(t.id) ? ('active' as const) : ('idle' as const),
          };
        }),
      };
    } catch (error) {
      return handleError(error, 'error listing controller threads');
    }
  },
});

export const SEND_AGENT_CONTROLLER_NOTIFICATION_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/notifications',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: sendNotificationBodySchema,
  responseSchema: z.object({
    accepted: z.boolean(),
    notificationId: z.string().optional(),
    decision: z.string().optional(),
    runId: z.string().optional(),
  }),
  summary: 'Send a notification signal to a session',
  description:
    'Delivers a notification to the session\u2019s current agent/thread. The agent\u2019s delivery policy determines whether the notification wakes an idle thread, is summarised, or is persisted for later.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({
    mastra,
    controllerId,
    sessionId,
    source,
    kind,
    summary,
    priority,
    payload,
    sourceId,
    dedupeKey,
    coalesceKey,
    attributes,
    metadata,
    requestContext,
  }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      const result = await session.sendNotificationSignal(
        {
          source,
          kind,
          summary,
          priority,
          payload,
          sourceId,
          dedupeKey,
          coalesceKey,
          attributes: attributes as Record<string, string | number | boolean | null | undefined> | undefined,
          metadata,
        },
        { requestContext },
      );
      return {
        accepted: result.accepted !== undefined,
        notificationId: result.record?.id,
        decision: result.decision?.action,
        runId: result.runId,
      };
    } catch (error) {
      return handleError(error, 'error sending controller notification');
    }
  },
});

// ---------------------------------------------------------------------------
// Thread lifecycle
// ---------------------------------------------------------------------------

export const CREATE_AGENT_CONTROLLER_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/threads',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: createThreadBodySchema,
  responseSchema: threadResponseSchema,
  summary: 'Create a new thread',
  description: 'Creates a new thread in the session (unbinds the previous thread, binds the new one).',
  tags: ['AgentController', 'Threads'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, title, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      const thread = await session.thread.create({ title, requestContext });
      return {
        id: thread.id,
        title: thread.title,
        resourceId: thread.resourceId,
        createdAt: thread.createdAt instanceof Date ? thread.createdAt.toISOString() : undefined,
        updatedAt: thread.updatedAt instanceof Date ? thread.updatedAt.toISOString() : undefined,
      };
    } catch (error) {
      return handleError(error, 'error creating controller thread');
    }
  },
});

export const DELETE_AGENT_CONTROLLER_THREAD_ROUTE = createRoute({
  method: 'DELETE',
  path: '/agent-controller/:controllerId/sessions/:sessionId/threads/:threadId',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: threadPathParams,
  responseSchema: ackResponseSchema,
  summary: 'Delete a thread',
  description: 'Deletes a thread. If the deleted thread is the active one, the session is unbound.',
  tags: ['AgentController', 'Threads'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, threadId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await session.thread.delete({ threadId, requestContext });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error deleting controller thread');
    }
  },
});

export const RENAME_AGENT_CONTROLLER_THREAD_ROUTE = createRoute({
  method: 'PUT',
  path: '/agent-controller/:controllerId/sessions/:sessionId/threads/:threadId',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: threadPathParams,
  bodySchema: renameThreadBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Rename a thread',
  description: 'Renames the specified thread.',
  tags: ['AgentController', 'Threads'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, threadId, title, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      // Ensure the thread is the active one (switch if not)
      if (session.thread.getId() !== threadId) {
        await session.thread.switch({ threadId, requestContext });
      }
      await session.thread.rename({ title });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error renaming controller thread');
    }
  },
});

export const CLONE_AGENT_CONTROLLER_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/threads/clone',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: cloneThreadBodySchema,
  responseSchema: threadResponseSchema,
  summary: 'Clone a thread',
  description: 'Clones a thread (and its messages). The session binds to the new clone.',
  tags: ['AgentController', 'Threads'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, sourceThreadId, title, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      const thread = await session.thread.clone({ sourceThreadId, title, requestContext });
      return {
        id: thread.id,
        title: thread.title,
        resourceId: thread.resourceId,
        createdAt: thread.createdAt instanceof Date ? thread.createdAt.toISOString() : undefined,
        updatedAt: thread.updatedAt instanceof Date ? thread.updatedAt.toISOString() : undefined,
      };
    } catch (error) {
      return handleError(error, 'error cloning controller thread');
    }
  },
});

/** Page size the direct store read falls back to when the caller sends no `perPage`. */
const DEFAULT_THREAD_MESSAGES_PER_PAGE = 40;

/**
 * Reads a page of thread messages through memory, so a branch thread includes the
 * history it inherits, and returns it as the direct store read does.
 *
 * `recall` sorts its result oldest-first whatever `orderBy` asked for, replaces a missing
 * `perPage` with the memory's history window, and hides system-reminder signals after the
 * store has paginated. That would make `total` and `hasMore` disagree with the page, and
 * clients that treat a short page as the start of history would stop loading.
 */
async function recallThreadMessagesPage(memory: MastraMemory, query: Parameters<MastraMemory['recall']>[0]) {
  const orderBy = query.orderBy ?? { field: 'createdAt' as const, direction: 'DESC' as const };
  const result = await memory.recall({
    ...query,
    perPage: query.perPage ?? DEFAULT_THREAD_MESSAGES_PER_PAGE,
    orderBy,
    hideSignals: false,
  });
  if (orderBy.direction !== 'DESC') return result;
  // `recall`'s ascending sort is stable and keeps messages that share a `createdAt` in the
  // order the store returned them. A stable descending sort keeps that order too, where a
  // reverse would flip each tie group against the store's own tie-break.
  const messages = [...result.messages].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  return { ...result, messages };
}

export const LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId/threads/:threadId/messages',
  responseType: 'json' as const,
  pathParamSchema: threadPathParams,
  queryParamSchema: listMessagesQuerySchema,
  responseSchema: listMessagesResponseSchema,
  summary: 'List thread messages',
  description:
    'Returns a paginated list of messages in a specific thread. The deprecated limit parameter may only be combined with page.',
  tags: ['AgentController', 'Threads'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({
    mastra,
    controllerId,
    sessionId,
    threadId,
    limit,
    page,
    perPage,
    orderBy,
    include,
    filter,
    requestContext,
  }) => {
    try {
      if (
        limit !== undefined &&
        (perPage !== undefined || orderBy !== undefined || include !== undefined || filter !== undefined)
      ) {
        throw new HTTPException(400, { message: 'limit can only be combined with page; use perPage instead' });
      }

      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const resourceId = await resolveSessionResourceId(controller, sessionId);
      const memory = await authorizeControllerThreadAccess({
        mastra,
        controller,
        requestContext,
        threadId,
        resourceId,
      });

      const isLegacyLimitQuery = limit !== undefined;
      const query =
        limit !== undefined
          ? {
              threadId,
              resourceId,
              perPage: limit,
              page: page ?? 0,
              orderBy: { field: 'createdAt' as const, direction: 'DESC' as const },
            }
          : {
              threadId,
              resourceId,
              ...(perPage !== undefined ? { perPage } : {}),
              ...(page !== undefined ? { page } : {}),
              ...(orderBy !== undefined ? { orderBy } : {}),
              ...(include !== undefined ? { include } : {}),
              ...(filter !== undefined ? { filter } : {}),
            };
      const result = memory
        ? await recallThreadMessagesPage(memory, query)
        : await controller.queryThreadMessages(query);
      const messages = isLegacyLimitQuery ? result.messages.reverse() : result.messages;

      return {
        ...result,
        messages: messages.map(m => ({
          id: m.id,
          role: m.role,
          content: m.content as { format: 2; parts: Array<{ type: string; [key: string]: unknown }> },
          createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : undefined,
          threadId: m.threadId,
          resourceId: m.resourceId,
          type: m.type,
        })),
      };
    } catch (error) {
      return handleError(error, 'error listing controller thread messages');
    }
  },
});

// ---------------------------------------------------------------------------
// Follow-up
// ---------------------------------------------------------------------------

export const FOLLOW_UP_AGENT_CONTROLLER_SESSION_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/follow-up',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: followUpBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Queue a follow-up message',
  description:
    'Queues a follow-up message. If the session is idle it sends immediately; if a run is active it queues for after completion.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, message, files, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      ackBackgroundSessionWork({
        work: session.followUp({ content: message, files, requestContext }),
        session,
        mastra,
        operation: 'followUp',
      });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error queuing controller follow-up');
    }
  },
});

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

export const LIST_AGENT_CONTROLLER_MODELS_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/models',
  responseType: 'json' as const,
  pathParamSchema: controllerIdPathParams,
  responseSchema: listModelsResponseSchema,
  summary: 'List available models',
  description: 'Lists all models available on this controller (with auth status and use counts).',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      await controller.init();
      const models = await controller.listAvailableModels();
      return {
        models: models.map(m => ({
          id: m.id,
          provider: m.provider,
          modelName: m.modelName,
          releaseDate: m.releaseDate,
          hasApiKey: m.hasApiKey,
          useCount: m.useCount,
        })),
      };
    } catch (error) {
      return handleError(error, 'error listing controller models');
    }
  },
});

// ---------------------------------------------------------------------------
// Workspace status
// ---------------------------------------------------------------------------

export const GET_AGENT_CONTROLLER_WORKSPACE_STATUS_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/workspace',
  responseType: 'json' as const,
  pathParamSchema: controllerIdPathParams,
  responseSchema: workspaceStatusResponseSchema,
  summary: 'Get workspace status',
  description: 'Returns whether the controller has a workspace configured and whether it is ready.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      await controller.init();
      return {
        hasWorkspace: controller.hasWorkspace(),
        isReady: controller.isWorkspaceReady(),
      };
    } catch (error) {
      return handleError(error, 'error reading controller workspace status');
    }
  },
});

// ---------------------------------------------------------------------------
// Observational Memory
// ---------------------------------------------------------------------------

export const GET_AGENT_CONTROLLER_OM_RECORD_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId/om',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  responseSchema: omRecordResponseSchema,
  summary: 'Get observational memory record',
  description: 'Returns the current observational memory record for the session\u2019s thread/resource.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, sessionId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getExistingSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({
        mastra,
        controller,
        session,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      const record = await controller.getObservationalMemoryRecord(session);
      return { record: record ?? undefined };
    } catch (error) {
      return handleError(error, 'error reading controller OM record');
    }
  },
});

// ---------------------------------------------------------------------------
// Resource identity
// ---------------------------------------------------------------------------

export const SET_AGENT_CONTROLLER_RESOURCE_ID_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/resource',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: z.object({ newResourceId: z.string() }),
  responseSchema: ackResponseSchema,
  summary: 'Change the session resource ID',
  description: 'Updates the session\u2019s resource identity (e.g. when a user logs in).',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, newResourceId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      await controller.setResourceId(session, { resourceId: newResourceId });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error setting controller resource ID');
    }
  },
});

export const GET_AGENT_CONTROLLER_RESOURCE_IDS_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId/resources',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  responseSchema: z.object({ resourceIds: z.array(z.string()) }),
  summary: 'Get known resource IDs',
  description: 'Lists the resource IDs known to this session (from threads).',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, sessionId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getExistingSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({
        mastra,
        controller,
        session,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      const resourceIds = await controller.getKnownResourceIds(session);
      return { resourceIds };
    } catch (error) {
      return handleError(error, 'error listing controller resource IDs');
    }
  },
});

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

const setGoalBodySchema = setAgentObjectiveBodySchema;
const updateGoalBodySchema = updateAgentObjectiveBodySchema;
const goalResponseSchema = agentObjectiveResponseSchema;

function getAgentForSession(controller: AgentController<any>, session: Session<any>): Agent {
  return controller.getCurrentAgent(session);
}

export const GET_AGENT_CONTROLLER_GOAL_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId/goal',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  responseSchema: goalResponseSchema,
  summary: 'Get the current goal',
  description: 'Returns the active/paused/done goal objective for the session\u2019s thread, if any.',
  tags: ['AgentController', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, sessionId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getExistingSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({
        mastra,
        controller,
        session,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      const threadId = session.thread.getId();
      if (!threadId) return { goal: undefined };
      const agent = getAgentForSession(controller, session);
      const record = await agent.getObjective({ threadId });
      return { goal: record ?? undefined };
    } catch (error) {
      return handleError(error, 'error reading controller goal');
    }
  },
});

export const SET_AGENT_CONTROLLER_GOAL_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/goal',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: setGoalBodySchema,
  responseSchema: goalResponseSchema,
  summary: 'Set a goal',
  description:
    'Sets a new objective for the session\u2019s thread. The agent\u2019s in-loop goal judge evaluates progress after each turn.',
  tags: ['AgentController', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, objective, judgeModelId, maxRuns, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      const threadId = session.thread.getId();
      if (!threadId) throw new HTTPException(400, { message: 'session has no active thread' });
      const agent = getAgentForSession(controller, session);
      const record = await agent.setObjective(objective, {
        threadId,
        resourceId: session.identity.getResourceId(),
        ...(judgeModelId ? { judgeModelId } : {}),
        ...(maxRuns != null ? { maxRuns } : {}),
      });
      return { goal: record ?? undefined };
    } catch (error) {
      return handleError(error, 'error setting controller goal');
    }
  },
});

export const UPDATE_AGENT_CONTROLLER_GOAL_ROUTE = createRoute({
  method: 'PUT',
  path: '/agent-controller/:controllerId/sessions/:sessionId/goal',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: updateGoalBodySchema,
  responseSchema: goalResponseSchema,
  summary: 'Update goal options',
  description: 'Updates the judge model, max runs, or status of the active goal. No-op when no goal is set.',
  tags: ['AgentController', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, judgeModelId, maxRuns, status, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      const threadId = session.thread.getId();
      if (!threadId) throw new HTTPException(400, { message: 'session has no active thread' });
      const agent = getAgentForSession(controller, session);
      const record = await agent.updateObjectiveOptions({
        threadId,
        ...(judgeModelId !== undefined ? { judgeModelId } : {}),
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        ...(status !== undefined ? { status } : {}),
      });
      return { goal: record ?? undefined };
    } catch (error) {
      return handleError(error, 'error updating controller goal');
    }
  },
});

export const CLEAR_AGENT_CONTROLLER_GOAL_ROUTE = createRoute({
  method: 'DELETE',
  path: '/agent-controller/:controllerId/sessions/:sessionId/goal',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  responseSchema: ackResponseSchema,
  summary: 'Clear the goal',
  description: 'Removes the active goal from the session\u2019s thread.',
  tags: ['AgentController', 'Goals'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      const threadId = session.thread.getId();
      if (!threadId) throw new HTTPException(400, { message: 'session has no active thread' });
      const agent = getAgentForSession(controller, session);
      await agent.clearObjective({ threadId });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error clearing controller goal');
    }
  },
});

// ---------------------------------------------------------------------------
// Prompt suggestions
// ---------------------------------------------------------------------------

export const SUGGEST_AGENT_CONTROLLER_PROMPT_ROUTE = createRoute({
  method: 'POST',
  path: '/agent-controller/:controllerId/sessions/:sessionId/prompt-suggestion',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  responseSchema: agentPromptSuggestionResponseSchema,
  summary: "Suggest the user's next prompt",
  description:
    'Predicts the message the user is likely to send next on the session\u2019s thread, from the agent\u2019s latest reply. Returns null when the current agent has prompt suggestions turned off, no thread is selected, the thread is not waiting on the user, or no message is clearly likely.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, requestContext, abortSignal }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getExistingSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({
        mastra,
        controller,
        session,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      if (typeof session.suggestNextPrompt !== 'function') {
        throw new HTTPException(501, {
          message:
            'Prompt suggestions require a newer @mastra/core version. Upgrade @mastra/core alongside @mastra/server.',
        });
      }
      return { suggestion: await session.suggestNextPrompt({ requestContext, abortSignal }) };
    } catch (error) {
      return handleError(error, 'error suggesting next prompt');
    }
  },
});

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export const GET_AGENT_CONTROLLER_PERMISSIONS_ROUTE = createRoute({
  method: 'GET',
  path: '/agent-controller/:controllerId/sessions/:sessionId/permissions',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  responseSchema: permissionRulesResponseSchema,
  summary: 'Get permission rules',
  description:
    'Returns the current permission rules (per-category and per-tool policies) for the session, plus the "Always allow" grants that apply to its current thread.',
  tags: ['AgentController', 'Permissions'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:read',
  handler: async ({ mastra, controllerId, sessionId, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getExistingSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({
        mastra,
        controller,
        session,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      const rules = session.permissions.getRules();
      return {
        categories: rules.categories as Record<string, 'allow' | 'ask' | 'deny'> | undefined,
        tools: rules.tools as Record<string, 'allow' | 'ask' | 'deny'> | undefined,
        grants: session.getGrants(),
      };
    } catch (error) {
      return handleError(error, 'error getting controller permissions');
    }
  },
});

export const SET_AGENT_CONTROLLER_CATEGORY_PERMISSION_ROUTE = createRoute({
  method: 'PUT',
  path: '/agent-controller/:controllerId/sessions/:sessionId/permissions/category',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: setCategoryPermissionBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Set permission for a tool category',
  description: 'Sets the approval policy (allow/ask/deny) for all tools in a category.',
  tags: ['AgentController', 'Permissions'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, category, policy, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      await session.permissions.setForCategory({ category, policy });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error setting controller category permission');
    }
  },
});

export const SET_AGENT_CONTROLLER_TOOL_PERMISSION_ROUTE = createRoute({
  method: 'PUT',
  path: '/agent-controller/:controllerId/sessions/:sessionId/permissions/tool',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: setToolPermissionBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Set permission for a specific tool',
  description:
    'Sets the approval policy (allow/ask/deny) for a specific tool by name. Per-tool overrides take precedence over category policies.',
  tags: ['AgentController', 'Permissions'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, toolName, policy, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      await session.permissions.setForTool({ toolName, policy });
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error setting controller tool permission');
    }
  },
});

export const REVOKE_AGENT_CONTROLLER_CATEGORY_GRANT_ROUTE = createRoute({
  method: 'DELETE',
  path: '/agent-controller/:controllerId/sessions/:sessionId/permissions/grants/categories/:category',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: categoryGrantPathParams,
  responseSchema: revokeCategoryGrantResponseSchema,
  summary: 'Revoke an "Always allow" category grant',
  description:
    'Removes an "Always allow" grant for a tool category from the session\'s current thread, so tools in that category follow their permission rule again. `revoked` is false when the thread had no such grant.',
  tags: ['AgentController', 'Permissions'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, category, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await authorizeActiveControllerSession({ mastra, controller, session, requestContext });
      const revoked = await session.revokeCategoryGrant(category);
      return { ok: true as const, revoked };
    } catch (error) {
      return handleError(error, 'error revoking controller category grant');
    }
  },
});

// ---------------------------------------------------------------------------
// Session State
// ---------------------------------------------------------------------------

const setSessionStateBodySchema = z.object({ state: z.record(z.string(), z.unknown()) });

export const SET_AGENT_CONTROLLER_SESSION_STATE_ROUTE = createRoute({
  method: 'PUT',
  path: '/agent-controller/:controllerId/sessions/:sessionId/state',
  queryParamSchema: sessionQuerySchema,
  responseType: 'json' as const,
  pathParamSchema: sessionPathParams,
  bodySchema: setSessionStateBodySchema,
  responseSchema: ackResponseSchema,
  summary: 'Set session state',
  description:
    'Merges the provided key-value pairs into the session state. Existing keys not in the payload are preserved.',
  tags: ['AgentController'],
  requiresAuth: true,
  requiresPermission: 'agent-controller:execute',
  handler: async ({ mastra, controllerId, sessionId, state, requestContext }) => {
    try {
      const controller = getAgentControllerOrThrow(mastra, controllerId);
      const session = await getSession(controller, sessionId, requestContext);
      await session.state.set(state as Record<string, unknown>);
      return { ok: true };
    } catch (error) {
      return handleError(error, 'error setting controller session state');
    }
  },
});
