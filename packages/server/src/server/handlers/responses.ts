import { randomUUID } from 'node:crypto';
import type { Agent, MastraDBMessage } from '@mastra/core/agent';
import type { WaitUntilFn } from '@mastra/core/channels';
import type { Mastra } from '@mastra/core/mastra';
import { stripClientAuthoredTurnMarks } from '@mastra/core/memory';
import type { MastraMemory } from '@mastra/core/memory';
import type { RequestContext } from '@mastra/core/request-context';
import type { MemoryStorage } from '@mastra/core/storage';
import { MastraFGAPermissions } from '../fga-permissions';
import { HTTPException } from '../http-exception';
import {
  createResponseBodySchema,
  deleteResponseSchema,
  responseIdPathParams,
  responseObjectSchema,
} from '../schemas/responses';
import type { CreateResponseBody, DeleteResponse, ResponseObject } from '../schemas/responses';
import { createRoute } from '../server-adapter/routes/route-builder';
import { getAgentFromSystem } from './agents';
import { handleError } from './error';
import {
  buildCompletedResponse,
  buildInProgressResponse,
  createResponseStreamEventTranslator,
  createMessageId,
  createOutputTextPart,
  formatSseEvent,
  mapMastraToolsToResponseTools,
  mapResponseInputToExecutionMessages,
  mapResponseTurnRecordToResponse,
  toResponseStatus,
  toResponseUsage,
} from './responses.adapter';
import {
  deleteResponseTurnRecord,
  findResponseTurnRecord,
  findResponseTurnRecordAcrossAgents,
  getAgentMemoryStore,
  listReachableMessageIds,
  persistResponseTurnRecord,
  resolveResponseTurnMessagesForStorage,
} from './responses.storage';
import type {
  ProviderMetadataLike,
  ResponseTurnRecord,
  ResponseTurnRecordMetadata,
  ThreadExecutionContext,
  UsageLike,
} from './responses.storage';
import {
  authorizeMemoryThreadAccess,
  authorizeThreadBranchTree,
  createMemoryThreadIfAbsent,
  inspectVisibleMemoryThread,
  throwThreadBranchNotFound,
} from './thread-branching';
import { createThreadBranchError } from './thread-branching-compat';
import { enforceThreadAccess, getEffectiveResourceId, getEffectiveThreadId, getServerlessOptions } from './utils';

type AgentExecutionInput = Parameters<Agent['generate']>[0];
type ResolvedAgentModel = Awaited<ReturnType<Agent['getModel']>>;

type ResponseExecutionResult = {
  text?: string;
  finishReason?: string;
  totalUsage?: UsageLike | Promise<UsageLike>;
  usage?: UsageLike | Promise<UsageLike>;
  providerMetadata?: ProviderMetadataLike | Promise<ProviderMetadataLike>;
  response?: {
    id?: string;
    dbMessages?: MastraDBMessage[];
  };
};

type ResponseStreamResult = {
  fullStream: ReadableStream<unknown> | Promise<ReadableStream<unknown>>;
  text: Promise<string> | string;
  finishReason: Promise<string | undefined> | string | undefined;
  totalUsage?: Promise<UsageLike> | UsageLike;
  usage?: Promise<UsageLike> | UsageLike;
  providerMetadata?: Promise<ProviderMetadataLike> | ProviderMetadataLike;
  response?:
    | Promise<{
        id?: string;
        dbMessages?: MastraDBMessage[];
      }>
    | {
        id?: string;
        dbMessages?: MastraDBMessage[];
      };
};

type CompletedResponseState = {
  completedAt: number;
  status: ResponseObject['status'];
  text: string;
  usage: UsageLike;
  usageDetails: ResponseObject['usage'];
  providerOptions: ProviderMetadataLike;
};

type FinalizedResponse = {
  completedState: CompletedResponseState;
  response: ResponseObject;
  responseMessages: MastraDBMessage[];
};

type PreparedCreateResponseRequest = {
  agent: Agent<any, any, any, any>;
  agentMemory: MastraMemory | null;
  agentMemoryStore: MemoryStorage | null;
  configuredTools: ReturnType<typeof mapMastraToolsToResponseTools>;
  createdAt: number;
  didStore: boolean;
  executionInput: AgentExecutionInput;
  previousResponseTurnRecord: ResponseTurnRecord | null;
  resolvedModel: ResolvedAgentModel;
  responseId: string;
  responseModel: string;
  responseMetadata: Omit<
    ResponseTurnRecordMetadata,
    'completedAt' | 'status' | 'usage' | 'providerOptions' | 'messageIds'
  >;
  threadContext: ThreadExecutionContext | null;
};

