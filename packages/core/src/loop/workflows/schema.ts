import type {
  LanguageModelV2FinishReason,
  LanguageModelV2CallWarning,
  SharedV2ProviderMetadata,
  LanguageModelV2Source,
} from '@ai-sdk/provider-v5';
import type { LanguageModelRequestMetadata, LogProbs as LanguageModelV1LogProbs } from '@internal/ai-sdk-v4';
import type {
  ReasoningPart,
  StepResult,
  ModelMessage,
  LanguageModelUsage,
  ToolSet,
  TypedToolCall,
  TypedToolResult,
  StaticToolCall,
  StaticToolResult,
  DynamicToolCall,
  DynamicToolResult,
  GeneratedFile,
} from '@internal/ai-sdk-v5';
import { z } from 'zod/v4';

// Type definitions for the workflow data
export interface LLMIterationStepResult {
  /** Includes 'tripwire' and 'retry' for processor scenarios */
  reason: LanguageModelV2FinishReason | 'tripwire' | 'retry' | 'abort';
  warnings: LanguageModelV2CallWarning[];
  isContinued: boolean;
  /** Private continuation: the physical attempt did not complete a logical step (signal preemption, API-error retry). */
  signalPreempted?: boolean;
  logprobs?: LanguageModelV1LogProbs;
  totalUsage: LanguageModelUsage;
  headers?: Record<string, string>;
  messageId?: string;
  request?: LanguageModelRequestMetadata;
}

export interface LLMIterationOutput<Tools extends ToolSet = ToolSet, OUTPUT = undefined> {
  text?: string;
  reasoning?: ReasoningPart[];
  reasoningText?: string;
  files?: GeneratedFile[];
  toolCalls?: TypedToolCall<Tools>[];
  toolResults?: TypedToolResult<Tools>[];
  sources?: LanguageModelV2Source[];
  staticToolCalls?: StaticToolCall<Tools>[];
  dynamicToolCalls?: DynamicToolCall[];
  staticToolResults?: StaticToolResult<Tools>[];
  dynamicToolResults?: DynamicToolResult[];
  usage: LanguageModelUsage;
  steps: StepResult<Tools>[];
  object?: OUTPUT;
}

export interface LLMIterationMetadata {
  id?: string;
  model?: string;
  modelId?: string; // Required by LanguageModelResponseMetadata
  modelMetadata?: {
    modelId: string;
    modelVersion: string;
    modelProvider: string;
  };
  timestamp?: Date;
  providerMetadata?: SharedV2ProviderMetadata;
  headers?: Record<string, string>;
  request?: LanguageModelRequestMetadata;
}

export interface LLMIterationData<Tools extends ToolSet = ToolSet, OUTPUT = undefined> {
  messageId: string;
  messages: {
    all: ModelMessage[];
    user: ModelMessage[];
    nonUser: ModelMessage[];
  };
  output: LLMIterationOutput<Tools, OUTPUT>;
  metadata: LLMIterationMetadata;
  stepResult: LLMIterationStepResult;
  /**
   * Number of consecutive processor-triggered retries for the current generation.
   * Used to enforce the processor retry safety cap.
   */
  processorRetryCount?: number;
  /**
   * Current fallback model index for the active generation.
   * Preserved across processor-triggered retries so retries resume on the same fallback model.
   */
  fallbackModelIndex?: number;
  /**
   * Id of the model serving the run, set when there is more than one model.
   * A resumed run resolves its models again; the id finds the model when the list changed order.
   */
  fallbackModelId?: string;
  /**
   * Set when a resumed run found its model at another position than the one it saved. The entries
   * now ahead of that model were not tried in this run, so a failure goes on to them too. Kept for
   * the rest of the run, processor retries included.
   */
  fallbackModelTriesEarlierEntries?: boolean;
  /**
   * Set on the retry that follows an attachment download failure nothing else
   * recovered. That retry replaces unavailable attachments with a placeholder.
   */
  skipUnavailableAttachments?: boolean;
  processorRetryFeedback?: string;
  /**
   * True when a background task result was injected and the LLM needs another
   * iteration to process it. When set, isTaskCompleteStep is skipped.
   */
  backgroundTaskPending?: boolean;
}

