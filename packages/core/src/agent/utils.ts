import { JSONParseError, NoObjectGeneratedError, TypeValidationError } from '@internal/ai-sdk-v5';

import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import type { MastraLegacyLanguageModel, MastraLanguageModel } from '../llm/model/shared.types';
import type { StorageThreadType } from '../memory';
import type { StandardSchemaWithJSON, InferStandardSchemaOutput } from '../schema';
import type { FullOutput } from '../stream/base/output';
import type { Agent } from './agent';
import type { AgentExecutionOptions, AgentExecutionOptionsBase } from './agent.types';
import type { MessageListInput } from './message-list';
import type { StructuredOutputOptions } from './types';

export const supportedLanguageModelSpecifications = ['v2', 'v3', 'v4'];
export const isSupportedLanguageModel = (
  model: MastraLanguageModel | MastraLegacyLanguageModel,
): model is MastraLanguageModel => {
  return supportedLanguageModelSpecifications.includes(model.specificationVersion);
};

/** Rejects a model `generate()` and `stream()` can't run, before the run starts, on every engine. */
export function assertSupportedLanguageModel(
  model: MastraLanguageModel | MastraLegacyLanguageModel,
  { agentName, method }: { agentName: string; method: 'generate' | 'stream' },
): asserts model is MastraLanguageModel {
  if (isSupportedLanguageModel(model)) return;
  const modelId = model.modelId || 'unknown';
  const provider = model.provider || 'unknown';
  const specVersion = model.specificationVersion;
  throw new MastraError({
    id: method === 'generate' ? 'AGENT_GENERATE_V1_MODEL_NOT_SUPPORTED' : 'AGENT_STREAM_V1_MODEL_NOT_SUPPORTED',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text:
      specVersion === 'v1'
        ? `Agent "${agentName}" is using AI SDK v4 model (${provider}:${modelId}) which is not compatible with ${method}(). Please use AI SDK v5+ models or call the ${method}Legacy() method instead. See https://mastra.ai/en/docs/streaming/overview for more information.`
        : `Agent "${agentName}" has a model (${provider}:${modelId}) with unrecognized specificationVersion "${specVersion}". Supported versions: v1 (legacy), v2 (AI SDK v5), v3 (AI SDK v6), v4 (AI SDK v7). Please ensure your AI SDK provider is compatible with this version of Mastra.`,
    details: { agentName, modelId, provider, specificationVersion: specVersion },
  });
}

function isStructuredOutputFormatError(error: unknown): boolean {
  return (
    JSONParseError.isInstance(error) ||
    NoObjectGeneratedError.isInstance(error) ||
    TypeValidationError.isInstance(error) ||
    (error instanceof MastraError &&
      (error.id === 'STRUCTURED_OUTPUT_OBJECT_UNDEFINED' ||
        error.id === 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED' ||
        error.id === 'STRUCTURED_OUTPUT_TRUNCATED'))
  );
}

export async function tryGenerateWithJsonFallback<
  SCHEMA extends StandardSchemaWithJSON,
  OUTPUT extends InferStandardSchemaOutput<SCHEMA>,
>(agent: Agent, prompt: MessageListInput, options: AgentExecutionOptions<OUTPUT>): Promise<FullOutput<OUTPUT>>;
export async function tryGenerateWithJsonFallback<OUTPUT extends {}>(
  agent: Agent,
  prompt: MessageListInput,
  options: AgentExecutionOptions<OUTPUT>,
): Promise<FullOutput<OUTPUT>>;
export async function tryGenerateWithJsonFallback<OUTPUT>(
  agent: Agent,
  prompt: MessageListInput,
  options: AgentExecutionOptions<OUTPUT>,
): Promise<FullOutput<OUTPUT>> {
  if (!options.structuredOutput?.schema) {
    throw new MastraError({
      id: 'STRUCTURED_OUTPUT_OPTIONS_REQUIRED',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: 'structuredOutput is required to use tryGenerateWithJsonFallback',
    });
  }

  try {
    const result = await agent.generate(prompt, options);
    // Some models resolve without throwing but produce no parseable structured
    // object (empty/malformed JSON). Treat that the same as a thrown error so the
    // caller still gets the json-prompt-injection retry instead of a downstream
    // crash when it reads `result.object`. Mirrors tryStreamWithJsonFallback.
    if (result.object === undefined) {
      throw new MastraError({
        id: 'STRUCTURED_OUTPUT_OBJECT_UNDEFINED',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'structuredOutput object is undefined',
      });
    }
    return result;
  } catch (error) {
    if (!isStructuredOutputFormatError(error)) throw error;

    agent.__getLogger().warn('Error in tryGenerateWithJsonFallback. Attempting fallback.', error);
    const result = await agent.generate(prompt, {
      ...options,
      structuredOutput: {
        ...options.structuredOutput,
        jsonPromptInjection:
          options.structuredOutput.jsonPromptInjection === 'inline' ||
          options.structuredOutput.jsonPromptInjection === 'system'
            ? options.structuredOutput.jsonPromptInjection
            : true,
      },
    });
    if (result.object === undefined) {
      throw new MastraError({
        id: 'STRUCTURED_OUTPUT_OBJECT_UNDEFINED',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'structuredOutput object is undefined',
      });
    }
    return result;
  }
}