const JSON_OBJECT_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
} as const;

function jsonResponse(data: ResponseObject, status: number = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}

function createStructuredOutput(text: CreateResponseBody['text']) {
  if (!text) {
    return undefined;
  }

  switch (text.format.type) {
    case 'json_object':
      return {
        schema: JSON_OBJECT_RESPONSE_SCHEMA,
        jsonPromptInjection: true,
      };
    case 'json_schema':
      return {
        schema: text.format.schema,
      };
    default:
      return undefined;
  }
}

function getStreamedMessageOutputItem(response: ResponseObject, responseId: string) {
  return (
    response.output.find(
      (item): item is Extract<ResponseObject['output'][number], { type: 'message' }> =>
        item.type === 'message' && item.id === responseId,
    ) ?? null
  );
}

async function authorizeResponseTurnRecord({
  mastra,
  requestContext,
  record,
  permission,
}: {
  mastra: Mastra;
  requestContext: RequestContext;
  record: ResponseTurnRecord;
  permission: string;
}): Promise<void> {
  const authorize =
    permission === MastraFGAPermissions.MEMORY_READ ? authorizeMemoryThreadAccess : authorizeThreadBranchTree;
  await authorize({
    mastra,
    requestContext,
    memory: record.memory,
    thread: record.thread,
    effectiveResourceId: getEffectiveResourceId(requestContext, undefined),
    permission,
  });
  const reachableIds = await listReachableMessageIds({
    memory: record.memory,
    thread: record.thread,
    messages: [record.message],
  });
  if (!reachableIds.has(record.message.id)) {
    throwThreadBranchNotFound();
  }
}

/**
 * Resolves the memory thread that should back the current response request.
 *
 * If `previous_response_id` is present, the request continues on that stored thread.
 * Otherwise, the route only creates or reuses a thread when the caller asked to store
 * the response and the resolved agent actually has memory configured.
 */
