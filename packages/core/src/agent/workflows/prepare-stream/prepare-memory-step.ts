import { z } from 'zod/v4';
import type { MastraFGAPermissionInput } from '../../../auth/ee';
import type { SystemMessage } from '../../../llm';
import type { MastraMemory } from '../../../memory/memory';
import { MemoryRunState } from '../../../memory/run-state';
import type { MemoryConfigInternal, StorageThreadType } from '../../../memory/types';
import { resolveObservabilityContext, SpanType } from '../../../observability';
import { executeWithContext } from '../../../observability/utils';
import type { ProcessorState } from '../../../processors/runner';
import type { RequestContext } from '../../../request-context';
import { createStep } from '../../../workflows/workflow';
import type { InnerAgentExecutionOptions } from '../../agent.types';
import { addSystemMessage, getInitialSignalEchoes } from '../../helpers';
import { MessageList } from '../../message-list';
import { saveRunThread, throwMissingMemoryIds } from '../../run-preparation';
import type { AgentMethodType } from '../../types';
import type { PrepareStreamRunScope } from './run-scope';
import {
  INITIAL_SIGNAL_ECHOES_KEY,
  MEMORY_RUN_STATE_KEY,
  MESSAGE_LIST_KEY,
  PROCESSOR_STATES_KEY,
} from './run-scope-keys';
import type { AgentCapabilities } from './schema';
import { prepareMemoryStepOutputSchema } from './schema';

interface PrepareMemoryStepOptions<OUTPUT = undefined> {
  capabilities: AgentCapabilities;
  options: InnerAgentExecutionOptions<OUTPUT>;
  threadFromArgs?: (Partial<StorageThreadType> & { id: string }) | undefined;
  resourceId?: string;
  runId: string;
  requestContext: RequestContext;
  methodType: AgentMethodType;
  instructions: SystemMessage;
  /** MCP server guidance to include as a separate system message. */
  mcpServerGuidance?: string;
  memoryConfig?: MemoryConfigInternal;
  memory?: MastraMemory;
  isResume?: boolean;
  authorizeMemory: (permission: MastraFGAPermissionInput, threadId: string) => Promise<void>;
  runScope: PrepareStreamRunScope<OUTPUT>;
}

