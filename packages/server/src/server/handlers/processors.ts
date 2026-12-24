import type { Mastra } from '@mastra/core';
import { MessageList } from '@mastra/core/agent';
import type { MessageInput } from '@mastra/core/agent/message-list';
import { isProcessorWorkflow } from '@mastra/core/processors';
import type { Processor, ProcessorWorkflow } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';

import { HTTPException } from '../http-exception';
import {
  listProcessorsResponseSchema,
  serializedProcessorDetailSchema,
  processorIdPathParams,
  executeProcessorBodySchema,
  executeProcessorResponseSchema,
} from '../schemas/processors';
import { createRoute } from '../server-adapter/routes/route-builder';
import { assertStoredAgentAccess } from './agent-access';
import { assertReadAccess } from './authorship';
import type { OwnedRecord } from './authorship';
import { handleError } from './error';

// ============================================================================
// Route Definitions
// ============================================================================

type ProcessorPhase =
  | 'input'
  | 'inputStep'
  | 'outputStream'
  | 'outputResult'
  | 'outputStep'
  | 'toolResult'
  | 'llmRequest';

/**
 * Helper to extract text from messages for outputStep testing.
 * In real usage, the `text` field contains the assistant's response text.
 */
function extractTextFromMessages(messages: unknown[]): string {
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return '';
  }
  const firstMessage = messages[0] as any;
  if (firstMessage?.content?.parts) {
    const textParts = firstMessage.content.parts
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => part?.text || '');
    return textParts.join('');
  }
  return '';
}

/**
 * Helper to detect phases for a processor.
 * For individual processors, checks which methods are implemented.
 * For workflow processors, returns all phases since createStep handles each phase
 * and it's a no-op if the underlying processor doesn't implement it.
 */
function detectProcessorPhases(processor: any): ProcessorPhase[] {
  // Check if it's a workflow processor
  if (isProcessorWorkflow(processor)) {
    // Workflow processors can potentially handle all phases
    // The createStep in workflows handles each phase and it's a no-op if not implemented
    return ['input', 'inputStep', 'outputStream', 'outputResult', 'outputStep', 'toolResult'];
  }

  // For individual processors, detect by checking which methods exist
  const phases: ProcessorPhase[] = [];
  if (typeof processor.processInput === 'function') {
    phases.push('input');
  }
  if (typeof processor.processInputStep === 'function') {
    phases.push('inputStep');
  }
  if (typeof processor.processOutputStream === 'function') {
    phases.push('outputStream');
  }
  if (typeof processor.processOutputResult === 'function') {
    phases.push('outputResult');
  }
  if (typeof processor.processOutputStep === 'function') {
    phases.push('outputStep');
  }
  if (typeof processor.processToolResult === 'function') {
    phases.push('toolResult');
  }
  if (typeof processor.processLLMRequest === 'function') {
    phases.push('llmRequest');
  }
  return phases;
}

/**
 * Returns a filter that drops processor configurations of stored agents the caller can't read. An agent adds its
 * configurations when it is attached to Mastra, which also happens to sub-agents that aren't in the registry, so an
 * agent that isn't registered is decided from its stored record. With no record, a configuration a stored agent added
 * is hidden (the agent was deleted while an instance of it was still in use, e.g. as a sub-agent), and any other is a
 * code sub-agent or another agent built in code, visible to everyone like registered code agents.
 * `Mastra.removeAgent` drops the configurations of the agents it removes, registered or not.
 */
function createProcessorConfigurationFilter(mastra: Mastra, requestContext: RequestContext) {
  const agents = mastra.listAgents() || {};
  const decided = new Map<string, Promise<boolean>>();

  const isVisible = async (agentId: string, fromStoredAgent: boolean): Promise<boolean> => {
    try {
      const agent = agents[agentId];
      if (agent) {
        assertStoredAgentAccess({ agent, agentId, requestContext, access: 'read' });
        return true;
      }
      const agentsStore = await mastra.getStorage()?.getStore('agents');
      const record = await agentsStore?.getById(agentId);
      if (record) {
        assertReadAccess({
          requestContext,
          resource: 'stored-agents',
          resourceId: agentId,
          record: record as OwnedRecord,
        });
        return true;
      }
      // No record: a code agent, or a stored agent that was deleted while an instance of it was still in use.
      return !fromStoredAgent;
    } catch (error) {
      if (error instanceof HTTPException) return false;
      throw error;
    }
  };

  return async <TConfig extends { agentId: string; source?: string }>(configs: TConfig[]): Promise<TConfig[]> => {
    const visible = await Promise.all(
      configs.map(c => {
        const fromStoredAgent = c.source === 'stored';
        const key = `${fromStoredAgent}:${c.agentId}`;
        if (!decided.has(key)) decided.set(key, isVisible(c.agentId, fromStoredAgent));
        return decided.get(key)!;
      }),
    );
    return configs.filter((_, i) => visible[i]);
  };
}