async function resolveThreadExecutionContext({
  agent,
  store,
  conversationId,
  previousResponseTurnRecord,
  requestContext,
}: {
  agent: Agent<any, any, any, any>;
  store: boolean;
  conversationId?: string;
  previousResponseTurnRecord: ResponseTurnRecord | null;
  requestContext: RequestContext;
}): Promise<ThreadExecutionContext | null> {
  if (previousResponseTurnRecord && !conversationId) {
    await authorizeThreadBranchTree({
      mastra: agent.getMastraInstance(),
      requestContext,
      memory: previousResponseTurnRecord.memory,
      thread: previousResponseTurnRecord.thread,
      effectiveResourceId: getEffectiveResourceId(requestContext, undefined),
      permission: MastraFGAPermissions.MEMORY_WRITE,
    });
    return {
      threadId: previousResponseTurnRecord.thread.id,
      resourceId: previousResponseTurnRecord.thread.resourceId,
    };
  }

  const effectiveThreadId = getEffectiveThreadId(requestContext, undefined);
  const effectiveResourceId = getEffectiveResourceId(requestContext, undefined);

  if (!store && !conversationId && !effectiveThreadId) {
    return null;
  }

  const memory = await agent.getMemory({ requestContext });
  if (!memory) {
    if (conversationId) {
      throw new HTTPException(400, {
        message: 'conversation_id requires the target agent to have memory configured',
      });
    }

    return null;
  }

  if (conversationId) {
    await inspectVisibleMemoryThread(memory, conversationId);
    const existingThread = await memory.getThreadById({ threadId: conversationId });
    if (!existingThread) throwThreadBranchNotFound();

    await authorizeThreadBranchTree({
      mastra: agent.getMastraInstance(),
      requestContext,
      memory,
      thread: existingThread,
      effectiveResourceId,
      permission: MastraFGAPermissions.MEMORY_WRITE,
    });
    if (previousResponseTurnRecord) {
      const reachableIds = await listReachableMessageIds({
        memory,
        thread: existingThread,
        messages: [previousResponseTurnRecord.message],
      });
      if (!reachableIds.has(previousResponseTurnRecord.message.id)) {
        throwThreadBranchNotFound();
      }
    }
    return {
      threadId: existingThread.id,
      resourceId: effectiveResourceId ?? existingThread.resourceId,
    };
  }

  if (!effectiveThreadId) {
    if (!store) {
      return null;
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const threadId = randomUUID();
      const resourceId = effectiveResourceId ?? threadId;
      await enforceThreadAccess({
        mastra: agent.getMastraInstance(),
        requestContext,
        threadId,
        effectiveResourceId: resourceId,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });
      try {
        const createdThread = await createMemoryThreadIfAbsent(memory, {
          threadId,
          resourceId,
        });
        return {
          threadId: createdThread.id,
          resourceId: createdThread.resourceId,
        };
      } catch (error) {
        const code = error && typeof error === 'object' ? (error as { id?: unknown }).id : undefined;
        if (code !== 'BRANCH_MUTATION_CONFLICT') throw error;
      }
    }
    throw createThreadBranchError(
      'BRANCH_MUTATION_CONFLICT',
      'Unable to allocate a unique response thread ID after 5 attempts.',
    );
  }

  const threadId = effectiveThreadId;
  const threadState = await inspectVisibleMemoryThread(memory, threadId, { allowCreate: true });
  const existingThread = threadState.state === 'absent' ? null : await memory.getThreadById({ threadId });
  if (existingThread) {
    await authorizeThreadBranchTree({
      mastra: agent.getMastraInstance(),
      requestContext,
      memory,
      thread: existingThread,
      effectiveResourceId,
      permission: MastraFGAPermissions.MEMORY_WRITE,
    });
    return {
      threadId: existingThread.id,
      resourceId: effectiveResourceId ?? existingThread.resourceId,
    };
  }

  if (!store) {
    return null;
  }

  const resourceId = effectiveResourceId ?? threadId;
  await enforceThreadAccess({
    mastra: agent.getMastraInstance(),
    requestContext,
    threadId,
    effectiveResourceId: resourceId,
    permission: MastraFGAPermissions.MEMORY_WRITE,
  });
  const createdThread = await createMemoryThreadIfAbsent(memory, {
    threadId,
    resourceId,
  });

  return {
    threadId: createdThread.id,
    resourceId: createdThread.resourceId,
  };
}

function createExecutionMemory(threadContext: ThreadExecutionContext | null) {
  if (!threadContext) {
    return undefined;
  }

  return {
    memory: {
      thread: threadContext.threadId,
      resource: threadContext.resourceId,
    },
  } as const;
}

/**
 * Resolves the registered Mastra agent that owns the response request.
 */
async function resolveResponseAgent({
  mastra,
  agentId,
  requestContext,
}: {
  mastra: Mastra | undefined;
  agentId?: string;
  requestContext: RequestContext;
}): Promise<Agent<any, any, any, any>> {
  if (!agentId) {
    throw new HTTPException(400, {
      message: 'Responses requests require an agent_id',
    });
  }

  if (!mastra) {
    throw new HTTPException(500, { message: 'Mastra instance is required for agent-backed responses' });
  }

  return getAgentFromSystem({ mastra, agentId, requestContext });
}

async function resolveAgentMemoryStore({
  agent,
  requestContext,
  errorMessage,
}: {
  agent: Agent<any, any, any, any>;
  requestContext: RequestContext;
  errorMessage: string;
}): Promise<MemoryStorage> {
  const agentMemoryStore = await getAgentMemoryStore({ agent, requestContext });
  if (!agentMemoryStore) {
    throw new HTTPException(400, { message: errorMessage });
  }

  return agentMemoryStore;
}

/**
 * Executes a non-streaming Responses API request through the resolved Mastra agent.
 */