export function createPrepareMemoryStep<OUTPUT = undefined>({
  capabilities,
  options,
  threadFromArgs,
  resourceId,
  runId: _runId,
  requestContext,
  instructions,
  mcpServerGuidance,
  memoryConfig,
  memory,
  isResume,
  authorizeMemory,
  runScope,
}: PrepareMemoryStepOptions<OUTPUT>) {
  return createStep({
    id: 'prepare-memory-step',
    inputSchema: z.object({}),
    outputSchema: prepareMemoryStepOutputSchema,
    execute: async ({ tracing, tracingContext, loggerVNext, metrics }) => {
      const observabilityContext = resolveObservabilityContext({ tracing, tracingContext, loggerVNext, metrics });
      const thread = threadFromArgs;
      const messageList = new MessageList({
        threadId: thread?.id,
        resourceId,
        generateMessageId: capabilities.generateMessageId,
        logger: capabilities.logger,
        filterIncompleteToolCalls: memoryConfig?.filterIncompleteToolCalls,
        // @ts-expect-error Flag for agent network messages
        _agentNetworkAppend: capabilities._agentNetworkAppend,
      });

      // Create processorStates map - persists across loop iterations within this agent turn
      // Shared by all processor methods (input and output) for state sharing
      const processorStates = new Map<string, ProcessorState>();

      // Add instructions as system message(s)
      addSystemMessage(messageList, instructions);

      // Add MCP server guidance as a separate system message so the base
      // instructions remain a stable prefix for prompt caching.
      addSystemMessage(messageList, mcpServerGuidance, 'mcp-guidance');

      messageList.add(options.context || [], 'context');

      // Add user-provided system message if present
      addSystemMessage(messageList, options.system, 'user-provided');

      if (!memory || (!thread?.id && !resourceId)) {
        messageList.add(options.messages, 'input');
        const initialSignalEchoes = getInitialSignalEchoes(messageList);

        // Skip input processors during resume — the messageList has no user messages
        // (resumeStream passes messages: []) and the real conversation state lives in the
        // workflow snapshot. Running processors on an empty messageList would cause
        // processors like TokenLimiterProcessor to throw a TripWire.
        let tripwire;
        if (!isResume) {
          ({ tripwire } = await capabilities.runInputProcessors({
            requestContext,
            ...observabilityContext,
            messageList,
            inputProcessorOverrides: options.inputProcessors,
            processorStates,
          }));
        }

        // Class instances (MessageList) and Maps (processorStates) live on the
        // factory closure's runScope instead of step outputs, because the evented
        // engine serializes step outputs via JSON and would strip them. CreatedAgentSignal
        // carries `toDataPart`/`toLLMMessage`/`toDBMessage` methods that would not survive.
        runScope.set(MESSAGE_LIST_KEY, messageList);
        runScope.set(PROCESSOR_STATES_KEY, processorStates);
        runScope.set(INITIAL_SIGNAL_ECHOES_KEY, initialSignalEchoes);
        return {
          threadExists: false,
          thread: thread as StorageThreadType | undefined,
          tripwire,
        };
      }

      if (!thread?.id || !resourceId) {
        throwMissingMemoryIds({
          agentName: capabilities.agentName,
          threadId: thread?.id,
          resourceId,
          logger: capabilities.logger,
        });
      }

      let threadObject: StorageThreadType | undefined = undefined;
      let createdThread = false;
      // Thread lookup and creation run before the input processors, so give them their own span.
      const threadSpan = observabilityContext.tracingContext?.currentSpan?.createChildSpan({
        type: SpanType.GENERIC,
        name: 'agent:load-thread',
      });
      try {
        // Run inside the span so storage and authorization spans nest under it.
        const saved = await executeWithContext({
          span: threadSpan,
          fn: () =>
            saveRunThread({
              memory,
              thread,
              resourceId,
              memoryConfig,
              agentName: capabilities.agentName,
              authorizeMemory: permission => authorizeMemory(permission, thread.id),
            }),
        });
        threadObject = saved.thread;
        createdThread = saved.created;
        threadSpan?.end({ output: { created: saved.created } });
      } catch (error) {
        threadSpan?.error({ error: error instanceof Error ? error : new Error(String(error)), endSpan: true });
        throw error;
      }

      const memoryRunState = new MemoryRunState({
        memory,
        threadId: thread.id,
        resourceId,
        thread: threadObject ?? null,
        ownershipValidated: true,
      });
      runScope.set(MEMORY_RUN_STATE_KEY, memoryRunState);

      // Set memory context in RequestContext for processors to access
      requestContext.set('MastraMemory', {
        thread: threadObject,
        resourceId,
        memoryConfig,
        runState: () => runScope.get(MEMORY_RUN_STATE_KEY),
      });

      // Add user messages - memory processors will handle history/semantic recall/working memory
      messageList.add(options.messages, 'input');
      const initialSignalEchoes = getInitialSignalEchoes(messageList);

      // Skip input processors during resume — the messageList has no user messages
      // (resumeStream passes messages: []) and the real conversation state lives in the
      // workflow snapshot. Running processors on an empty messageList would cause
      // processors like TokenLimiterProcessor to throw a TripWire.
      let tripwire;
      if (!isResume) {
        ({ tripwire } = await capabilities.runInputProcessors({
          requestContext,
          ...observabilityContext,
          messageList,
          inputProcessorOverrides: options.inputProcessors,
          processorStates,
        }));
      }

      runScope.set(MESSAGE_LIST_KEY, messageList);
      runScope.set(PROCESSOR_STATES_KEY, processorStates);
      runScope.set(INITIAL_SIGNAL_ECHOES_KEY, initialSignalEchoes);
      return {
        thread: threadObject,
        tripwire,
        threadExists: !createdThread,
      };
    },
  });
}