export const LIST_PROCESSORS_ROUTE = createRoute({
  method: 'GET',
  path: '/processors',
  responseType: 'json',
  responseSchema: listProcessorsResponseSchema,
  summary: 'List all processors',
  description: 'Returns a list of all available individual processors',
  tags: ['Processors'],
  requiresAuth: true,
  handler: async ({ mastra, requestContext }) => {
    try {
      const processors = mastra.listProcessors() || {};
      const processorConfigurations = mastra.listProcessorConfigurations();
      const visibleConfigurations = createProcessorConfigurationFilter(mastra, requestContext);
      // No prototype, so a processor registered as `__proto__` stays in the list.
      const result: Record<
        string,
        {
          id: string;
          name?: string;
          description?: string;
          phases: ProcessorPhase[];
          agentIds: string[];
          configurations: Array<{ agentId: string; type: 'input' | 'output' }>;
          isWorkflow: boolean;
        }
      > = Object.create(null);

      // Iterate through all individual processors registered with Mastra
      for (const [processorKey, processorEntry] of Object.entries(processors)) {
        const processor = processorEntry as Processor | ProcessorWorkflow;
        const processorId = processor.id || processorKey;

        // Check if it's a workflow processor
        const isWorkflow = isProcessorWorkflow(processor);

        // Detect phases (handles both individual processors and workflow processors)
        const phases = detectProcessorPhases(processor);

        // Get agent configurations for this processor
        const configs = await visibleConfigurations(processorConfigurations.get(processorId) || []);
        const agentIds = [...new Set(configs.map(c => c.agentId))];
        const configurations = configs.map(c => ({ agentId: c.agentId, type: c.type }));

        result[processorId] = {
          id: processorId,
          name: processor.name || processorId,
          description: processor.description,
          phases,
          agentIds,
          configurations,
          isWorkflow,
        };
      }

      return result;
    } catch (error) {
      return handleError(error, 'Error getting processors');
    }
  },
});

export const GET_PROCESSOR_BY_ID_ROUTE = createRoute({
  method: 'GET',
  path: '/processors/:processorId',
  responseType: 'json',
  pathParamSchema: processorIdPathParams,
  responseSchema: serializedProcessorDetailSchema,
  summary: 'Get processor by ID',
  description: 'Returns details for a specific processor including its phases and configurations',
  tags: ['Processors'],
  requiresAuth: true,
  handler: async ({ mastra, requestContext, processorId }) => {
    try {
      // Get the processor from Mastra's registered processors
      let processorEntry: Processor | ProcessorWorkflow | undefined;
      try {
        processorEntry = mastra.getProcessorById(processorId) as Processor | ProcessorWorkflow;
      } catch {
        // getProcessorById throws if not found, try by key
        const processors = mastra.listProcessors() || {};
        processorEntry = processors[processorId as keyof typeof processors] as Processor | ProcessorWorkflow;
      }

      if (!processorEntry) {
        throw new HTTPException(404, { message: 'Processor not found' });
      }

      // Check if it's a workflow processor
      const isWorkflow = isProcessorWorkflow(processorEntry);

      // Detect phases (handles both individual processors and workflow processors)
      const phases = detectProcessorPhases(processorEntry);

      // Get agent configurations for this processor
      const agents = mastra.listAgents() || {};
      const configs = await createProcessorConfigurationFilter(
        mastra,
        requestContext,
      )(mastra.getProcessorConfigurations(processorId));
      const configurations = configs.map(c => ({
        agentId: c.agentId,
        agentName: agents[c.agentId]?.name || c.agentId,
        type: c.type,
      }));

      return {
        id: processorEntry.id,
        name: processorEntry.name || processorEntry.id,
        description: processorEntry.description,
        phases,
        configurations,
        isWorkflow,
      };
    } catch (error) {
      return handleError(error, 'Error getting processor');
    }
  },
});