async function executeGenerate({
  agent,
  resolvedModel,
  modelOverride,
  instructions,
  text,
  providerOptions,
  input,
  requestContext,
  abortSignal,
  waitUntil,
  threadContext,
}: {
  agent: Agent;
  resolvedModel: ResolvedAgentModel;
  modelOverride?: string;
  instructions: string | undefined;
  text: CreateResponseBody['text'];
  providerOptions: CreateResponseBody['providerOptions'];
  input: AgentExecutionInput;
  requestContext: RequestContext;
  abortSignal: AbortSignal;
  waitUntil?: WaitUntilFn;
  threadContext: ThreadExecutionContext | null;
}) {
  const executionMemory = createExecutionMemory(threadContext);
  stripClientAuthoredTurnMarks(input);
  const structuredOutput = createStructuredOutput(text);
  const modelOption = modelOverride ? { model: modelOverride } : {};
  const commonOptions = {
    instructions,
    requestContext,
    abortSignal,
    ...modelOption,
    structuredOutput,
    providerOptions,
    ...(executionMemory ?? {}),
    serverless: getServerlessOptions(waitUntil),
  };

  if (resolvedModel.specificationVersion === 'v1') {
    if (threadContext) {
      return (await agent.generateLegacy(input, {
        instructions,
        requestContext,
        abortSignal,
        ...modelOption,
        output: structuredOutput?.schema,
        providerOptions,
        resourceId: threadContext.resourceId,
        threadId: threadContext.threadId,
      } as never)) as ResponseExecutionResult;
    }

    return (await agent.generateLegacy(input, {
      instructions,
      requestContext,
      abortSignal,
      ...modelOption,
      output: structuredOutput?.schema,
      providerOptions,
    } as never)) as ResponseExecutionResult;
  }

  return (await agent.generate(input, commonOptions as never)) as ResponseExecutionResult;
}

/**
 * Executes a streaming Responses API request through the resolved Mastra agent.
 */
async function executeStream({
  agent,
  resolvedModel,
  modelOverride,
  instructions,
  text,
  providerOptions,
  input,
  requestContext,
  abortSignal,
  waitUntil,
  threadContext,
}: {
  agent: Agent;
  resolvedModel: ResolvedAgentModel;
  modelOverride?: string;
  instructions: string | undefined;
  text: CreateResponseBody['text'];
  providerOptions: CreateResponseBody['providerOptions'];
  input: AgentExecutionInput;
  requestContext: RequestContext;
  abortSignal: AbortSignal;
  waitUntil?: WaitUntilFn;
  threadContext: ThreadExecutionContext | null;
}) {
  const executionMemory = createExecutionMemory(threadContext);
  stripClientAuthoredTurnMarks(input);
  const structuredOutput = createStructuredOutput(text);
  const modelOption = modelOverride ? { model: modelOverride } : {};
  const commonOptions = {
    instructions,
    requestContext,
    abortSignal,
    ...modelOption,
    structuredOutput,
    providerOptions,
    ...(executionMemory ?? {}),
    serverless: getServerlessOptions(waitUntil),
  };

  if (resolvedModel.specificationVersion === 'v1') {
    if (threadContext) {
      return (await agent.streamLegacy(input, {
        instructions,
        requestContext,
        abortSignal,
        ...modelOption,
        output: structuredOutput?.schema,
        providerOptions,
        resourceId: threadContext.resourceId,
        threadId: threadContext.threadId,
      } as never)) as ResponseStreamResult;
    }

    return (await agent.streamLegacy(input, {
      instructions,
      requestContext,
      abortSignal,
      ...modelOption,
      output: structuredOutput?.schema,
      providerOptions,
    } as never)) as ResponseStreamResult;
  }

  return (await agent.stream(input, commonOptions as never)) as ResponseStreamResult;
}

async function resolveUsage(result: ResponseExecutionResult | ResponseStreamResult): Promise<UsageLike> {
  return (await (result.totalUsage ?? result.usage ?? null)) as UsageLike;
}

async function resolveProviderMetadata(
  result: ResponseExecutionResult | ResponseStreamResult,
): Promise<ProviderMetadataLike> {
  return (await (result.providerMetadata ?? undefined)) as ProviderMetadataLike;
}

async function resolveFinishReason(
  result: ResponseExecutionResult | ResponseStreamResult,
): Promise<string | undefined> {
  return (await result.finishReason) ?? undefined;
}

async function resolveText(result: ResponseExecutionResult | ResponseStreamResult): Promise<string> {
  return (await result.text) ?? '';
}

/**
 * Resolves the final response state shared by streaming and non-streaming flows.
 */
async function resolveCompletedResponseState(
  result: ResponseExecutionResult | ResponseStreamResult,
  fallbackText: string,
): Promise<CompletedResponseState> {
  const usage = await resolveUsage(result);

  return {
    completedAt: Math.floor(Date.now() / 1000),
    status: toResponseStatus(await resolveFinishReason(result)),
    text: (await resolveText(result)) || fallbackText,
    usage,
    usageDetails: toResponseUsage(usage),
    providerOptions: await resolveProviderMetadata(result),
  };
}

