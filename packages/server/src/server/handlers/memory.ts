import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/di';
import { ErrorCategory, MastraError } from '@mastra/core/error';
import type {
  MastraMemory,
  ObservationalMemoryRecords,
  ObservationalMemorySettings,
  StorageThreadType,
} from '@mastra/core/memory';
import { stripClientAuthoredTurnMarks } from '@mastra/core/memory';
import type { MastraStorage, MemoryStorage, StorageListThreadsOutput } from '@mastra/core/storage';
import { generateEmptyFromSchema } from '@mastra/core/utils';
import { MASTRA_USER_KEY } from '../constants';
import { MastraFGAPermissions } from '../fga-permissions';
import { HTTPException } from '../http-exception';
import {
  threadIdPathParams,
  agentIdQuerySchema,
  optionalAgentIdQuerySchema,
  getMemoryStatusQuerySchema,
  getMemoryConfigQuerySchema,
  listThreadsQuerySchema,
  getThreadByIdQuerySchema,
  listMessagesQuerySchema,
  getWorkingMemoryQuerySchema,
  deleteThreadQuerySchema,
  deleteMessagesQuerySchema,
  getMemoryStatusNetworkQuerySchema,
  listThreadsNetworkQuerySchema,
  getThreadByIdNetworkQuerySchema,
  listMessagesNetworkQuerySchema,
  saveMessagesNetworkQuerySchema,
  createThreadNetworkQuerySchema,
  updateThreadNetworkQuerySchema,
  deleteThreadNetworkQuerySchema,
  deleteMessagesNetworkQuerySchema,
  memoryStatusResponseSchema,
  memoryConfigResponseSchema,
  listThreadsResponseSchema,
  getThreadByIdResponseSchema,
  listMessagesResponseSchema,
  getWorkingMemoryResponseSchema,
  saveMessagesBodySchema,
  createThreadBodySchema,
  updateThreadBodySchema,
  updateWorkingMemoryBodySchema,
  deleteMessagesBodySchema,
  searchMemoryQuerySchema,
  saveMessagesResponseSchema,
  updateWorkingMemoryResponseSchema,
  searchMemoryResponseSchema,
  deleteThreadResponseSchema,
  deleteMessagesResponseSchema,
  cloneThreadBodySchema,
  cloneThreadResponseSchema,
  transferThreadBodySchema,
  transferThreadResponseSchema,
  getObservationalMemoryQuerySchema,
  getObservationalMemoryResponseSchema,
  awaitBufferStatusBodySchema,
  awaitBufferStatusResponseSchema,
} from '../schemas/memory';
import { createRoute } from '../server-adapter/routes/route-builder';
import type { Context } from '../types';
import { assertStoredAgentAccess } from './agent-access';

import { handleError } from './error';
import {
  getGatewayClient,
  isGatewayAgentAsync,
  isGatewayV2,
  toLocalThread,
  toLocalMessage,
  toLocalOMRecord,
} from './gateway-memory-client';
import type { GatewayMemoryClient } from './gateway-memory-client';
import {
  validateBody,
  getEffectiveResourceId,
  getContextResourceId,
  getEffectiveThreadId,
  enforceThreadAccess,
  getHandlerFGAProvider,
} from './utils';

interface MemoryContext extends Context {
  agentId?: string;
  resourceId?: string;
  threadId?: string;
  requestContext: RequestContext;
}

/**
 * Enforces thread access on a gateway thread before its observational memory is read.
 * Returns false when the thread doesn't exist: the gateway only serves OM through thread paths, so a
 * record behind a missing thread (new chat, or mid-deletion) has no owner to check against. Unlike
 * local storage there is no resource-only lookup to fall back to, even for the deprecated resource scope.
 */
async function enforceGatewayThreadAccess({
  gwClient,
  mastra,
  requestContext,
  threadId,
  effectiveResourceId,
}: {
  gwClient: GatewayMemoryClient;
  mastra: Context['mastra'];
  requestContext?: RequestContext;
  threadId: string;
  effectiveResourceId: string;
}): Promise<boolean> {
  const result = await gwClient.getThread(threadId);
  await enforceThreadAccess({
    mastra,
    requestContext,
    threadId,
    thread: result ? toLocalThread(result.thread) : null,
    effectiveResourceId,
  });
  return !!result;
}

interface SearchResult {
  id: string;
  role: string;
  content: string;
  createdAt: Date;
  threadId?: string;
  threadTitle?: string;
  score?: number;
  context?: {
    before?: SearchResult[];
    after?: SearchResult[];
  };
}

function hasFGAUser(requestContext?: RequestContext): requestContext is RequestContext {
  const user = requestContext?.get('user');
  return !!user && typeof user === 'object';
}

function shouldFilterThreadsWithFGA(mastra: any, requestContext?: RequestContext): requestContext is RequestContext {
  return !!getHandlerFGAProvider(mastra, requestContext) && hasFGAUser(requestContext);
}

async function filterAccessibleThreads({
  mastra,
  requestContext,
  threads,
}: {
  mastra: any;
  requestContext?: RequestContext;
  threads: StorageThreadType[];
}): Promise<StorageThreadType[]> {
  const fgaProvider = getHandlerFGAProvider(mastra, requestContext);
  if (!fgaProvider || !hasFGAUser(requestContext) || threads.length === 0) {
    return threads;
  }

  return fgaProvider.filterAccessible(
    requestContext.get('user') as { id: string; [key: string]: unknown },
    threads,
    'thread',
    MastraFGAPermissions.MEMORY_READ,
  );
}

function paginateThreads({
  threads,
  page,
  perPage,
}: {
  threads: StorageThreadType[];
  page?: number;
  perPage?: number | false;
}): StorageListThreadsOutput {
  const effectivePage = page ?? 0;
  const effectivePerPage: number | false = perPage ?? 100;

  if (effectivePerPage === false) {
    return {
      threads,
      page: effectivePage,
      perPage: false,
      total: threads.length,
      hasMore: false,
    };
  }

  const start = effectivePage * effectivePerPage;
  const pagedThreads = threads.slice(start, start + effectivePerPage);

  return {
    threads: pagedThreads,
    page: effectivePage,
    perPage: effectivePerPage,
    total: threads.length,
    hasMore: start + pagedThreads.length < threads.length,
  };
}

async function enforceDeleteMessagesThreadAccess({
  mastra,
  requestContext,
  memoryStore,
  messageIds,
  effectiveResourceId,
}: {
  mastra: any;
  requestContext?: RequestContext;
  memoryStore: MemoryStorage;
  messageIds: string[];
  effectiveResourceId?: string;
}): Promise<void> {
  const { messages } = await memoryStore.listMessagesById({ messageIds });
  const threadIds = [...new Set(messages.map(m => m.threadId).filter(Boolean))] as string[];

  if (messages.some(message => !message.threadId)) {
    throw new HTTPException(403, { message: 'Access denied: unable to verify message thread access' });
  }

  for (const threadId of threadIds) {
    const thread = await memoryStore.getThreadById({ threadId });
    if (!thread) {
      throw new HTTPException(403, { message: 'Access denied: unable to verify message thread access' });
    }

    await enforceThreadAccess({
      mastra,
      requestContext,
      threadId,
      thread,
      effectiveResourceId,
      permission: MastraFGAPermissions.MEMORY_DELETE,
    });
  }
}

export function getTextContent(message: MastraDBMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  if (message.content && typeof message.content === 'object' && 'parts' in message.content) {
    const textPart = message.content.parts.find(p => p.type === 'text');
    return textPart?.text || '';
  }
  return '';
}

async function getMemoryFromContext({
  mastra,
  agentId,
  requestContext,
  allowMissingAgent = false,
}: Pick<MemoryContext, 'mastra' | 'agentId' | 'requestContext'> & {
  allowMissingAgent?: boolean;
}): Promise<MastraMemory | null | undefined> {
  const logger = mastra.getLogger();
  let agent;
  let fromStore = false;
  if (agentId) {
    try {
      agent = mastra.getAgentById(agentId);
    } catch (error) {
      logger.debug('Error getting agent from mastra, searching agents for agent', error);
    }
  }
  if (agentId && !agent) {
    logger.debug('Agent not found in registered agents, trying stored agents', { agentId });
    try {
      const storedAgent = (await mastra.getEditor()?.agent.getById(agentId)) ?? null;
      if (storedAgent) {
        agent = storedAgent;
        fromStore = true;
      }
    } catch (error) {
      logger.debug('Error getting stored agent', error);
    }
  }

  if (agentId && !agent) {
    logger.debug('Stored agent not found, searching sub-agents', { agentId });
    const agents = mastra.listAgents();
    if (Object.keys(agents || {}).length) {
      for (const [_, ag] of Object.entries(agents)) {
        try {
          const subAgents = await ag.listAgents({ requestContext });

          if (subAgents[agentId]) {
            agent = subAgents[agentId];
            break;
          }
        } catch (error) {
          logger.debug('Error getting agent from agent', error);
        }
      }
    }
  }

  // Sub-agents (`SubAgent`) have no raw config and are never stored agents; everything else is checked. A hidden
  // agent takes the missing-agent path, so the response can't reveal that the id exists.
  if (agent && 'toRawConfig' in agent && !canReadAgent(agent, agentId!, requestContext, fromStore)) {
    agent = undefined;
  }

  if (agentId && !agent) {
    if (allowMissingAgent) {
      logger.debug('Agent not found in any resolution tier, returning null for storage fallback', { agentId });
      return null;
    }
    throw new HTTPException(404, { message: 'Agent not found' });
  }

  if (agent) {
    return await agent.getMemory({
      requestContext,
    });
  }
}

/**
 * Gets the storage from context, used as a fallback when agent memory can't be resolved.
 * This covers both cases where no agentId is provided and where the agentId refers to
 * a stored agent whose memory instance can't be hydrated (e.g. no editor configured).
 */
function getStorageFromContext({ mastra }: Pick<MemoryContext, 'mastra'>): MastraStorage | undefined {
  return mastra.getStorage();
}