// Zod schemas for common types used in validation

const languageModelUsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  reasoningTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  cacheCreationInputTokens: z.number().optional(),
});

// Zod schemas for runtime validation
export const llmIterationStepResultSchema = z.object({
  reason: z.string(),
  warnings: z.array(z.any()),
  isContinued: z.boolean(),
  signalPreempted: z.boolean().optional(),
  logprobs: z.any().optional(),
  totalUsage: languageModelUsageSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  messageId: z.string().optional(),
  request: z.record(z.string(), z.any()).optional(),
});

export const llmIterationOutputSchema = z.object({
  messageId: z.string(),
  messages: z.object({
    all: z.array(z.any()), // ModelMessage[] but too complex to validate at runtime
    user: z.array(z.any()),
    nonUser: z.array(z.any()),
  }),
  output: z.object({
    text: z.string().optional(),
    reasoning: z.array(z.any()).optional(),
    reasoningText: z.string().optional(),
    files: z.array(z.any()).optional(), // GeneratedFile[]
    toolCalls: z.array(z.any()).optional(), // TypedToolCall[]
    toolResults: z.array(z.any()).optional(), // TypedToolResult[]
    sources: z.array(z.any()).optional(), // LanguageModelV2Source[]
    staticToolCalls: z.array(z.any()).optional(),
    dynamicToolCalls: z.array(z.any()).optional(),
    staticToolResults: z.array(z.any()).optional(),
    dynamicToolResults: z.array(z.any()).optional(),
    usage: languageModelUsageSchema,
    steps: z.array(z.any()), // StepResult[]
  }),
  metadata: z.object({
    id: z.string().optional(),
    model: z.string().optional(),
    modelId: z.string().optional(),
    modelMetadata: z
      .object({
        modelId: z.string(),
        modelVersion: z.string(),
        modelProvider: z.string(),
      })
      .optional(),
    timestamp: z.date().optional(),
    providerMetadata: z.record(z.string(), z.any()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    request: z.record(z.string(), z.any()).optional(),
  }),
  stepResult: llmIterationStepResultSchema,
  processorRetryCount: z.number().optional(),
  fallbackModelIndex: z.number().optional(),
  fallbackModelId: z.string().optional(),
  fallbackModelTriesEarlierEntries: z.boolean().optional(),
  skipUnavailableAttachments: z.boolean().optional(),
  processorRetryFeedback: z.string().optional(),
  isTaskCompleteCheckFailed: z.boolean().optional(), //true if the isTaskComplete check failed and LLM has to run again
  backgroundTaskPending: z.boolean().optional(), // true if a background task result was injected and LLM needs to process it
});

export const toolCallInputSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  args: z.record(z.string(), z.any()),
  argsParseError: z.string().optional(),
  providerMetadata: z.record(z.string(), z.any()).optional(),
  providerExecuted: z.boolean().optional(),
  output: z.any().optional(),
});

export const toolCallOutputSchema = toolCallInputSchema.extend({
  result: z.any().optional(),
  error: z.any().optional(),
  // Set when execution was interrupted by request abort (not a tool error); no result/error
  // so downstream leaves the call incomplete. See tool-call-step.ts. Declared for schema
  // honesty — no engine validates step outputs today, but Zod would strip an undeclared
  // field if validation is ever (re-)enabled (see schema.test.ts).
  aborted: z.boolean().optional(),
  // Model-facing form of a validation error Mastra's own validation produced for this call
  // (see getModelFacingValidationError). Read in the process that ran the tool and carried beside
  // the result, because the marker on the result does not survive serialization between steps.
  // llm-mapping sends it to the model in place of the tool's `toModelOutput` mapping.
  validationError: z
    .object({ error: z.literal(true), message: z.string(), validationErrors: z.any().optional() })
    .optional(),
  // HITL approval decision, present when the tool required approval and was resumed.
  approval: z
    .object({
      id: z.string(),
      approved: z.boolean(),
      reason: z.string().optional(),
    })
    .optional(),
  // Set when the result already streamed as its call finished (#21902). Kept in the suspend
  // snapshot so a resumed run does not stream the same result again.
  streamedEarly: z.boolean().optional(),
});