/**
 * Stores the completed response when the request opted into memory-backed persistence.
 */
async function storeCompletedResponse({
  agentMemory,
  agentMemoryStore,
  didStore,
  threadContext,
  responseId,
  metadata,
  completedState,
  messages,
  outputItems,
}: {
  agentMemory: MastraMemory | null;
  agentMemoryStore: MemoryStorage | null;
  didStore: boolean;
  threadContext: ThreadExecutionContext | null;
  responseId: string;
  metadata: Omit<ResponseTurnRecordMetadata, 'completedAt' | 'status' | 'usage' | 'providerOptions' | 'messageIds'>;
  completedState: CompletedResponseState;
  messages: MastraDBMessage[];
  outputItems: ResponseObject['output'];
}): Promise<void> {
  if (!didStore || !threadContext) {
    return;
  }

  await persistResponseTurnRecord({
    memory: agentMemory,
    memoryStore: agentMemoryStore,
    responseId,
    metadata: {
      ...metadata,
      completedAt: completedState.completedAt,
      status: completedState.status,
      usage: completedState.usageDetails,
      providerOptions: completedState.providerOptions,
      messageIds: [],
      outputItems,
    },
    threadContext,
    messages,
  });
}

/**
 * Resolves the final response object and persists the stored response turn when needed.
 */
async function finalizeResponse({
  agentMemory,
  agentMemoryStore,
  didStore,
  threadContext,
  result,
  responseId,
  createdAt,
  model,
  instructions,
  previousResponseId,
  conversationId,
  configuredTools,
  responseMetadata,
  fallbackText,
  fallbackOutputItems,
}: {
  agentMemory: MastraMemory | null;
  agentMemoryStore: MemoryStorage | null;
  didStore: boolean;
  threadContext: ThreadExecutionContext | null;
  result: ResponseExecutionResult | ResponseStreamResult;
  responseId: string;
  createdAt: number;
  model: string;
  instructions: string | undefined;
  previousResponseId?: string;
  conversationId?: string;
  configuredTools: ReturnType<typeof mapMastraToolsToResponseTools>;
  responseMetadata: Omit<
    ResponseTurnRecordMetadata,
    'completedAt' | 'status' | 'usage' | 'providerOptions' | 'messageIds'
  >;
  fallbackText: string;
  fallbackOutputItems?: (completedState: CompletedResponseState) => ResponseObject['output'];
}): Promise<FinalizedResponse> {
  const completedState = await resolveCompletedResponseState(result, fallbackText);
  const fallbackItems = fallbackOutputItems?.(completedState);
  const responseMessages = await resolveResponseTurnMessagesForStorage({
    result,
    responseId,
    text: completedState.text,
    threadContext,
    fallbackOutputItems: threadContext ? fallbackItems : undefined,
  });
  const response = buildCompletedResponse({
    responseId,
    outputMessageId: responseId,
    model,
    createdAt,
    completedAt: completedState.completedAt,
    status: completedState.status,
    text: completedState.text,
    usage: completedState.usage,
    instructions,
    textConfig: responseMetadata.text,
    previousResponseId,
    conversationId,
    providerOptions: completedState.providerOptions,
    tools: configuredTools,
    messages: responseMessages,
    fallbackOutputItems: fallbackItems,
    store: didStore,
  });

  await storeCompletedResponse({
    agentMemory,
    agentMemoryStore,
    didStore,
    threadContext,
    responseId,
    metadata: responseMetadata,
    completedState,
    messages: responseMessages,
    outputItems: response.output,
  });

  return { completedState, response, responseMessages };
}

/**
 * Resolves all request-scoped Mastra primitives needed to execute a Responses create
 * call: the owning agent, the memory thread context, the normalized execution input,
 * and the response-turn metadata that may be persisted later.
 */