function agentSupportsMemory(agent: Agent | null): boolean {
  if (!agent) return true; // unresolved → storage fallback still applies

  const candidate = agent as Agent & {
    supportsMemory?: () => boolean;
    hasOwnMemory?: () => boolean;
  };

  // Explicit opt-out via duck-typed supportsMemory() (kept as an escape hatch)
  if (typeof candidate.supportsMemory === 'function' && !candidate.supportsMemory()) {
    return false;
  }

  // A resolved agent with no own memory genuinely has memory disabled
  if (typeof candidate.hasOwnMemory === 'function' && !candidate.hasOwnMemory()) {
    return false;
  }

  return true;
}

/**
 * Gets the agent from context for OM processor detection.
 */
async function getAgentFromContext({
  mastra,
  agentId,
  requestContext,
}: Pick<MemoryContext, 'mastra' | 'agentId' | 'requestContext'>): Promise<Agent | null> {
  if (!agentId) return null;

  const logger = mastra.getLogger();
  let agent: Agent | null = null;

  // First try registered agents
  try {
    agent = mastra.getAgentById(agentId);
  } catch (error) {
    logger.debug('Error getting agent from mastra', error);
  }

  // Then try stored agents
  let fromStore = false;
  if (!agent) {
    logger.debug('Agent not found in registered agents, trying stored agents', { agentId });
    try {
      const storedAgent = (await mastra.getEditor()?.agent.getById(agentId)) ?? null;
      if (storedAgent) {
        agent = storedAgent;
        fromStore = true;
      }
    } catch (error) {
      logger.debug('Error getting stored agent', error);
    }
  }

  // Finally search sub-agents with requestContext
  if (!agent) {
    logger.debug('Stored agent not found, searching sub-agents', { agentId });
    const agents = mastra.listAgents();
    if (Object.keys(agents || {}).length) {
      for (const [_, ag] of Object.entries(agents)) {
        try {
          const nestedAgents = await ag.listAgents({ requestContext });
          const nestedAgent = nestedAgents[agentId];
          if (nestedAgent instanceof Agent) {
            agent = nestedAgent;
            break;
          }
        } catch (error) {
          logger.debug('Error getting agent from agent', error);
        }
      }
    }
  }

  // A hidden agent is reported as missing, so the response can't reveal that the id exists.
  if (agent && !canReadAgent(agent, agentId, requestContext, fromStore)) {
    return null;
  }
  return agent;
}

/** Whether the caller may read the agent; a denied stored agent is handled exactly like a missing one. */
function canReadAgent(
  agent: Pick<Agent, 'source' | 'toRawConfig'>,
  agentId: string,
  requestContext: RequestContext,
  fromStore: boolean,
): boolean {
  try {
    assertStoredAgentAccess({ agent, agentId, requestContext, access: 'read', fromStore });
    return true;
  } catch (error) {
    if (error instanceof HTTPException && error.status === 404) return false;
    throw error;
  }
}

/**
 * Gets Observational Memory configuration from an agent's processors.
 * Returns null if OM is not enabled.
 */
async function getOMConfigFromAgent(
  agent: Agent,
  requestContext?: RequestContext,
): Promise<{
  enabled: boolean;
  scope?: 'thread' | 'resource';
  shareTokenBudget?: boolean;
  messageTokens?: number | { min: number; max: number };
  observationTokens?: number | { min: number; max: number };
  observationModel?: string;
  reflectionModel?: string;
  observationModelRouting?: Array<{ upTo: number; model: string }>;
  reflectionModelRouting?: Array<{ upTo: number; model: string }>;
} | null> {
  try {
    // Guard against older @mastra/core versions that don't have resolveProcessorById
    if (typeof agent.resolveProcessorById !== 'function') {
      return null;
    }
    const omProcessor = await agent.resolveProcessorById('observational-memory', requestContext);
    if (!omProcessor) {
      return null;
    }

    // Use getResolvedConfig if available (properly resolves model names)
    // Fall back to .config for backwards compatibility
    const hasResolvedConfig = typeof (omProcessor as any).getResolvedConfig === 'function';

    if (hasResolvedConfig) {
      const resolvedConfig = await (omProcessor as any).getResolvedConfig(requestContext);
      return {
        enabled: true,
        scope: resolvedConfig.scope || 'resource',
        shareTokenBudget: resolvedConfig.shareTokenBudget,
        messageTokens: resolvedConfig.observation?.messageTokens,
        observationTokens: resolvedConfig.reflection?.observationTokens,
        observationModel: resolvedConfig.observation?.model,
        reflectionModel: resolvedConfig.reflection?.model,
        observationModelRouting: resolvedConfig.observation?.routing,
        reflectionModelRouting: resolvedConfig.reflection?.routing,
      };
    }

    // Fallback for older processor versions
    const processorConfig = (omProcessor as any).config || {};
    return {
      enabled: true,
      scope: processorConfig.scope || 'resource',
      shareTokenBudget: processorConfig.shareTokenBudget,
      messageTokens: processorConfig.observation?.messageTokens,
      observationTokens: processorConfig.reflection?.observationTokens,
      observationModel: undefined,
      reflectionModel: undefined,
      observationModelRouting: undefined,
      reflectionModelRouting: undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Observational Memory settings reported by a memory adapter that runs OM itself, such as hosted
 * memory. Undefined when OM comes from the agent's own processor (or core predates this hook).
 */
async function getMemoryOMSettings(
  memory: MastraMemory | null | undefined,
  requestContext: RequestContext,
): Promise<ObservationalMemorySettings | undefined> {
  if (!memory || typeof memory.getObservationalMemoryConfig !== 'function') return undefined;
  const settings = await memory.getObservationalMemoryConfig({ requestContext });
  return settings?.enabled ? settings : undefined;
}

/**
 * Reads OM records through the memory adapter after the same thread access check the local path
 * uses. An empty adapter result stays empty; it never falls back to another storage.
 */
async function readMemoryOMRecords({
  memory,
  settings,
  mastra,
  requestContext,
  threadId,
  resourceId,
  historyLimit,
  from,
  to,
  offset,
}: {
  memory: MastraMemory;
  settings: ObservationalMemorySettings;
  mastra: any;
  requestContext: RequestContext;
  threadId?: string;
  resourceId: string;
  historyLimit?: number;
  from?: Date;
  to?: Date;
  offset?: number;
}): Promise<ObservationalMemoryRecords> {
  if (threadId) {
    const thread = await memory.getThreadById({ threadId });
    await enforceThreadAccess({ mastra, requestContext, threadId, thread, effectiveResourceId: resourceId });
    // A thread-scoped record without its thread (new chat, or mid-deletion) has no owner to check against
    if (!thread && settings.scope !== 'resource') {
      return { record: null, history: [] };
    }
  }
  const result = await memory.getObservationalMemoryRecords({
    threadId,
    resourceId,
    historyLimit,
    from,
    to,
    offset,
    requestContext,
  });
  return result ?? { record: null, history: [] };
}

/**
 * Gets Observational Memory status for a specific resource/thread.
 */
async function getOMStatus(
  memoryStorage: MemoryStorage,
  resourceId: string,
  threadId?: string,
): Promise<{
  hasRecord: boolean;
  originType?: string;
  lastObservedAt?: Date | null;
  tokenCount?: number;
  observationTokenCount?: number;
  isObserving?: boolean;
  isReflecting?: boolean;
} | null> {
  try {
    const record = await memoryStorage.getObservationalMemory(threadId ?? null, resourceId);
    if (!record) {
      return { hasRecord: false };
    }

    return {
      hasRecord: true,
      originType: record.originType,
      lastObservedAt: record.lastObservedAt ?? null,
      tokenCount: record.totalTokensObserved,
      observationTokenCount: record.observationTokenCount,
      isObserving: record.isObserving,
      isReflecting: record.isReflecting,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Route Definitions (new pattern - handlers defined inline with createRoute)
// ============================================================================

export const GET_MEMORY_STATUS_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/status',
  mcp: {
    toolset: 'memory',
    name: 'get_memory_status',
    description: 'Show whether an agent has memory, its memory configuration, and its Observational Memory status.',
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  queryParamSchema: getMemoryStatusQuerySchema,
  responseSchema: memoryStatusResponseSchema,
  summary: 'Get memory status',
  description: 'Returns the current status of the memory system including configuration and health information',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, resourceId, threadId, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);

      // Check if this is a gateway agent first
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      const isGateway = agent ? await isGatewayAgentAsync(agent, requestContext) : false;
      if (agent && isGateway) {
        const gwClient = getGatewayClient(mastra);
        if (gwClient) {
          // Gateway memory is available — check for OM status via gateway
          let omStatus:
            | {
                enabled: boolean;
                hasRecord?: boolean;
                originType?: string;
                lastObservedAt?: Date;
                tokenCount?: number;
                observationTokenCount?: number;
                isObserving?: boolean;
                isReflecting?: boolean;
              }
            | undefined;

          if (effectiveResourceId && effectiveThreadId) {
            let threadResult: Awaited<ReturnType<typeof gwClient.getThread>> | undefined;
            try {
              threadResult = await gwClient.getThread(effectiveThreadId);
            } catch {
              // Ownership can't be verified, so skip the record lookup and keep status best-effort
              omStatus = { enabled: true };
            }
            if (threadResult !== undefined) {
              await enforceThreadAccess({
                mastra,
                requestContext,
                threadId: effectiveThreadId,
                thread: threadResult ? toLocalThread(threadResult.thread) : null,
                effectiveResourceId,
              });
            }
            if (threadResult === null) {
              // A thread-scoped record without its thread has no owner to check against
              omStatus = { enabled: true, hasRecord: false };
            } else if (threadResult) {
              try {
                const { record } = await gwClient.getObservationRecord(effectiveThreadId, effectiveResourceId);
                if (record) {
                  omStatus = {
                    enabled: true,
                    hasRecord: true,
                    originType: record.originType,
                    lastObservedAt: record.lastObservedAt ? new Date(record.lastObservedAt) : undefined,
                    tokenCount: record.totalTokensObserved,
                    observationTokenCount: record.observationTokenCount,
                    isObserving: record.isObserving,
                    isReflecting: record.isReflecting,
                  };
                } else {
                  omStatus = { enabled: true, hasRecord: false };
                }
              } catch {
                omStatus = { enabled: true };
              }
            }
          } else {
            omStatus = { enabled: true };
          }

          return { result: true, memoryType: 'gateway' as const, observationalMemory: omStatus };
        }
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });

      if (memory) {
        // Check for Observational Memory
        let omStatus:
          | {
              enabled: boolean;
              hasRecord?: boolean;
              originType?: string;
              lastObservedAt?: Date;
              tokenCount?: number;
              observationTokenCount?: number;
              isObserving?: boolean;
              isReflecting?: boolean;
            }
          | undefined;

        const agentOMConfig = agent ? await getOMConfigFromAgent(agent, requestContext) : null;
        const memoryOM =
          agent && !agentOMConfig?.enabled ? await getMemoryOMSettings(memory, requestContext) : undefined;

        if (memoryOM) {
          if (effectiveResourceId && (effectiveThreadId || memoryOM.scope === 'resource')) {
            const { record } = await readMemoryOMRecords({
              memory,
              settings: memoryOM,
              mastra,
              requestContext,
              threadId: effectiveThreadId,
              resourceId: effectiveResourceId,
            });
            omStatus = record
              ? {
                  enabled: true,
                  hasRecord: true,
                  originType: record.originType,
                  lastObservedAt: record.lastObservedAt ?? undefined,
                  tokenCount: record.totalTokensObserved,
                  observationTokenCount: record.observationTokenCount,
                  isObserving: record.isObserving,
                  isReflecting: record.isReflecting,
                }
              : { enabled: true, hasRecord: false };
          } else {
            omStatus = { enabled: true };
          }
        } else if (agent) {
          const omConfig = agentOMConfig;
          let threadMissing = false;
          if (omConfig?.enabled && effectiveResourceId && effectiveThreadId) {
            const thread = await memory.getThreadById({ threadId: effectiveThreadId });
            await enforceThreadAccess({
              mastra,
              requestContext,
              threadId: effectiveThreadId,
              thread,
              effectiveResourceId,
            });
            // A thread-scoped record without its thread (new chat, or mid-deletion) has no owner to check against
            threadMissing = !thread && omConfig.scope !== 'resource';
          }
          if (omConfig?.enabled && effectiveResourceId && threadMissing) {
            omStatus = { enabled: true, hasRecord: false };
          } else if (omConfig?.enabled && effectiveResourceId) {
            // For resource-scoped OM, lookup by resourceId only (threadId=null)
            const omThreadId = omConfig.scope === 'resource' ? undefined : effectiveThreadId;
            // Get OM status from the agent's memory storage (not mastra.getStorage())
            try {
              const memoryStore = await memory.storage.getStore('memory');
              if (memoryStore) {
                const status = await getOMStatus(memoryStore, effectiveResourceId, omThreadId);
                if (status) {
                  omStatus = {
                    enabled: true,
                    ...status,
                    // Convert null to undefined for schema compatibility
                    lastObservedAt: status.lastObservedAt ?? undefined,
                  };
                } else {
                  omStatus = { enabled: true, hasRecord: false };
                }
              }
            } catch {
              // Storage not configured, just mark as enabled
              omStatus = { enabled: true };
            }
          } else if (omConfig?.enabled) {
            omStatus = { enabled: true };
          }
        }

        return { result: true, memoryType: 'local' as const, observationalMemory: omStatus };
      }

      if (!agentSupportsMemory(agent)) {
        return { result: false };
      }

      // Fallback to storage (covers unresolved/stored agents and the no-agentId case)
      const storage = getStorageFromContext({ mastra });
      if (storage) {
        return { result: true };
      }

      return { result: false };
    } catch (error) {
      return handleError(error, 'Error getting memory status');
    }
  },
});

export const GET_MEMORY_CONFIG_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/config',
  mcp: {
    toolset: 'memory',
    name: 'get_memory_status',
    description: 'Show whether an agent has memory, its memory configuration, and its Observational Memory status.',
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  queryParamSchema: getMemoryConfigQuerySchema,
  responseSchema: memoryConfigResponseSchema,
  summary: 'Get memory configuration',
  description: 'Returns the memory configuration for a specific agent or the system default',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, requestContext }) => {
    try {
      // For gateway agents, return config with default OM thresholds
      // These match @mastra/memory's OBSERVATIONAL_MEMORY_DEFAULTS
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (agent && (await isGatewayAgentAsync(agent, requestContext)) && getGatewayClient(mastra)) {
        return {
          memoryType: 'gateway' as const,
          config: {
            observationalMemory: {
              enabled: true,
              scope: 'thread' as const,
              messageTokens: 30_000,
              observationTokens: 40_000,
            },
          },
        };
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });

      if (!memory) {
        // Return null config when memory is not configured (Issue #11765)
        // This allows the playground UI to gracefully handle agents without memory
        return { config: null };
      }

      // Get the merged configuration (defaults + custom)
      const config = memory.getMergedThreadConfig({});

      // Check for Observational Memory config
      let omConfig:
        | {
            enabled: boolean;
            scope?: 'thread' | 'resource';
            messageTokens?: number | { min: number; max: number };
            observationTokens?: number | { min: number; max: number };
            observationModel?: string;
            reflectionModel?: string;
          }
        | undefined;

      if (agent) {
        const agentOMConfig = await getOMConfigFromAgent(agent, requestContext);
        omConfig = agentOMConfig?.enabled
          ? agentOMConfig
          : ((await getMemoryOMSettings(memory, requestContext)) ?? agentOMConfig ?? { enabled: false });
      }

      return {
        config: {
          ...config,
          observationalMemory: omConfig,
        },
      };
    } catch (error) {
      return handleError(error, 'Error getting memory configuration');
    }
  },
});