export async function tryStreamWithJsonFallback<OUTPUT extends {}>(
  agent: Agent,
  prompt: MessageListInput,
  options: AgentExecutionOptionsBase<OUTPUT> & {
    structuredOutput: StructuredOutputOptions<OUTPUT>;
    /** Override injection placement only for the structured-output retry. */
    fallbackJsonPromptInjection?: 'system' | 'inline';
    onStream?: (stream: Awaited<ReturnType<Agent['stream']>>) => void | Promise<void>;
    /** Called immediately before each primary or fallback stream invocation. */
    onStreamAttempt?: () => void | Promise<void>;
    /** Called after each stream invocation is consumed, including a failed structured-output attempt. */
    onStreamFinish?: (stream: Awaited<ReturnType<Agent['stream']>>) => void | Promise<void>;
  },
) {
  if (!options.structuredOutput?.schema) {
    throw new MastraError({
      id: 'STRUCTURED_OUTPUT_OPTIONS_REQUIRED',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: 'structuredOutput is required to use tryStreamWithJsonFallback',
    });
  }

  const { onStream, onStreamAttempt, onStreamFinish, fallbackJsonPromptInjection, ...streamOptions } = options;

  try {
    await onStreamAttempt?.();
    const result = await agent.stream(prompt, streamOptions);
    void onStream?.(result as unknown as Awaited<ReturnType<Agent['stream']>>);
    try {
      const object = await result.object;
      if (object === undefined) {
        throw new MastraError({
          id: 'STRUCTURED_OUTPUT_OBJECT_UNDEFINED',
          domain: ErrorDomain.AGENT,
          category: ErrorCategory.USER,
          text: 'structuredOutput object is undefined',
        });
      }
      return result;
    } finally {
      await onStreamFinish?.(result as unknown as Awaited<ReturnType<Agent['stream']>>);
    }
  } catch (error) {
    if (!isStructuredOutputFormatError(error)) throw error;

    agent.__getLogger().warn('Error in tryStreamWithJsonFallback. Attempting fallback.', error);
    await onStreamAttempt?.();
    const result = await agent.stream(prompt, {
      ...streamOptions,
      structuredOutput: {
        ...streamOptions.structuredOutput,
        jsonPromptInjection:
          fallbackJsonPromptInjection ??
          (streamOptions.structuredOutput.jsonPromptInjection === 'inline' ||
          streamOptions.structuredOutput.jsonPromptInjection === 'system'
            ? streamOptions.structuredOutput.jsonPromptInjection
            : true),
      },
    });
    void onStream?.(result as unknown as Awaited<ReturnType<Agent['stream']>>);
    try {
      const object = await result.object;
      if (object === undefined) {
        throw new MastraError({
          id: 'STRUCTURED_OUTPUT_OBJECT_UNDEFINED',
          domain: ErrorDomain.AGENT,
          category: ErrorCategory.USER,
          text: 'structuredOutput object is undefined',
        });
      }
      return result;
    } finally {
      await onStreamFinish?.(result as unknown as Awaited<ReturnType<Agent['stream']>>);
    }
  }
}

/**
 * Sentinel strings some models emit for the optional `suspendedToolRunId` auto-resume
 * field when they mean "no value". These are serialization artifacts, not run ids —
 * treating them as real ids defeats every falsy-based guard downstream (#23739).
 */
const SUSPENDED_TOOL_RUN_ID_SENTINELS = new Set(['null', 'undefined', 'none', 'nil']);

/**
 * Normalizes a model-supplied `suspendedToolRunId` at the LLM trust boundary.
 * Returns `undefined` for non-strings, empty/whitespace-only strings, and known
 * serialization sentinels (`"null"`, `"undefined"`, `"none"`, `"nil"`, case-insensitive)
 * so callers can treat them exactly as if the model had omitted the field.
 * Any other string is returned unchanged (it may be a framework-persisted or
 * hook-supplied run id, which are not required to be UUIDs).
 */
export function resolveSuspendedToolRunId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (SUSPENDED_TOOL_RUN_ID_SENTINELS.has(trimmed.toLowerCase())) return undefined;
  return value;
}

/**
 * Tool-approval state the agent controller keeps on thread metadata: per-tool rules, "Always allow" grants, and each
 * session's saved Auto-approve and smart editing (`sessionPreferences_<hash>`). A run's
 * `memory.thread.metadata` comes from the caller, so it must not set them.
 */
export function withoutApprovalMetadata<T extends { metadata?: Record<string, unknown> }>(thread: T): T {
  if (!thread.metadata) return thread;
  const metadata = Object.fromEntries(
    Object.entries(thread.metadata).filter(
      ([key]) => key !== 'permissionRules' && key !== 'toolGrants' && !key.startsWith('sessionPreferences'),
    ),
  );
  return { ...thread, metadata };
}

export function resolveThreadIdFromArgs(args: {
  memory?: { thread?: string | { id: string } };
  threadId?: string;
  overrideId?: string;
}): (Partial<StorageThreadType> & { id: string }) | undefined {
  let resolved: (Partial<StorageThreadType> & { id: string }) | undefined;

  if (args?.memory?.thread) {
    if (typeof args.memory.thread === 'string') {
      resolved = { id: args.memory.thread };
    } else if (typeof args.memory.thread === 'object' && args.memory.thread.id) {
      resolved = withoutApprovalMetadata(args.memory.thread as Partial<StorageThreadType> & { id: string });
    }
  }
  if (!resolved && args?.threadId) {
    resolved = { id: args.threadId };
  }

  if (args.overrideId) {
    return { ...(resolved || {}), id: args.overrideId };
  }

  return resolved;
}