async function prepareCreateResponseRequest({
  body,
  mastra,
  requestContext,
}: {
  body: CreateResponseBody;
  mastra: Mastra | undefined;
  requestContext: RequestContext;
}): Promise<PreparedCreateResponseRequest> {
  const executionInput = mapResponseInputToExecutionMessages(body.input) as AgentExecutionInput;
  let previousResponseTurnRecord: ResponseTurnRecord | null = null;
  let resolvedAgent: Agent<any, any, any, any> | null = null;

  if (body.previous_response_id) {
    if (body.agent_id) {
      resolvedAgent = await resolveResponseAgent({ mastra, agentId: body.agent_id, requestContext });
      previousResponseTurnRecord = await findResponseTurnRecord({
        agent: resolvedAgent,
        responseId: body.previous_response_id,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });

      if (!previousResponseTurnRecord) {
        const owningResponseTurnRecord = await findResponseTurnRecordAcrossAgents({
          mastra,
          responseId: body.previous_response_id,
          requestContext,
          permission: MastraFGAPermissions.MEMORY_WRITE,
        });

        if (owningResponseTurnRecord) {
          if (owningResponseTurnRecord.metadata.agentId === body.agent_id) {
            previousResponseTurnRecord = owningResponseTurnRecord;
          } else {
            throwThreadBranchNotFound();
          }
        }

        if (!previousResponseTurnRecord) {
          throwThreadBranchNotFound();
        }
      }
    } else {
      if (!mastra) {
        throw new HTTPException(500, { message: 'Mastra instance is required for agent-backed responses' });
      }

      previousResponseTurnRecord = await findResponseTurnRecordAcrossAgents({
        mastra,
        responseId: body.previous_response_id,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_WRITE,
      });

      if (!previousResponseTurnRecord) {
        throwThreadBranchNotFound();
      }
    }
  }

  if (previousResponseTurnRecord) {
    const authorizationMastra = resolvedAgent?.getMastraInstance() ?? mastra;
    if (!authorizationMastra) {
      throwThreadBranchNotFound();
    }
    await authorizeResponseTurnRecord({
      mastra: authorizationMastra,
      requestContext,
      record: previousResponseTurnRecord,
      permission: MastraFGAPermissions.MEMORY_WRITE,
    });
  }

  const agent =
    resolvedAgent ??
    (await resolveResponseAgent({
      mastra,
      agentId: body.agent_id ?? previousResponseTurnRecord?.metadata.agentId,
      requestContext,
    }));
  const resolvedModel = await agent.getModel({
    requestContext,
    modelConfig: body.model,
  });
  const responseModel =
    body.model ??
    (() => {
      if (resolvedModel.provider && resolvedModel.modelId) {
        const publicProviderId = resolvedModel.provider.includes('.')
          ? resolvedModel.provider.split('.')[0]!
          : resolvedModel.provider;
        return `${publicProviderId}/${resolvedModel.modelId}`;
      }

      if (resolvedModel.modelId) {
        return resolvedModel.modelId;
      }

      throw new HTTPException(500, {
        message: 'Responses route could not determine the effective model for this request',
      });
    })();
  const shouldStore = body.store ?? false;
  const needsMemoryStore = shouldStore || Boolean(body.conversation_id) || Boolean(body.previous_response_id);
  const agentMemory = needsMemoryStore ? ((await agent.getMemory({ requestContext })) ?? null) : null;
  const agentMemoryStore = needsMemoryStore
    ? await resolveAgentMemoryStore({
        agent,
        requestContext,
        errorMessage: body.previous_response_id
          ? 'previous_response_id requires the target agent to have memory storage configured'
          : shouldStore
            ? 'Stored responses require the target agent to have memory storage configured'
            : 'conversation_id requires the target agent to have memory storage configured',
      })
    : null;
  const configuredTools = mapMastraToolsToResponseTools(
    (await Promise.resolve(agent.listTools({ requestContext }))) as Record<string, unknown>,
  );

  const responseId = createMessageId();
  const createdAt = Math.floor(Date.now() / 1000);
  const threadContext = await resolveThreadExecutionContext({
    agent,
    store: shouldStore,
    conversationId: body.conversation_id,
    previousResponseTurnRecord,
    requestContext,
  });

  if (shouldStore && !threadContext) {
    throw new HTTPException(400, {
      message: 'Stored responses require the target agent to have memory configured',
    });
  }

  const didStore = shouldStore && Boolean(threadContext);

  return {
    agent,
    agentMemory,
    agentMemoryStore,
    configuredTools,
    createdAt,
    didStore,
    executionInput,
    previousResponseTurnRecord,
    resolvedModel,
    responseId,
    responseModel,
    responseMetadata: {
      agentId: agent.id,
      model: responseModel,
      createdAt,
      instructions: body.instructions,
      text: body.text,
      previousResponseId: previousResponseTurnRecord?.message.id ?? body.previous_response_id,
      tools: configuredTools,
      store: didStore,
    },
    threadContext,
  };
}