export const GET_OBSERVATIONAL_MEMORY_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/observational-memory',
  mcp: {
    toolset: 'memory',
    name: 'get_observations',
    description:
      "Get the current Observational Memory record (the agent's condensed observations) for a thread or resource.",
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  queryParamSchema: getObservationalMemoryQuerySchema,
  responseSchema: getObservationalMemoryResponseSchema,
  summary: 'Get observational memory data',
  description: 'Returns the current observational memory record and optional history for a resource/thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, resourceId, threadId, from, to, offset, limit, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);

      // Verify agent has OM enabled
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (!agent) {
        throw new HTTPException(404, { message: 'Agent not found' });
      }

      const historyLimit = limit ?? 5;
      const historyOptions = { from, to, offset };

      // Gateway OM: proxy to gateway API
      const gwClient = (await isGatewayAgentAsync(agent, requestContext)) ? getGatewayClient(mastra) : null;
      if (gwClient) {
        if (
          effectiveResourceId &&
          effectiveThreadId &&
          (await enforceGatewayThreadAccess({
            gwClient,
            mastra,
            requestContext,
            threadId: effectiveThreadId,
            effectiveResourceId,
          }))
        ) {
          const [recordResult, historyResult] = await Promise.all([
            gwClient.getObservationRecord(effectiveThreadId, effectiveResourceId),
            gwClient.getObservationHistory(effectiveThreadId, {
              resourceId: effectiveResourceId,
              limit: historyLimit,
              from,
              to,
              offset,
            }),
          ]);
          return {
            record: recordResult.record ? toLocalOMRecord(recordResult.record) : null,
            history: historyResult.records?.length > 0 ? historyResult.records.map(toLocalOMRecord) : undefined,
          };
        }
        // No threadId or resourceId yet (e.g. /chat/new), or the thread is gone — return empty
        return { record: null, history: undefined };
      }

      const omConfig = await getOMConfigFromAgent(agent, requestContext);
      if (!omConfig?.enabled) {
        // Memory adapters that run OM themselves (hosted memory) serve their own records
        const adapterMemory = await getMemoryFromContext({ mastra, agentId, requestContext });
        const memoryOM = await getMemoryOMSettings(adapterMemory, requestContext);
        if (!adapterMemory || !memoryOM) {
          throw new HTTPException(400, { message: 'Observational Memory is not enabled for this agent' });
        }
        if (!effectiveResourceId) {
          throw new HTTPException(400, { message: 'resourceId is required for observational memory lookup' });
        }
        const { record, history } = await readMemoryOMRecords({
          memory: adapterMemory,
          settings: memoryOM,
          mastra,
          requestContext,
          threadId: effectiveThreadId,
          resourceId: effectiveResourceId,
          historyLimit,
          from,
          to,
          offset,
        });
        return { record, history: history.length > 0 ? history : undefined };
      }

      // Get storage from the agent's memory (not mastra.getStorage())
      // This ensures we use the same storage the agent uses for OM
      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });
      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not configured for this agent' });
      }

      let memoryStore: MemoryStorage | undefined;
      try {
        memoryStore = await memory.storage.getStore('memory');
      } catch {
        throw new HTTPException(400, { message: 'Memory storage is not initialized' });
      }
      if (!memoryStore) {
        throw new HTTPException(400, { message: 'Memory storage is not initialized' });
      }

      if (!effectiveResourceId) {
        throw new HTTPException(400, { message: 'resourceId is required for observational memory lookup' });
      }
      if (effectiveThreadId) {
        const thread = await memory.getThreadById({ threadId: effectiveThreadId });
        await enforceThreadAccess({ mastra, requestContext, threadId: effectiveThreadId, thread, effectiveResourceId });
        // A thread-scoped record without its thread (new chat, or mid-deletion) has no owner to check against
        if (!thread && omConfig.scope !== 'resource') {
          return { record: null, history: undefined };
        }
      }

      // For resource-scoped OM, lookup by resourceId only (threadId=null)
      const omThreadId = omConfig.scope === 'resource' ? null : (effectiveThreadId ?? null);

      // Get current record
      const record = await memoryStore.getObservationalMemory(omThreadId, effectiveResourceId);

      // Get history
      const history = await memoryStore.getObservationalMemoryHistory(
        omThreadId,
        effectiveResourceId,
        historyLimit,
        historyOptions,
      );

      return {
        record: record ?? null,
        history: history.length > 0 ? history : undefined,
      };
    } catch (error) {
      return handleError(error, 'Error getting observational memory');
    }
  },
});