export const EXECUTE_PROCESSOR_ROUTE = createRoute({
  method: 'POST',
  path: '/processors/:processorId/execute',
  responseType: 'json',
  pathParamSchema: processorIdPathParams,
  bodySchema: executeProcessorBodySchema,
  responseSchema: executeProcessorResponseSchema,
  summary: 'Execute processor',
  description: 'Executes a specific processor with the provided input data',
  tags: ['Processors'],
  requiresAuth: true,
  handler: async ({ mastra, processorId, ...bodyParams }) => {
    try {
      const { phase, messages } = bodyParams;

      if (!processorId) {
        throw new HTTPException(400, { message: 'Processor ID is required' });
      }

      if (!phase) {
        throw new HTTPException(400, { message: 'Phase is required' });
      }

      if (phase === 'llmRequest') {
        // processLLMRequest operates on the provider prompt, not on messages
        throw new HTTPException(400, {
          message: 'llmRequest phase cannot be executed directly. It runs on the provider prompt during an agent call.',
        });
      }

      if (!messages || !Array.isArray(messages)) {
        throw new HTTPException(400, { message: 'Messages array is required' });
      }

      // Get the processor from Mastra's registered processors
      let processor;
      try {
        processor = mastra.getProcessorById(processorId);
      } catch {
        // getProcessorById throws if not found, try by key
        const processors = mastra.listProcessors() || {};
        processor = processors[processorId as keyof typeof processors];
      }

      if (!processor) {
        throw new HTTPException(404, { message: 'Processor not found' });
      }

      const messageList = new MessageList();
      messageList.add(messages as unknown as MessageInput[], 'input');

      // Check if this is a workflow processor
      if (isProcessorWorkflow(processor)) {
        // Execute workflow processor
        try {
          // Build inputData based on phase - each phase has different required fields
          const baseInputData = {
            phase: phase as 'input' | 'inputStep' | 'outputStream' | 'outputResult' | 'outputStep' | 'toolResult',
            messages: messageList.get.all.db(),
            messageList,
            retryCount: 0,
          };
          let inputData: typeof baseInputData & Record<string, unknown> = baseInputData;

          // Add phase-specific fields
          switch (phase) {
            case 'input':
              inputData = {
                ...inputData,
                systemMessages: [],
              };
              break;
            case 'inputStep':
              inputData = {
                ...inputData,
                stepNumber: 0,
                systemMessages: [],
                steps: [],
                model: '',
                tools: {},
                toolChoice: undefined,
                activeTools: [],
                providerOptions: undefined,
                modelSettings: undefined,
                structuredOutput: undefined,
              };
              break;
            case 'outputResult':
              inputData = {
                ...inputData,
                state: {},
                result: {
                  text: extractTextFromMessages(messages),
                  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                  finishReason: 'unknown',
                  steps: [],
                },
              };
              break;
            case 'outputStep':
              inputData = {
                ...inputData,
                stepNumber: 0,
                systemMessages: [],
                steps: [],
                finishReason: 'stop',
                toolCalls: [],
                text: extractTextFromMessages(messages),
              };
              break;
            case 'outputStream':
              inputData = {
                ...inputData,
                part: null,
                streamParts: [],
                state: {},
              };
              break;
            case 'toolResult':
              inputData = {
                ...inputData,
                stepNumber: 0,
                toolName: '',
                toolCallId: '',
                args: undefined,
                toolResultValue: undefined,
                providerExecuted: false,
                systemMessages: [],
                steps: [],
              };
              break;
          }

          const run = await processor.createRun();
          const result = await run.start({
            inputData,
          });

          // Check for tripwire status
          if (result.status === 'tripwire') {
            return {
              success: false,
              phase,
              tripwire: {
                triggered: true,
                reason: result.tripwire.reason || `Tripwire triggered in workflow ${processor.id}`,
                metadata: result.tripwire.metadata,
              },
              messages,
              messageList: {
                messages,
              },
            };
          }

          // Check for execution failure
          if (result.status !== 'success') {
            throw new HTTPException(500, {
              message: `Processor workflow ${processor.id} failed with status: ${result.status}`,
            });
          }

          // Extract output from workflow result
          const output = result.result;
          let outputMessages = messages;

          if (output && typeof output === 'object') {
            if ('messages' in output && Array.isArray(output.messages)) {
              outputMessages = output.messages;
            } else if ('messageList' in output && output.messageList instanceof MessageList) {
              outputMessages = output.messageList.get.all.db();
            }
          }

          return {
            success: true,
            phase,
            messages: outputMessages,
            messageList: {
              messages: outputMessages,
            },
          };
        } catch (error: any) {
          // Re-throw HTTP exceptions
          if (error instanceof HTTPException) {
            throw error;
          }
          throw new HTTPException(500, {
            message: `Error executing processor workflow: ${error.message}`,
          });
        }
      }

      // Handle individual processor execution
      // Create the abort function for tripwire support
      let tripwireTriggered = false;
      let tripwireReason: string | undefined;
      let tripwireMetadata: unknown;

      const abort = (reason?: string, options?: { retry?: boolean; metadata?: unknown }) => {
        tripwireTriggered = true;
        tripwireReason = reason;
        tripwireMetadata = options?.metadata;
        throw new Error(`TRIPWIRE:${reason || 'Processor aborted'}`);
      };

      // Build the context based on phase
      const baseContext = {
        abort,
        retryCount: 0,
        messages: messageList.get.all.db(),
        messageList,
        state: {},
        durableState: {},
      };

      try {
        let result: any;

        // Execute the specific phase method on the individual processor
        switch (phase) {
          case 'input':
            if (!processor.processInput) {
              throw new HTTPException(400, { message: 'Processor does not support input phase' });
            }
            result = await processor.processInput({
              ...baseContext,
              systemMessages: [],
            });
            break;

          case 'inputStep':
            if (!processor.processInputStep) {
              throw new HTTPException(400, { message: 'Processor does not support inputStep phase' });
            }
            result = await processor.processInputStep({
              ...baseContext,
              systemMessages: [],
              stepNumber: 0,
              steps: [],
              // Pass empty/default values for all inputStep fields
              model: '' as any,
              tools: {},
              toolChoice: undefined,
              activeTools: [],
              providerOptions: undefined,
              modelSettings: undefined,
              structuredOutput: undefined,
            });
            break;

          case 'outputResult':
            if (!processor.processOutputResult) {
              throw new HTTPException(400, { message: 'Processor does not support outputResult phase' });
            }
            result = await processor.processOutputResult({
              ...baseContext,
              state: {},
              result: {
                text: extractTextFromMessages(messages),
                usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                finishReason: 'unknown',
                steps: [],
              },
            });
            break;

          case 'outputStep':
            if (!processor.processOutputStep) {
              throw new HTTPException(400, { message: 'Processor does not support outputStep phase' });
            }
            result = await processor.processOutputStep({
              ...baseContext,
              systemMessages: [],
              stepNumber: 0,
              steps: [],
              finishReason: 'stop',
              toolCalls: [],
              text: extractTextFromMessages(messages),
              usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
            });
            break;

          case 'outputStream':
            // outputStream is for streaming chunks, not a simple execute
            throw new HTTPException(400, {
              message: 'outputStream phase cannot be executed directly. Use streaming instead.',
            });

          default:
            throw new HTTPException(400, { message: `Unknown phase: ${phase}` });
        }

        // Process the result
        let outputMessages = messages;
        if (result) {
          if (Array.isArray(result)) {
            outputMessages = result;
          } else if (result.get && result.get.all && typeof result.get.all.db === 'function') {
            // It's a MessageList
            outputMessages = result.get.all.db();
          } else if (result.messages) {
            outputMessages = result.messages;
          }
        }

        return {
          success: true,
          phase,
          messages: outputMessages,
          messageList: {
            messages: outputMessages,
          },
        };
      } catch (error: any) {
        // Check if it's a tripwire
        if (tripwireTriggered || error.message?.startsWith('TRIPWIRE:')) {
          return {
            success: false,
            phase,
            tripwire: {
              triggered: true,
              reason: tripwireReason || error.message?.replace('TRIPWIRE:', ''),
              metadata: tripwireMetadata,
            },
            messages,
            messageList: {
              messages,
            },
          };
        }
        throw error;
      }
    } catch (error) {
      return handleError(error, 'Error executing processor');
    }
  },
});