/**
 * Bridges a Mastra agent stream into OpenAI-style Responses SSE events and completes
 * the stored response-turn record when the stream finishes.
 */
function createResponseEventStream({
  agentMemory,
  agentMemoryStore,
  body,
  configuredTools,
  createdAt,
  didStore,
  previousResponseTurnRecord,
  responseId,
  responseModel,
  responseMetadata,
  streamResult,
  threadContext,
}: {
  agentMemory: MastraMemory | null;
  agentMemoryStore: MemoryStorage | null;
  body: CreateResponseBody;
  configuredTools: ReturnType<typeof mapMastraToolsToResponseTools>;
  createdAt: number;
  didStore: boolean;
  previousResponseTurnRecord: ResponseTurnRecord | null;
  responseId: string;
  responseModel: string;
  responseMetadata: Omit<
    ResponseTurnRecordMetadata,
    'completedAt' | 'status' | 'usage' | 'providerOptions' | 'messageIds'
  >;
  streamResult: ResponseStreamResult;
  threadContext: ThreadExecutionContext | null;
}) {
  const createdResponse = buildInProgressResponse({
    responseId,
    model: responseModel,
    createdAt,
    instructions: body.instructions,
    textConfig: body.text,
    previousResponseId: body.previous_response_id,
    conversationId: threadContext?.threadId ?? body.conversation_id,
    tools: configuredTools,
    store: didStore,
  });

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let sequenceNumber = 1;
      const enqueueEvent = (eventName: string, payload: Record<string, unknown>) => {
        controller.enqueue(
          formatSseEvent(eventName, {
            ...payload,
            sequence_number: sequenceNumber++,
          }),
        );
      };

      enqueueEvent('response.created', {
        type: 'response.created',
        response: createdResponse,
      });
      enqueueEvent('response.in_progress', {
        type: 'response.in_progress',
        response: createdResponse,
      });

      const streamEvents = createResponseStreamEventTranslator(responseId);
      const fullStream = await streamResult.fullStream;
      const reader = fullStream.getReader();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          for (const event of streamEvents.consume(value)) {
            enqueueEvent(event.event, event.payload);
          }
        }

        for (const event of streamEvents.flushPendingToolResults()) {
          enqueueEvent(event.event, event.payload);
        }

        const { completedState, response } = await finalizeResponse({
          agentMemory,
          agentMemoryStore,
          didStore,
          threadContext,
          result: streamResult,
          responseId,
          createdAt,
          model: responseModel,
          instructions: body.instructions,
          previousResponseId: previousResponseTurnRecord?.message.id ?? body.previous_response_id,
          conversationId: threadContext?.threadId ?? body.conversation_id,
          configuredTools,
          responseMetadata,
          fallbackText: streamEvents.text,
          fallbackOutputItems: completedState =>
            streamEvents.getOutputItems({
              text: completedState.text,
              status: completedState.status,
            }),
        });

        const completedItem = getStreamedMessageOutputItem(response, responseId);
        if (completedItem || completedState.text) {
          for (const event of streamEvents.completeText(
            completedState.text,
            completedItem ?? {
              id: responseId,
              type: 'message' as const,
              role: 'assistant' as const,
              status: 'completed' as const,
              content: [createOutputTextPart(completedState.text)],
            },
          )) {
            enqueueEvent(event.event, event.payload);
          }
        }
        enqueueEvent('response.completed', {
          type: 'response.completed',
          response,
        });
        controller.close();
      } catch (error) {
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
  });
}