export const AWAIT_BUFFER_STATUS_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/observational-memory/buffer-status',
  responseType: 'json',
  bodySchema: awaitBufferStatusBodySchema,
  responseSchema: awaitBufferStatusResponseSchema,
  summary: 'Await observational memory buffering completion',
  description:
    'Blocks until any in-flight buffering operations complete for the given thread/resource, then returns the updated record',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, resourceId, threadId, requestContext }: MemoryContext) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);

      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (!agent) {
        throw new HTTPException(404, { message: 'Agent not found' });
      }

      // Gateway proxy: poll the gateway OM record until buffering flags clear
      const gwClient = (await isGatewayAgentAsync(agent, requestContext)) ? getGatewayClient(mastra) : null;
      if (gwClient) {
        if (
          effectiveResourceId &&
          effectiveThreadId &&
          (await enforceGatewayThreadAccess({
            gwClient,
            mastra,
            requestContext,
            threadId: effectiveThreadId,
            effectiveResourceId,
          }))
        ) {
          const maxWaitMs = 30_000;
          const pollIntervalMs = 1_000;
          const deadline = Date.now() + maxWaitMs;

          let record: ReturnType<typeof toLocalOMRecord> | null = null;
          while (Date.now() < deadline) {
            const result = await gwClient.getObservationRecord(effectiveThreadId, effectiveResourceId);
            record = result.record ? toLocalOMRecord(result.record) : null;
            if (!record || (!record.isBufferingObservation && !record.isBufferingReflection)) {
              break;
            }
            await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
          }
          return { record };
        }
        return { record: null };
      }

      const omConfig = await getOMConfigFromAgent(agent, requestContext);
      if (!omConfig?.enabled) {
        // An adapter's readable record does not establish buffering completion.
        const adapterMemory = await getMemoryFromContext({ mastra, agentId, requestContext });
        const memoryOM = await getMemoryOMSettings(adapterMemory, requestContext);
        if (!adapterMemory || !memoryOM) {
          throw new HTTPException(400, { message: 'Observational Memory is not enabled for this agent' });
        }
        if (!effectiveResourceId) {
          throw new HTTPException(400, { message: 'resourceId is required' });
        }
        if (effectiveThreadId) {
          const thread = await adapterMemory.getThreadById({ threadId: effectiveThreadId });
          await enforceThreadAccess({
            mastra,
            requestContext,
            threadId: effectiveThreadId,
            thread,
            effectiveResourceId,
          });
          const result = await adapterMemory.waitForObservationalMemoryBuffering?.({
            threadId: effectiveThreadId,
            resourceId: effectiveResourceId,
          });
          if (result) return result;
        }
        throw new HTTPException(501, {
          message: 'Observational Memory adapter does not support waiting for buffering',
        });
      }

      // Resolve the OM processor to call waitForBuffering
      const omProcessor = await agent.resolveProcessorById('observational-memory', requestContext);
      if (!omProcessor || typeof (omProcessor as any).waitForBuffering !== 'function') {
        throw new HTTPException(400, { message: 'Observational Memory processor not available' });
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });
      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not configured for this agent' });
      }

      let memoryStore: MemoryStorage | undefined;
      try {
        memoryStore = await memory.storage.getStore('memory');
      } catch {
        throw new HTTPException(400, { message: 'Memory storage is not initialized' });
      }
      if (!memoryStore) {
        throw new HTTPException(400, { message: 'Memory storage is not initialized' });
      }

      if (!effectiveResourceId) {
        throw new HTTPException(400, { message: 'resourceId is required' });
      }
      if (effectiveThreadId) {
        const thread = await memory.getThreadById({ threadId: effectiveThreadId });
        await enforceThreadAccess({ mastra, requestContext, threadId: effectiveThreadId, thread, effectiveResourceId });
        // A thread-scoped record without its thread (new chat, or mid-deletion) has no owner to check against
        if (!thread && omConfig.scope !== 'resource') {
          return { record: null };
        }
      }

      // Block until buffering completes (30s timeout)
      await (omProcessor as any).waitForBuffering(effectiveThreadId, effectiveResourceId);

      const omThreadId = omConfig.scope === 'resource' ? null : (effectiveThreadId ?? null);
      const record = await memoryStore.getObservationalMemory(omThreadId, effectiveResourceId);

      return { record: record ?? null };
    } catch (error) {
      console.error('Error awaiting buffer status', error);
      return handleError(error, 'Error awaiting buffer status');
    }
  },
});

export const LIST_THREADS_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/threads',
  mcp: {
    toolset: 'memory',
    name: 'list_threads',
    description: 'List conversation threads you can access, newest first.',
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  queryParamSchema: listThreadsQuerySchema,
  responseSchema: listThreadsResponseSchema,
  summary: 'List memory threads',
  description:
    'Returns a paginated list of conversation threads with optional filtering by resource ID and/or metadata',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, resourceId, metadata, requestContext, page, perPage, orderBy }) => {
    try {
      // Use effective resourceId (context key takes precedence over client-provided value)
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);

      // Gateway proxy: list threads from gateway API
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      const isGateway = agent ? await isGatewayAgentAsync(agent, requestContext) : false;
      if (agent && isGateway) {
        const gwClient = getGatewayClient(mastra);
        if (gwClient) {
          if (shouldFilterThreadsWithFGA(mastra, requestContext)) {
            const initialResult = await gwClient.listThreads({
              resourceId: effectiveResourceId,
              limit: 1,
              offset: 0,
            });
            const allThreads =
              initialResult.total > 0
                ? (
                    await gwClient.listThreads({
                      resourceId: effectiveResourceId,
                      limit: initialResult.total,
                      offset: 0,
                    })
                  ).threads.map(toLocalThread)
                : [];
            const accessibleThreads = await filterAccessibleThreads({
              mastra,
              requestContext,
              threads: allThreads,
            });
            return paginateThreads({
              threads: accessibleThreads,
              page,
              perPage,
            });
          }

          const effectivePage = page ?? 0;
          const effectivePerPage = perPage ?? 100;
          const offset = effectivePage * effectivePerPage;
          const result = await gwClient.listThreads({
            resourceId: effectiveResourceId,
            limit: effectivePerPage,
            offset,
          });
          return {
            threads: result.threads.map(toLocalThread),
            page: effectivePage,
            perPage: effectivePerPage,
            total: result.total,
            hasMore: offset + result.threads.length < result.total,
          };
        }
      }

      // Build filter object dynamically based on provided parameters
      const filter: { resourceId?: string; metadata?: Record<string, unknown> } | undefined =
        effectiveResourceId || metadata ? {} : undefined;

      if (effectiveResourceId) {
        filter!.resourceId = effectiveResourceId;
      }
      if (metadata) {
        filter!.metadata = metadata;
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });

      if (memory) {
        const result = await memory.listThreads(
          shouldFilterThreadsWithFGA(mastra, requestContext)
            ? {
                filter,
                perPage: false,
                orderBy,
              }
            : {
                filter,
                page,
                perPage,
                orderBy,
              },
        );
        if (!shouldFilterThreadsWithFGA(mastra, requestContext)) {
          return result;
        }

        const accessibleThreads = await filterAccessibleThreads({
          mastra,
          requestContext,
          threads: result.threads,
        });
        return paginateThreads({
          threads: accessibleThreads,
          page,
          perPage,
        });
      }

      if (agent && isGateway && isGatewayV2(mastra) && !agentSupportsMemory(agent)) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      // Fallback to storage (covers stored agents whose memory can't be resolved)
      const storage = getStorageFromContext({ mastra });
      if (storage) {
        const memoryStore = await storage.getStore('memory');
        if (memoryStore) {
          const result = await memoryStore.listThreads(
            shouldFilterThreadsWithFGA(mastra, requestContext)
              ? {
                  filter,
                  perPage: false,
                  orderBy,
                }
              : {
                  filter,
                  page,
                  perPage,
                  orderBy,
                },
          );
          if (!shouldFilterThreadsWithFGA(mastra, requestContext)) {
            return result;
          }

          const accessibleThreads = await filterAccessibleThreads({
            mastra,
            requestContext,
            threads: result.threads,
          });
          return paginateThreads({
            threads: accessibleThreads,
            page,
            perPage,
          });
        }
      }

      throw new HTTPException(400, { message: 'Memory is not initialized' });
    } catch (error) {
      return handleError(error, 'Error listing threads');
    }
  },
});

export const GET_THREAD_BY_ID_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/threads/:threadId',
  mcp: {
    toolset: 'memory',
    name: 'get_thread',
    description: 'Get a conversation thread by id.',
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: getThreadByIdQuerySchema,
  responseSchema: getThreadByIdResponseSchema,
  summary: 'Get thread by ID',
  description: 'Returns details for a specific conversation thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, threadId, resourceId, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      validateBody({ threadId: effectiveThreadId });

      // Gateway proxy: get thread from gateway API
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      const isGateway = agent ? await isGatewayAgentAsync(agent, requestContext) : false;
      if (agent && isGateway) {
        const gwClient = getGatewayClient(mastra);
        if (gwClient) {
          const result = await gwClient.getThread(effectiveThreadId!);
          if (!result) {
            // Thread hasn't been created on gateway yet (created on first message).
            // Return a placeholder so the UI doesn't error.
            return {
              id: effectiveThreadId!,
              resourceId: effectiveResourceId ?? '',
              title: '',
              metadata: {},
              createdAt: new Date(),
              updatedAt: new Date(),
            };
          }
          const thread = toLocalThread(result.thread);
          await enforceThreadAccess({
            mastra,
            requestContext,
            threadId: effectiveThreadId!,
            thread,
            effectiveResourceId,
          });
          return thread;
        }
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });
      if (memory) {
        const thread = await memory.getThreadById({ threadId: effectiveThreadId! });
        if (!thread) {
          throw new HTTPException(404, { message: 'Thread not found' });
        }
        await enforceThreadAccess({
          mastra,
          requestContext,
          threadId: effectiveThreadId!,
          thread,
          effectiveResourceId,
        });
        return thread;
      }

      // Fallback to storage (covers stored agents whose memory can't be resolved)
      const storage = getStorageFromContext({ mastra });
      if (storage) {
        const memoryStore = await storage.getStore('memory');
        if (memoryStore) {
          const thread = await memoryStore.getThreadById({ threadId: effectiveThreadId! });
          if (!thread) {
            throw new HTTPException(404, { message: 'Thread not found' });
          }
          await enforceThreadAccess({
            mastra,
            requestContext,
            threadId: effectiveThreadId!,
            thread,
            effectiveResourceId,
          });
          return thread;
        }
      }

      throw new HTTPException(400, { message: 'Memory is not initialized' });
    } catch (error) {
      return handleError(error, 'Error getting thread');
    }
  },
});

export const LIST_MESSAGES_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/threads/:threadId/messages',
  mcp: {
    toolset: 'memory',
    name: 'list_messages',
    description: 'List the messages in a conversation thread.',
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: listMessagesQuerySchema,
  responseSchema: listMessagesResponseSchema,
  summary: 'List thread messages',
  description: 'Returns a paginated list of messages in a conversation thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: (async ({
    mastra,
    agentId,
    threadId,
    resourceId,
    perPage,
    page,
    orderBy,
    include,
    filter,
    includeSystemReminders,
    requestContext,
  }: any) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      validateBody({ threadId: effectiveThreadId });

      if (!effectiveThreadId) {
        throw new HTTPException(400, { message: 'No threadId found' });
      }

      // Gateway proxy: list messages from gateway API
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      const isGateway = agent ? await isGatewayAgentAsync(agent, requestContext) : false;
      if (agent && isGateway) {
        const gwClient = getGatewayClient(mastra);
        if (gwClient) {
          if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
            throw new HTTPException(501, {
              message:
                'Gateway memory message metadata filters are not supported by this gateway endpoint. Remove filter.metadata or query a local memory store.',
            });
          }

          // Validate thread ownership before returning messages
          const threadResult = await gwClient.getThread(effectiveThreadId);
          if (threadResult) {
            await enforceThreadAccess({
              mastra,
              requestContext,
              threadId: effectiveThreadId,
              thread: toLocalThread(threadResult.thread),
              effectiveResourceId,
            });
          }

          const effectivePage = page ?? 0;
          const effectivePerPage = perPage ?? 100;
          const offset = effectivePage * effectivePerPage;
          const result = await gwClient.listMessages(effectiveThreadId, {
            limit: effectivePerPage,
            offset,
            order: orderBy?.direction?.toLowerCase(),
          });
          if (!result) {
            throw new HTTPException(404, { message: 'Thread not found' });
          }
          return {
            messages: result.messages.map(toLocalMessage),
            uiMessages: result.messages.map(toLocalMessage),
          };
        }
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });

      if (memory) {
        const thread = await memory.getThreadById({ threadId: effectiveThreadId });
        if (!thread) {
          throw new HTTPException(404, { message: 'Thread not found' });
        }
        await enforceThreadAccess({
          mastra,
          requestContext,
          threadId: effectiveThreadId,
          thread,
          effectiveResourceId,
        });

        const result = await memory.recall({
          threadId: effectiveThreadId,
          resourceId: effectiveResourceId,
          perPage,
          page,
          orderBy,
          include,
          filter,
          includeSystemReminders,
        });
        const uiMessages = (result as { uiMessages?: unknown }).uiMessages;
        return {
          ...result,
          uiMessages: Array.isArray(uiMessages) ? uiMessages : null,
        };
      }

      if (agent && isGateway && isGatewayV2(mastra) && !agentSupportsMemory(agent)) {
        return { messages: [], uiMessages: [] };
      }

      // Fallback to storage (covers stored agents whose memory can't be resolved)
      const storage = getStorageFromContext({ mastra });
      if (storage) {
        const memoryStore = await storage.getStore('memory');
        if (memoryStore) {
          const thread = await memoryStore.getThreadById({ threadId: effectiveThreadId });
          if (!thread) {
            throw new HTTPException(404, { message: 'Thread not found' });
          }
          await enforceThreadAccess({
            mastra,
            requestContext,
            threadId: effectiveThreadId,
            thread,
            effectiveResourceId,
          });

          const result = await memoryStore.listMessages({
            threadId: effectiveThreadId,
            resourceId: effectiveResourceId,
            perPage,
            page,
            orderBy,
            include,
            filter,
          });
          return {
            ...result,
            uiMessages: null,
          };
        }
      }

      // Return empty messages when memory is not configured (Issue #11765)
      // This allows the playground UI to gracefully handle agents without memory
      return { messages: [], uiMessages: [] };
    } catch (error) {
      return handleError(error, 'Error getting messages');
    }
  }) as any,
});

export const GET_WORKING_MEMORY_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/threads/:threadId/working-memory',
  mcp: {
    toolset: 'memory',
    name: 'get_working_memory',
    description: "Inspect an agent's working memory for a thread or resource without modifying it.",
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: getWorkingMemoryQuerySchema,
  responseSchema: getWorkingMemoryResponseSchema,
  summary: 'Get working memory',
  description: 'Returns the working memory state for a thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, threadId, resourceId, requestContext, memoryConfig }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      validateBody({ threadId: effectiveThreadId });

      // Gateway agents: working memory is not a local concept
      const gwAgent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (gwAgent && (await isGatewayAgentAsync(gwAgent, requestContext)) && getGatewayClient(mastra)) {
        return { workingMemory: null, source: 'thread' as const, workingMemoryTemplate: null, threadExists: true };
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });
      if (!memory) {
        // Return null working memory when memory is not configured (Issue #11765)
        // This allows the playground UI to gracefully handle agents without memory
        return { workingMemory: null, source: 'thread' as const, workingMemoryTemplate: null, threadExists: false };
      }
      const thread = await memory.getThreadById({ threadId: effectiveThreadId! });
      const config = memory.getMergedThreadConfig(memoryConfig || {});
      const source: 'thread' | 'resource' =
        config.workingMemory?.scope !== 'thread' && effectiveResourceId ? 'resource' : 'thread';
      if (thread || source === 'resource') {
        await enforceThreadAccess({
          mastra,
          requestContext,
          threadId: effectiveThreadId!,
          thread,
          effectiveResourceId,
        });
      }
      const threadExists = !!thread;
      const template = await memory.getWorkingMemoryTemplate({ memoryConfig });
      const workingMemoryTemplate =
        template?.format === 'json'
          ? { ...template, content: JSON.stringify(generateEmptyFromSchema(template.content)) }
          : template;
      const workingMemory = await memory.getWorkingMemory({
        threadId: effectiveThreadId!,
        resourceId: effectiveResourceId,
        memoryConfig,
      });
      return { workingMemory, source, workingMemoryTemplate, threadExists };
    } catch (error) {
      return handleError(error, 'Error getting working memory');
    }
  },
});

export const GET_RESOURCE_WORKING_MEMORY_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/working-memory',
  mcp: {
    toolset: 'memory',
    name: 'get_working_memory',
    description: "Inspect an agent's working memory for a thread or resource without modifying it.",
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  queryParamSchema: getWorkingMemoryQuerySchema,
  responseSchema: getWorkingMemoryResponseSchema,
  summary: 'Get resource working memory',
  description: 'Returns resource-scoped working memory without requiring a thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, resourceId, requestContext, memoryConfig }) => {
    try {
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      validateBody({ resourceId: effectiveResourceId });
      const fgaProvider = getHandlerFGAProvider(mastra, requestContext);
      if (fgaProvider) {
        const user = requestContext?.get(MASTRA_USER_KEY) ?? requestContext?.get('user');
        if (!user || typeof user !== 'object') {
          throw new HTTPException(403, { message: 'FGA authorization denied: authenticated user is required' });
        }
        const allowed = await fgaProvider.check(user, {
          resource: { type: 'resource', id: effectiveResourceId! },
          permission: MastraFGAPermissions.MEMORY_READ,
          context: { resourceId: effectiveResourceId, requestContext },
        });
        if (!allowed) {
          throw new HTTPException(403, { message: 'FGA authorization denied: resource working memory access' });
        }
      }
      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });
      if (!memory) {
        return { workingMemory: null, source: 'resource' as const, workingMemoryTemplate: null, threadExists: false };
      }
      const config = memory.getMergedThreadConfig(memoryConfig || {});
      if (config.workingMemory?.scope === 'thread') {
        throw new HTTPException(400, { message: 'threadId is required for thread-scoped working memory' });
      }
      const template = await memory.getWorkingMemoryTemplate({ memoryConfig });
      const workingMemoryTemplate =
        template?.format === 'json'
          ? { ...template, content: JSON.stringify(generateEmptyFromSchema(template.content)) }
          : template;
      const store = await memory.storage.getStore('memory');
      let resource: Awaited<ReturnType<NonNullable<typeof store>['getResourceById']>> = null;
      if (config.workingMemory?.enabled) {
        if (!store) {
          throw new HTTPException(400, { message: 'Memory storage is not initialized' });
        }
        resource = await store.getResourceById({ resourceId: effectiveResourceId! });
      }
      return {
        workingMemory: resource?.workingMemory || null,
        source: 'resource' as const,
        workingMemoryTemplate,
        threadExists: false,
      };
    } catch (error) {
      return handleError(error, 'Error getting resource working memory');
    }
  },
});