export const CREATE_RESPONSE_ROUTE = createRoute({
  method: 'POST',
  path: '/v1/responses',
  responseType: 'datastream-response',
  bodySchema: createResponseBodySchema,
  responseSchema: responseObjectSchema,
  summary: 'Create a response',
  description: 'Creates a response through a Mastra-hosted Responses API-compatible route',
  tags: ['Responses'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_EXECUTE,
  handler: async ({ mastra, requestContext, abortSignal, waitUntil, ...body }) => {
    try {
      const {
        agent,
        agentMemory,
        agentMemoryStore,
        configuredTools,
        createdAt,
        didStore,
        executionInput,
        previousResponseTurnRecord,
        resolvedModel,
        responseId,
        responseModel,
        responseMetadata,
        threadContext,
      } = await prepareCreateResponseRequest({ body, mastra, requestContext });

      if (!body.stream) {
        const result = await executeGenerate({
          agent,
          resolvedModel,
          modelOverride: body.model,
          instructions: body.instructions,
          text: body.text,
          providerOptions: body.providerOptions,
          input: executionInput,
          requestContext,
          abortSignal,
          waitUntil,
          threadContext,
        });

        const { response } = await finalizeResponse({
          agentMemory,
          agentMemoryStore,
          didStore,
          threadContext,
          result,
          responseId,
          createdAt,
          model: responseModel,
          instructions: body.instructions,
          previousResponseId: previousResponseTurnRecord?.message.id ?? body.previous_response_id,
          conversationId: threadContext?.threadId ?? body.conversation_id,
          configuredTools,
          responseMetadata,
          fallbackText: '',
        });

        return jsonResponse(response);
      }

      const streamResult = await executeStream({
        agent,
        resolvedModel,
        modelOverride: body.model,
        instructions: body.instructions,
        text: body.text,
        providerOptions: body.providerOptions,
        input: executionInput,
        requestContext,
        abortSignal,
        waitUntil,
        threadContext,
      });

      const stream = createResponseEventStream({
        agentMemory,
        agentMemoryStore,
        body,
        configuredTools,
        createdAt,
        didStore,
        previousResponseTurnRecord,
        responseId,
        responseModel,
        responseMetadata,
        streamResult,
        threadContext,
      });

      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    } catch (error) {
      return handleError(error, 'Error creating response');
    }
  },
});

export const GET_RESPONSE_ROUTE = createRoute({
  method: 'GET',
  path: '/v1/responses/:responseId',
  responseType: 'json',
  pathParamSchema: responseIdPathParams,
  responseSchema: responseObjectSchema,
  summary: 'Retrieve a stored response',
  description: 'Returns a previously stored response object',
  tags: ['Responses'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_READ,
  handler: async ({ mastra, requestContext, responseId }) => {
    try {
      const responseTurnRecord = await findResponseTurnRecordAcrossAgents({ mastra, responseId, requestContext });
      if (!responseTurnRecord) {
        throwThreadBranchNotFound();
      }

      await authorizeResponseTurnRecord({
        mastra,
        requestContext,
        record: responseTurnRecord,
        permission: MastraFGAPermissions.MEMORY_READ,
      });
      return mapResponseTurnRecordToResponse(responseTurnRecord);
    } catch (error) {
      return handleError(error, 'Error retrieving response');
    }
  },
});

export const DELETE_RESPONSE_ROUTE = createRoute({
  method: 'DELETE',
  path: '/v1/responses/:responseId',
  responseType: 'json',
  pathParamSchema: responseIdPathParams,
  responseSchema: deleteResponseSchema,
  summary: 'Delete a stored response',
  description: 'Deletes a stored response so it can no longer be retrieved or chained',
  tags: ['Responses'],
  requiresAuth: true,
  requiresPermission: MastraFGAPermissions.AGENTS_DELETE,
  handler: async ({ mastra, requestContext, responseId }) => {
    try {
      const responseTurnRecord = await findResponseTurnRecordAcrossAgents({
        mastra,
        responseId,
        requestContext,
        permission: MastraFGAPermissions.MEMORY_DELETE,
      });
      if (!responseTurnRecord) {
        throwThreadBranchNotFound();
      }

      await authorizeResponseTurnRecord({
        mastra,
        requestContext,
        record: responseTurnRecord,
        permission: MastraFGAPermissions.MEMORY_DELETE,
      });
      await authorizeThreadBranchTree({
        mastra,
        requestContext,
        memory: responseTurnRecord.memory,
        thread: responseTurnRecord.thread,
        effectiveResourceId: getEffectiveResourceId(requestContext, undefined),
        permission: MastraFGAPermissions.MEMORY_DELETE,
      });
      await deleteResponseTurnRecord({ responseTurnRecord });

      const response: DeleteResponse = {
        id: responseId,
        object: 'response',
        deleted: true,
      };

      return response;
    } catch (error) {
      return handleError(error, 'Error deleting response');
    }
  },
});