export const SAVE_MESSAGES_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/save-messages',
  responseType: 'json',
  queryParamSchema: agentIdQuerySchema,
  bodySchema: saveMessagesBodySchema,
  responseSchema: saveMessagesResponseSchema,
  summary: 'Save messages',
  description: 'Saves new messages to memory',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, messages, requestContext }) => {
    try {
      const effectiveResourceId = getEffectiveResourceId(requestContext, undefined);
      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });

      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      if (!messages) {
        throw new HTTPException(400, { message: 'Messages are required' });
      }

      if (!Array.isArray(messages)) {
        throw new HTTPException(400, { message: 'Messages should be an array' });
      }

      // The body schema is intentionally permissive (unknown[]); narrow to the
      // fields this handler validates and normalizes.
      const incomingMessages = messages as Array<
        { id?: string; threadId?: string; resourceId?: string; createdAt?: string | Date } & Record<string, unknown>
      >;

      const resourceIdByThread = new Map<string, string>();
      for (const message of incomingMessages) {
        if (!message.threadId || !message.resourceId) {
          continue;
        }
        const existingResourceId = resourceIdByThread.get(message.threadId);
        if (!existingResourceId) {
          resourceIdByThread.set(message.threadId, message.resourceId);
        } else if (existingResourceId !== message.resourceId) {
          throw new HTTPException(400, {
            message: 'All messages for the same threadId must use the same resourceId.',
          });
        }
      }

      // Validate that all messages have threadId and resourceId
      const invalidMessages = incomingMessages.filter(message => !message.threadId || !message.resourceId);
      if (invalidMessages.length > 0) {
        throw new HTTPException(400, {
          message: `All messages must have threadId and resourceId fields. Found ${invalidMessages.length} invalid message(s).`,
        });
      }

      // If effectiveResourceId is set, validate all messages belong to this resource
      if (effectiveResourceId) {
        const unauthorizedMessages = incomingMessages.filter(message => message.resourceId !== effectiveResourceId);
        if (unauthorizedMessages.length > 0) {
          throw new HTTPException(403, {
            message: 'Access denied: cannot save messages for a different resource',
          });
        }

        // Validate that all threads belong to this resource (prevents cross-resource data pollution)
        const threadIds = [...new Set(incomingMessages.map(m => m.threadId).filter(Boolean))] as string[];
        for (const threadId of threadIds) {
          const thread = await memory.getThreadById({ threadId });
          await enforceThreadAccess({
            mastra,
            requestContext,
            threadId,
            thread,
            effectiveResourceId,
            permission: MastraFGAPermissions.MEMORY_WRITE,
          });
        }
      } else {
        const threadIds = [...new Set(incomingMessages.map(m => m.threadId).filter(Boolean))] as string[];
        for (const threadId of threadIds) {
          const thread = await memory.getThreadById({ threadId });
          await enforceThreadAccess({
            mastra,
            requestContext,
            threadId,
            thread,
            effectiveResourceId: resourceIdByThread.get(threadId),
            permission: MastraFGAPermissions.MEMORY_WRITE,
          });
        }
      }

      const processedMessages = incomingMessages.map(message => ({
        ...message,
        id: message.id || memory.generateId(),
        createdAt: message.createdAt ? new Date(message.createdAt) : new Date(),
      }));
      stripClientAuthoredTurnMarks(processedMessages);

      const result = await memory.saveMessages({ messages: processedMessages as any, memoryConfig: {} });
      return result;
    } catch (error) {
      return handleError(error, 'Error saving messages');
    }
  },
});

/**
 * Thread settings the agent controller saves on thread metadata. Clients
 * writing thread metadata must not be able to set them, or a metadata write
 * could turn an approval gate off (`permissionRules`) or erase a thread's
 * memory isolation (`isolatedMemory`).
 */
const SERVER_OWNED_THREAD_METADATA_KEYS = ['permissionRules', 'isolatedMemory'] as const;

/**
 * Drops server-owned keys from client input and carries over their stored values, if any.
 * Returns `undefined` only when the client sent no metadata and there is nothing stored to keep.
 */
function withServerOwnedThreadMetadata(
  metadata: Record<string, unknown> | undefined,
  stored?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = { ...metadata };
  for (const key of SERVER_OWNED_THREAD_METADATA_KEYS) {
    delete result[key];
    if (stored && key in stored) result[key] = stored[key];
  }
  return metadata === undefined && Object.keys(result).length === 0 ? undefined : result;
}

export const CREATE_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/threads',
  mcp: {
    toolset: 'memory',
    name: 'create_thread',
    description: 'Create a conversation thread.',
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  queryParamSchema: agentIdQuerySchema,
  bodySchema: createThreadBodySchema,
  responseSchema: getThreadByIdResponseSchema,
  summary: 'Create thread',
  description: 'Creates a new conversation thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, resourceId, title, metadata, threadId, requestContext }) => {
    try {
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      const effectiveThreadId = threadId ?? mastra.generateId();
      validateBody({ resourceId: effectiveResourceId });

      // Gateway proxy: create thread via gateway API
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (agent && (await isGatewayAgentAsync(agent, requestContext))) {
        const gwClient = getGatewayClient(mastra);
        if (gwClient) {
          // Creating with an existing id upserts the thread, so validate ownership of any existing thread first
          const existing = threadId ? await gwClient.getThread(effectiveThreadId) : null;
          await enforceThreadAccess({
            mastra,
            requestContext,
            threadId: effectiveThreadId,
            thread: existing ? toLocalThread(existing.thread) : null,
            effectiveResourceId,
            permission: MastraFGAPermissions.MEMORY_WRITE,
          });
          const result = await gwClient.createThread({
            id: effectiveThreadId,
            resourceId: effectiveResourceId!,
            title,
            metadata: withServerOwnedThreadMetadata(metadata, existing?.thread.metadata),
          });
          return toLocalThread(result.thread);
        }
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });

      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      // Creating with an existing id upserts the thread, so validate ownership of any existing thread first
      const existing = threadId ? await memory.getThreadById({ threadId: effectiveThreadId }) : null;
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveThreadId,
        thread: existing,
        effectiveResourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });

      const result = await memory.createThread({
        resourceId: effectiveResourceId!,
        title,
        metadata: withServerOwnedThreadMetadata(metadata, existing?.metadata),
        threadId: effectiveThreadId,
      });
      return result;
    } catch (error) {
      return handleError(error, 'Error saving thread to memory');
    }
  },
});

export const UPDATE_THREAD_ROUTE = createRoute({
  method: 'PATCH',
  path: '/memory/threads/:threadId',
  mcp: {
    toolset: 'memory',
    name: 'update_thread',
    description: "Update a thread's title or metadata.",
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: agentIdQuerySchema,
  bodySchema: updateThreadBodySchema,
  responseSchema: getThreadByIdResponseSchema,
  summary: 'Update thread',
  description: 'Updates a conversation thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, threadId, title, metadata, resourceId, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      validateBody({ threadId: effectiveThreadId });

      // Gateway proxy: update thread via gateway API
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (agent && (await isGatewayAgentAsync(agent, requestContext))) {
        const gwClient = getGatewayClient(mastra);
        if (gwClient) {
          // Validate ownership before mutating
          const existing = await gwClient.getThread(effectiveThreadId!);
          if (existing) {
            await enforceThreadAccess({
              mastra,
              requestContext,
              threadId: effectiveThreadId!,
              thread: toLocalThread(existing.thread),
              effectiveResourceId,
              permission: MastraFGAPermissions.MEMORY_WRITE,
            });
          }
          const result = await gwClient.updateThread(effectiveThreadId!, {
            title,
            metadata: withServerOwnedThreadMetadata(metadata, existing?.thread.metadata),
          });
          if (!result) {
            throw new HTTPException(404, { message: 'Thread not found' });
          }
          return toLocalThread(result.thread);
        }
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });

      const updatedAt = new Date();

      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      const thread = await memory.getThreadById({ threadId: effectiveThreadId! });
      if (!thread) {
        throw new HTTPException(404, { message: 'Thread not found' });
      }
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveThreadId!,
        thread,
        effectiveResourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });

      // Metadata is written back whole, so take it from a read just before the save: a server-owned
      // value such as isolatedMemory written while access was checked must not be lost.
      const latest = await memory.getThreadById({ threadId: effectiveThreadId! });
      if (!latest || latest.resourceId !== thread.resourceId) {
        throw new HTTPException(404, { message: 'Thread not found' });
      }
      const updatedThread = {
        ...latest,
        title: title !== undefined ? title : latest.title,
        metadata: metadata !== undefined ? withServerOwnedThreadMetadata(metadata, latest.metadata) : latest.metadata,
        // Don't allow changing resourceId if effectiveResourceId is set (prevents reassigning threads)
        resourceId: effectiveResourceId || resourceId || thread.resourceId,
        createdAt: thread.createdAt,
        updatedAt,
      };

      const result = await memory.saveThread({ thread: updatedThread });
      return {
        ...result,
        resourceId: result.resourceId ?? null,
      };
    } catch (error) {
      return handleError(error, 'Error updating thread');
    }
  },
});

export const DELETE_THREAD_ROUTE = createRoute({
  method: 'DELETE',
  path: '/memory/threads/:threadId',
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: deleteThreadQuerySchema,
  responseSchema: deleteThreadResponseSchema,
  summary: 'Delete thread',
  description: 'Deletes a conversation thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, threadId, resourceId, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      validateBody({ threadId: effectiveThreadId });

      // Gateway proxy: delete thread via gateway API
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (agent && (await isGatewayAgentAsync(agent, requestContext))) {
        const gwClient = getGatewayClient(mastra);
        if (gwClient) {
          // Validate ownership before deleting
          const existing = await gwClient.getThread(effectiveThreadId!);
          if (existing) {
            await enforceThreadAccess({
              mastra,
              requestContext,
              threadId: effectiveThreadId!,
              thread: toLocalThread(existing.thread),
              effectiveResourceId,
              permission: MastraFGAPermissions.MEMORY_DELETE,
            });
          }
          const deleteResult = await gwClient.deleteThread(effectiveThreadId!);
          if (!deleteResult.ok) {
            throw new HTTPException(404, { message: 'Thread not found on gateway' });
          }
          return { result: 'Thread deleted' };
        }
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });
      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      const thread = await memory.getThreadById({ threadId: effectiveThreadId! });
      if (!thread) {
        throw new HTTPException(404, { message: 'Thread not found' });
      }
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveThreadId!,
        thread,
        effectiveResourceId,
        permission: MastraFGAPermissions.MEMORY_DELETE,
      });

      await memory.deleteThread(effectiveThreadId!);
      return { result: 'Thread deleted' };
    } catch (error) {
      return handleError(error, 'Error deleting thread');
    }
  },
});

export const CLONE_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/threads/:threadId/clone',
  mcp: {
    toolset: 'memory',
    name: 'clone_thread',
    description: 'Copy a thread and its messages into a new thread.',
    requires: capabilities => capabilities.memory,
  },
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: agentIdQuerySchema,
  bodySchema: cloneThreadBodySchema,
  responseSchema: cloneThreadResponseSchema,
  summary: 'Clone thread',
  description: 'Creates a copy of a conversation thread with all its messages',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, threadId, newThreadId, resourceId, title, metadata, options, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      const effectiveNewThreadId = newThreadId ?? mastra.generateId();
      validateBody({ threadId: effectiveThreadId });

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });
      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      // Validate source thread ownership
      const sourceThread = await memory.getThreadById({ threadId: effectiveThreadId! });
      if (!sourceThread) {
        throw new HTTPException(404, { message: 'Source thread not found' });
      }
      const cloneResourceId = effectiveResourceId ?? sourceThread.resourceId ?? undefined;
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveThreadId!,
        thread: sourceThread,
        effectiveResourceId,
      });
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveNewThreadId,
        effectiveResourceId: cloneResourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      const result = await memory.cloneThread({
        sourceThreadId: effectiveThreadId!,
        newThreadId: effectiveNewThreadId,
        resourceId: cloneResourceId,
        title,
        metadata: withServerOwnedThreadMetadata(metadata),
        options,
      });

      return result;
    } catch (error) {
      return handleError(error, 'Error cloning thread');
    }
  },
});

export const TRANSFER_THREAD_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/threads/:threadId/transfer',
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: optionalAgentIdQuerySchema,
  bodySchema: transferThreadBodySchema,
  responseSchema: transferThreadResponseSchema,
  summary: 'Transfer thread ownership',
  description:
    'Reassigns a thread and all of its messages to a different resource. Requires a privileged (non-resource-scoped) context.',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, threadId, resourceId, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      validateBody({ threadId: effectiveThreadId });

      // Privilege gate: a resource-scoped caller (user/tenant) must not reassign ownership.
      const scopeId = getContextResourceId(requestContext);
      if (scopeId) {
        throw new HTTPException(403, {
          message: 'Thread transfer requires a privileged (non-resource-scoped) context',
        });
      }

      // Without a resource scope we can only authorize the transfer through FGA. If
      // `server.auth` is configured but there is no FGA provider to authorize the
      // caller, an unscoped request would otherwise be treated as privileged, which
      // would let any authenticated caller reassign ownership. Reject that state
      // rather than granting an implicit privilege.
      const server = mastra.getServer?.();
      if (server?.auth && !getHandlerFGAProvider(mastra, requestContext)) {
        throw new HTTPException(403, {
          message:
            'Thread transfer requires explicit authorization. Configure an FGA provider (memory:write) to authorize privileged, non-resource-scoped transfers.',
        });
      }

      // Intentional: when neither `server.auth` nor `server.fga` is configured the
      // entire memory API is open by design (an unauthenticated server already exposes
      // thread update/delete). Transfer grants no capability an attacker on such a
      // server lacks, so an unscoped context is treated as privileged here — matching
      // sibling mutation routes rather than adding a route-specific restriction.

      const agent = agentId ? await getAgentFromContext({ mastra, agentId, requestContext }) : undefined;
      if (agent && (await isGatewayAgentAsync(agent, requestContext))) {
        throw new HTTPException(501, { message: 'Thread transfer is not supported for gateway agents' });
      }

      // Resolve either the agent's memory or, for agent-less (storage-backed) memory,
      // the memory store directly so a transfer without an `agentId` still works.
      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });
      const memoryStore = memory ? undefined : await getStorageFromContext({ mastra })?.getStore('memory');
      if (!memory && !memoryStore) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      const sourceThread = memory
        ? await memory.getThreadById({ threadId: effectiveThreadId! })
        : await memoryStore!.getThreadById({ threadId: effectiveThreadId! });
      if (!sourceThread) {
        throw new HTTPException(404, { message: 'Thread not found' });
      }

      // Privileged context: ownership check is a no-op, but FGA MEMORY_WRITE still applies when configured.
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveThreadId!,
        thread: sourceThread,
        effectiveResourceId: undefined,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });

      const result = memory
        ? await memory.updateThreadResourceId({ threadId: effectiveThreadId!, resourceId })
        : await memoryStore!.updateThreadResourceId({ threadId: effectiveThreadId!, resourceId });

      return { ...result, resourceId: result.resourceId ?? null };
    } catch (error) {
      return handleError(error, 'Error transferring thread');
    }
  },
});

export const UPDATE_WORKING_MEMORY_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/threads/:threadId/working-memory',
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: agentIdQuerySchema,
  bodySchema: updateWorkingMemoryBodySchema,
  responseSchema: updateWorkingMemoryResponseSchema,
  summary: 'Update working memory',
  description: 'Updates the working memory state for a thread',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, threadId, resourceId, memoryConfig, workingMemory, mode, requestContext }) => {
    try {
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      validateBody({ threadId: effectiveThreadId, workingMemory });

      // Gateway agents: working memory not applicable, no-op
      const gwAgent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (gwAgent && (await isGatewayAgentAsync(gwAgent, requestContext)) && getGatewayClient(mastra)) {
        return { success: true };
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });
      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }
      const thread = await memory.getThreadById({ threadId: effectiveThreadId! });
      if (!thread) {
        throw new HTTPException(404, { message: 'Thread not found' });
      }
      await enforceThreadAccess({
        mastra,
        requestContext,
        threadId: effectiveThreadId!,
        thread,
        effectiveResourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });

      if (mode === 'merge') {
        if (!(await memory.supportsAtomicWorkingMemoryMerge())) {
          throw new HTTPException(400, {
            message: 'Working memory merge is not supported by the configured storage adapter',
          });
        }
        try {
          await memory.mergeWorkingMemory({
            threadId: effectiveThreadId!,
            resourceId: effectiveResourceId,
            workingMemory,
            memoryConfig,
          });
        } catch (error) {
          if (error instanceof MastraError && error.category === ErrorCategory.USER) {
            throw new HTTPException(400, { message: error.message });
          }
          throw error;
        }
        return { success: true };
      }

      await memory.updateWorkingMemory({
        threadId: effectiveThreadId!,
        resourceId: effectiveResourceId,
        workingMemory,
        memoryConfig,
      });
      return { success: true };
    } catch (error) {
      return handleError(error, 'Error updating working memory');
    }
  },
});

export const DELETE_MESSAGES_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/messages/delete',
  responseType: 'json',
  queryParamSchema: deleteMessagesQuerySchema,
  bodySchema: deleteMessagesBodySchema,
  responseSchema: deleteMessagesResponseSchema,
  summary: 'Delete messages',
  description: 'Deletes specific messages from memory',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, resourceId, messageIds, requestContext }) => {
    try {
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);

      if (messageIds === undefined || messageIds === null) {
        throw new HTTPException(400, { message: 'messageIds is required' });
      }

      // Normalize messageIds to the format expected by deleteMessages
      // Convert single values to arrays and extract IDs from objects
      let normalizedIds: string[] | { id: string }[];

      if (Array.isArray(messageIds)) {
        // Already an array - keep as is (could be string[] or { id: string }[])
        normalizedIds = messageIds;
      } else if (typeof messageIds === 'string') {
        // Single string ID - wrap in array
        normalizedIds = [messageIds];
      } else {
        // Single object with id property - wrap in array
        normalizedIds = [messageIds];
      }

      // Extract string IDs for validation and deletion
      const stringIds = normalizedIds.map(id => (typeof id === 'string' ? id : id.id));

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext, allowMissingAgent: true });

      // If effectiveResourceId is set, validate ownership of all messages before deletion
      // Fail closed: if we can't verify ownership, deny deletion
      if (effectiveResourceId && stringIds.length > 0) {
        const storage = memory?.storage || getStorageFromContext({ mastra });
        if (!storage) {
          throw new HTTPException(403, { message: 'Access denied: unable to verify message ownership' });
        }
        const memoryStore = await storage.getStore('memory');
        if (!memoryStore) {
          throw new HTTPException(400, { message: 'Memory is not initialized' });
        }

        await enforceDeleteMessagesThreadAccess({
          mastra,
          requestContext,
          memoryStore,
          messageIds: stringIds,
          effectiveResourceId,
        });
      } else if (stringIds.length > 0) {
        const storage = memory?.storage || getStorageFromContext({ mastra });
        if (!storage) {
          throw new HTTPException(400, { message: 'Memory is not initialized' });
        }
        const memoryStore = await storage.getStore('memory');
        if (!memoryStore) {
          throw new HTTPException(400, { message: 'Memory is not initialized' });
        }
        await enforceDeleteMessagesThreadAccess({
          mastra,
          requestContext,
          memoryStore,
          messageIds: stringIds,
        });
      }

      if (memory) {
        await memory.deleteMessages(normalizedIds);
      } else {
        // Fallback to storage (covers stored agents whose memory can't be resolved)
        const storage = getStorageFromContext({ mastra });
        if (storage) {
          const memoryStore = await storage.getStore('memory');
          if (memoryStore) {
            await memoryStore.deleteMessages(stringIds);
          } else {
            throw new HTTPException(400, { message: 'Memory is not initialized' });
          }
        } else {
          throw new HTTPException(400, { message: 'Memory is not initialized' });
        }
      }

      // Count messages for response
      const count = Array.isArray(messageIds) ? messageIds.length : 1;

      return { success: true, message: `${count} message${count === 1 ? '' : 's'} deleted successfully` };
    } catch (error) {
      return handleError(error, 'Error deleting messages');
    }
  },
});

export const SEARCH_MEMORY_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/search',
  responseType: 'json',
  queryParamSchema: searchMemoryQuerySchema,
  responseSchema: searchMemoryResponseSchema,
  summary: 'Search memory',
  description: 'Searches across memory using semantic or text search',
  tags: ['Memory'],
  requiresAuth: true,
  handler: async ({ mastra, agentId, searchQuery, resourceId, threadId, limit = 20, requestContext, memoryConfig }) => {
    try {
      const effectiveResourceId = getEffectiveResourceId(requestContext, resourceId);
      const effectiveThreadId = getEffectiveThreadId(requestContext, threadId);
      validateBody({ searchQuery, resourceId: effectiveResourceId });

      // Gateway agents: semantic search not supported via gateway
      const agent = await getAgentFromContext({ mastra, agentId, requestContext });
      if (agent && (await isGatewayAgentAsync(agent, requestContext)) && getGatewayClient(mastra)) {
        return {
          results: [],
          count: 0,
          query: searchQuery,
          searchScope: 'resource' as const,
          searchType: 'semantic' as const,
        };
      }

      const memory = await getMemoryFromContext({ mastra, agentId, requestContext });
      if (!memory) {
        throw new HTTPException(400, { message: 'Memory is not initialized' });
      }

      // Get memory configuration first to check scope
      const config = memory.getMergedThreadConfig(memoryConfig || {});
      const hasSemanticRecall = !!config?.semanticRecall;
      const resourceScope =
        typeof config?.semanticRecall === 'object' ? config?.semanticRecall?.scope !== 'thread' : true;

      const searchResults: SearchResult[] = [];
      let accessibleThreadsForResource: StorageThreadType[] | undefined;
      let accessibleThreadIds: Set<string> | undefined;

      if (resourceScope && effectiveResourceId && shouldFilterThreadsWithFGA(mastra, requestContext)) {
        const { threads } = await memory.listThreads({
          filter: { resourceId: effectiveResourceId },
          perPage: false,
          orderBy: { field: 'updatedAt', direction: 'DESC' },
        });
        accessibleThreadsForResource = await filterAccessibleThreads({
          mastra,
          requestContext,
          threads,
        });
        accessibleThreadIds = new Set(accessibleThreadsForResource.map(thread => thread.id));

        if (accessibleThreadsForResource.length === 0) {
          return {
            results: [],
            count: 0,
            query: searchQuery,
            searchScope: resourceScope ? 'resource' : 'thread',
            searchType: hasSemanticRecall ? 'semantic' : 'text',
          };
        }
      }

      // If threadId is provided and scope is thread-based, check if the thread exists
      if (effectiveThreadId && !resourceScope) {
        const thread = await memory.getThreadById({ threadId: effectiveThreadId });
        if (!thread) {
          // Thread doesn't exist yet (new unsaved thread) - return empty results
          return {
            results: [],
            count: 0,
            query: searchQuery,
            searchScope: resourceScope ? 'resource' : 'thread',
            searchType: hasSemanticRecall ? 'semantic' : 'text',
          };
        }
        await enforceThreadAccess({
          mastra,
          requestContext,
          threadId: effectiveThreadId,
          thread,
          effectiveResourceId,
        });
      }

      // Use effectiveThreadId or find one from the resource
      let searchThreadId = effectiveThreadId;

      // If no threadId provided, get one from the resource
      if (!searchThreadId) {
        const threads =
          accessibleThreadsForResource ??
          (
            await memory.listThreads({
              filter: { resourceId: effectiveResourceId },
              page: 0,
              perPage: 1,
              orderBy: { field: 'updatedAt', direction: 'DESC' },
            })
          ).threads;

        if (threads.length === 0) {
          return {
            results: [],
            count: 0,
            query: searchQuery,
            searchScope: resourceScope ? 'resource' : 'thread',
            searchType: hasSemanticRecall ? 'semantic' : 'text',
          };
        }

        // Use first thread - Memory class will handle scope internally
        searchThreadId = threads[0]!.id;
      }

      const beforeRange =
        typeof config.semanticRecall === `boolean`
          ? 2
          : typeof config.semanticRecall?.messageRange === `number`
            ? config.semanticRecall.messageRange
            : (config.semanticRecall?.messageRange?.before ?? 2);
      const afterRange =
        typeof config.semanticRecall === `boolean`
          ? 2
          : typeof config.semanticRecall?.messageRange === `number`
            ? config.semanticRecall.messageRange
            : (config.semanticRecall?.messageRange?.after ?? 2);

      if (resourceScope && config.semanticRecall) {
        config.semanticRecall =
          typeof config.semanticRecall === `boolean`
            ? // make message range 0 so we can highlight the matches in search, message range will include other messages, not the matching ones
              // and we add prev/next messages in a special section on each message anyway
              { messageRange: 0, topK: 2, scope: 'resource' }
            : { ...config.semanticRecall, messageRange: 0 };
      }

      // Single call to recall - just like the agent does
      // The Memory class handles scope (thread vs resource) internally
      const threadConfig = memory.getMergedThreadConfig(config || {});
      const historyEnabled =
        threadConfig.lastMessages !== false && (threadConfig.lastMessages || threadConfig.messageHistory);
      if (!historyEnabled && !threadConfig.semanticRecall) {
        return { results: [], count: 0, query: searchQuery };
      }

      const result = await memory.recall({
        threadId: searchThreadId,
        resourceId: effectiveResourceId,
        threadConfig: config,
        vectorSearchString: threadConfig.semanticRecall && searchQuery ? searchQuery : undefined,
      });
      const accessibleMessages = accessibleThreadIds
        ? result.messages.filter((message: MastraDBMessage) =>
            accessibleThreadIds!.has(message.threadId || searchThreadId!),
          )
        : result.messages;

      if (accessibleMessages.length === 0) {
        return {
          results: [],
          count: 0,
          query: searchQuery,
          searchScope: resourceScope ? 'resource' : 'thread',
          searchType: hasSemanticRecall ? 'semantic' : 'text',
        };
      }

      // Get all threads to build context and show which thread each message is from
      // Fetch threads by IDs from the actual messages to avoid truncation
      const threadIds = Array.from(
        new Set(accessibleMessages.map((m: MastraDBMessage) => m.threadId || searchThreadId!).filter(Boolean)),
      );
      const fetched = await Promise.all(threadIds.map((id: string) => memory.getThreadById({ threadId: id })));
      const threadMap = new Map(fetched.filter(Boolean).map(t => [t!.id, t!]));

      // Process each message in the results
      for (const msg of accessibleMessages) {
        const content = getTextContent(msg);

        const msgThreadId = msg.threadId || searchThreadId;
        const thread = threadMap.get(msgThreadId);

        // Get thread messages for context
        const threadMessages = (await memory.recall({ threadId: msgThreadId })).messages;
        const messageIndex = threadMessages.findIndex(m => m.id === msg.id);

        const searchResult: SearchResult = {
          id: msg.id,
          role: msg.role,
          content,
          createdAt: msg.createdAt,
          threadId: msgThreadId,
          threadTitle: thread?.title || msgThreadId,
        };

        if (messageIndex !== -1) {
          searchResult.context = {
            before: threadMessages.slice(Math.max(0, messageIndex - beforeRange), messageIndex).map(m => ({
              id: m.id,
              role: m.role,
              content: getTextContent(m),
              createdAt: m.createdAt || new Date(),
            })),
            after: threadMessages.slice(messageIndex + 1, messageIndex + afterRange + 1).map(m => ({
              id: m.id,
              role: m.role,
              content: getTextContent(m),
              createdAt: m.createdAt || new Date(),
            })),
          };
        }

        searchResults.push(searchResult);
      }

      // Sort by date (newest first) and limit
      const sortedResults = searchResults
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice(0, limit);

      return {
        results: sortedResults,
        count: sortedResults.length,
        query: searchQuery,
        searchScope: resourceScope ? 'resource' : 'thread',
        searchType: hasSemanticRecall ? 'semantic' : 'text',
      };
    } catch (error) {
      return handleError(error, 'Error searching memory');
    }
  },
});

// Network routes (same handlers with /network/ prefix)
export const GET_MEMORY_STATUS_NETWORK_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/network/status',
  responseType: 'json',
  queryParamSchema: getMemoryStatusNetworkQuerySchema,
  responseSchema: memoryStatusResponseSchema,
  summary: 'Get memory status (network)',
  description: 'Returns the current status of the memory system (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: GET_MEMORY_STATUS_ROUTE.handler,
});

export const LIST_THREADS_NETWORK_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/network/threads',
  responseType: 'json',
  queryParamSchema: listThreadsNetworkQuerySchema,
  responseSchema: listThreadsResponseSchema,
  summary: 'List memory threads (network)',
  description: 'Returns a paginated list of conversation threads (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: LIST_THREADS_ROUTE.handler,
});

export const GET_THREAD_BY_ID_NETWORK_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/network/threads/:threadId',
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: getThreadByIdNetworkQuerySchema,
  responseSchema: getThreadByIdResponseSchema,
  summary: 'Get thread by ID (network)',
  description: 'Returns details for a specific conversation thread (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: GET_THREAD_BY_ID_ROUTE.handler,
});

export const LIST_MESSAGES_NETWORK_ROUTE = createRoute({
  method: 'GET',
  path: '/memory/network/threads/:threadId/messages',
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: listMessagesNetworkQuerySchema,
  responseSchema: listMessagesResponseSchema,
  summary: 'List thread messages (network)',
  description: 'Returns a paginated list of messages in a conversation thread (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: LIST_MESSAGES_ROUTE.handler,
});

export const SAVE_MESSAGES_NETWORK_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/network/save-messages',
  responseType: 'json',
  queryParamSchema: saveMessagesNetworkQuerySchema,
  bodySchema: saveMessagesBodySchema,
  responseSchema: saveMessagesResponseSchema,
  summary: 'Save messages (network)',
  description: 'Saves new messages to memory (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: SAVE_MESSAGES_ROUTE.handler,
});

export const CREATE_THREAD_NETWORK_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/network/threads',
  responseType: 'json',
  queryParamSchema: createThreadNetworkQuerySchema,
  bodySchema: createThreadBodySchema,
  responseSchema: getThreadByIdResponseSchema,
  summary: 'Create thread (network)',
  description: 'Creates a new conversation thread (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: CREATE_THREAD_ROUTE.handler,
});

export const UPDATE_THREAD_NETWORK_ROUTE = createRoute({
  method: 'PATCH',
  path: '/memory/network/threads/:threadId',
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: updateThreadNetworkQuerySchema,
  bodySchema: updateThreadBodySchema,
  responseSchema: getThreadByIdResponseSchema,
  summary: 'Update thread (network)',
  description: 'Updates a conversation thread (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: UPDATE_THREAD_ROUTE.handler,
});

export const DELETE_THREAD_NETWORK_ROUTE = createRoute({
  method: 'DELETE',
  path: '/memory/network/threads/:threadId',
  responseType: 'json',
  pathParamSchema: threadIdPathParams,
  queryParamSchema: deleteThreadNetworkQuerySchema,
  responseSchema: deleteThreadResponseSchema,
  summary: 'Delete thread (network)',
  description: 'Deletes a conversation thread (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: DELETE_THREAD_ROUTE.handler,
});

export const DELETE_MESSAGES_NETWORK_ROUTE = createRoute({
  method: 'POST',
  path: '/memory/network/messages/delete',
  responseType: 'json',
  queryParamSchema: deleteMessagesNetworkQuerySchema,
  bodySchema: deleteMessagesBodySchema,
  responseSchema: deleteMessagesResponseSchema,
  summary: 'Delete messages (network)',
  description: 'Deletes specific messages from memory (network route)',
  tags: ['Memory - Network'],
  requiresAuth: true,
  handler: DELETE_MESSAGES_ROUTE.handler,
});
