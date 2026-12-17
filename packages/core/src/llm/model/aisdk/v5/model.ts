import type { LanguageModelV2, LanguageModelV2CallOptions } from '@ai-sdk/provider-v5';
import {
  isOpenAIStrictRootMap,
  OpenAISchemaCompatLayer,
  OpenAISchemaLimitError,
  prepareJsonSchemaForOpenAIStrictMode,
} from '@mastra/schema-compat';
import type { JSONSchema7 } from 'json-schema';
import { withToolInputIssue } from '../../../../tools/tool-input-issue';
import type { ToolInputIssue } from '../../../../tools/tool-input-issue';
import { hasFreeFormObject } from '../../free-form-object';
import type { MastraLanguageModelV2 } from '../../shared.types';
import { createStreamFromGenerateResult } from '../generate-to-stream';

type StreamResult = Awaited<ReturnType<LanguageModelV2['doStream']>>;

const isAzureOpenAIModel = (provider: string) => provider === 'azure.chat' || provider === 'azure.responses';
const isNativeOpenAIModel = (provider: string) => /^openai(\.|$)/.test(provider);

/**
 * Prepares function tool schemas for strict mode when an AI SDK 5 `@ai-sdk/azure` request is strict.
 *
 * The v2 Chat and Responses models copy the single `openai.strictJsonSchema` flag into every
 * function tool's `strict`, so opting into strict structured output also makes every tool strict.
 * Azure rejects a strict tool schema that leaves keys out of `required` or uses keywords such as
 * `uniqueItems` (#28593). Native `openai.*` models are left alone: OpenAI accepts constraints that
 * preparing would move into descriptions.
 */
export function prepareAzureStrictToolSchemas(options: LanguageModelV2CallOptions): LanguageModelV2CallOptions {
  return prepareStrictToolSchemas(options, () => true, prepareAzureSchema);
}

// Preparing a free-form object (`z.record()`) would leave it no allowed keys, so it is sent as before.
const prepareAzureSchema = (schema: JSONSchema7) =>
  hasFreeFormObject(schema) ? schema : prepareJsonSchemaForOpenAIStrictMode(schema);

function prepareStrictToolSchemas(
  options: LanguageModelV2CallOptions,
  shouldPrepare: (toolName: string) => boolean,
  prepare: (schema: JSONSchema7, toolName: string) => JSONSchema7,
  rethrow: (error: unknown) => boolean = () => false,
): LanguageModelV2CallOptions {
  if (!options.tools?.length || options.providerOptions?.openai?.strictJsonSchema !== true) {
    return options;
  }

  return {
    ...options,
    tools: options.tools.map(tool => {
      if (tool.type !== 'function' || !shouldPrepare(tool.name)) {
        return tool;
      }
      try {
        return { ...tool, inputSchema: prepare(tool.inputSchema, tool.name) };
      } catch (error) {
        if (rethrow(error)) throw error;
        // Schemas strict mode cannot express (such as conflicting `allOf` branches) are sent as before.
        return tool;
      }
    }),
  };
}

/**
 * Strips per-tool `strict` from function tools (V2 providers don't support it)
 * and, when any tool had `strict: true`, injects `strictJsonSchema: true` into
 * the OpenAI provider options so the V2 OpenAI provider enables strict mode
 * globally for all tools.
 */
function applyStrictForV2(
  options: LanguageModelV2CallOptions,
  provider: string,
  modelId: string,
  rootMapTools: Set<string>,
): LanguageModelV2CallOptions {
  if (!options.tools?.length) {
    return options;
  }

  let hasStrictTool = false;
  const nonStrictTools = new Set<string>();
  const sanitizedTools = options.tools.map((tool: Record<string, unknown>) => {
    if (tool.type !== 'function' || !('strict' in tool)) {
      return tool;
    }

    if (tool.strict === true) {
      hasStrictTool = true;
    } else if (tool.strict === false && typeof tool.name === 'string') {
      nonStrictTools.add(tool.name);
    }

    const { strict: _strict, ...rest } = tool;
    return rest;
  });

  let result: LanguageModelV2CallOptions = {
    ...options,
    tools: sanitizedTools as typeof options.tools,
  };

  // V2 OpenAI providers use a global `strictJsonSchema` option instead of per-tool strict.
  // When any tool requested strict mode, propagate it to the provider option so the
  // V2 OpenAI provider applies strict JSON schema validation to all tool parameters.
  if (hasStrictTool) {
    const existingOpenai = (options.providerOptions?.openai ?? {}) as Record<string, unknown>;
    // Only inject if the user hasn't already set strictJsonSchema explicitly
    if (existingOpenai.strictJsonSchema == null) {
      result = {
        ...result,
        providerOptions: {
          ...options.providerOptions,
          openai: {
            ...existingOpenai,
            strictJsonSchema: true,
          },
        },
      };
    }
  }

  // A tool Mastra sent with `strict: false` keeps an open map (`z.record()`) as written. In a strict request OpenAI
  // rejects it, so the strict layer closes it as an empty object, as the tool would have been built for strict mode.
  const strictLayer = new OpenAISchemaCompatLayer({ provider, modelId, supportsStructuredOutputs: false });
  // A tool whose whole input is a map is sent as `{ entries }`; its calls are unwrapped on the way back (see
  // unwrapRootMapCalls), since the tool was built without strict mode and does not expect the wrapper.
  const toStrict = (schema: JSONSchema7, name: string) => {
    const strict = strictLayer.processToJSONSchema(structuredClone(schema)) as JSONSchema7;
    if (isOpenAIStrictRootMap(schema)) rootMapTools.add(name);
    return strict;
  };
  if (isAzureOpenAIModel(provider)) {
    return prepareStrictToolSchemas(
      result,
      () => true,
      (schema, name) =>
        nonStrictTools.has(name) && hasFreeFormObject(schema) ? toStrict(schema, name) : prepareAzureSchema(schema),
    );
  }
  // Native OpenAI models also copy `strictJsonSchema` into every tool. A tool sent with `strict: false` keeps its
  // optional fields, so when the request is strict anyway (strict structured output, or another tool that asked for
  // strict) it gets the OpenAI strict rewrite here: optional fields become required and nullable. Tools the schema
  // compat layer already made strict are left alone.
  if (!isNativeOpenAIModel(provider) || nonStrictTools.size === 0) {
    return result;
  }
  return prepareStrictToolSchemas(
    result,
    name => nonStrictTools.has(name),
    toStrict,
    // OpenAI rejects a strict schema over its limits, so sending it unchanged would only fail at the API.
    error => error instanceof OpenAISchemaLimitError,
  );
}

/**
 * Turns a root-map tool's `{ entries: [{ key, value }] }` call back into the map. Tool arguments must be an object,
 * so the map is rebuilt here; nested maps in its values are read back when the arguments are validated. A key named
 * twice, or an entry that is not `{ key, value }`, leaves the call as sent and marks it, so the tool reports an error
 * before approval or execution: a map whose values can be anything would otherwise accept the `{ entries }` call.
 */
function unwrapRootMapInput(input: string): { input: string } | { issue: ToolInputIssue } | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(input);
  } catch {
    // Arguments that are not JSON reach validation unchanged.
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).length !== 1 || !Array.isArray(parsed.entries)) {
    return undefined;
  }
  const map = new Map<string, unknown>();
  for (const entry of parsed.entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || !('value' in entry)) {
      return { issue: { type: 'invalidMapEntry' } };
    }
    if (map.has(entry.key)) return { issue: { type: 'repeatedMapKey', key: entry.key } };
    map.set(entry.key, entry.value);
  }
  return { input: JSON.stringify(Object.fromEntries(map)) };
}

function unwrapRootMapPart<T>(part: T, rootMapTools: Set<string>): T {
  const call = part as {
    type?: string;
    toolName?: string;
    input?: unknown;
    providerMetadata?: Record<string, unknown>;
  };
  if (call.type !== 'tool-call' || !rootMapTools.has(call.toolName!) || typeof call.input !== 'string') return part;
  const unwrapped = unwrapRootMapInput(call.input);
  if (!unwrapped) return part;
  if ('issue' in unwrapped) {
    return { ...part, providerMetadata: withToolInputIssue(call.providerMetadata, unwrapped.issue) };
  }
  return { ...part, input: unwrapped.input };
}

/**
 * Wrapper class for AI SDK V5 (LanguageModelV2) that converts doGenerate to return
 * a stream format for consistency with Mastra's streaming architecture.
 */
export class AISDKV5LanguageModel implements MastraLanguageModelV2 {
  /**
   * The language model must specify which language model interface version it implements.
   */
  readonly specificationVersion = 'v2' as const;
  /**
   * Name of the provider for logging purposes.
   */
  readonly provider: string;
  /**
   * Provider-specific model ID for logging purposes.
   */
  readonly modelId: string;
  /** Full `provider/model` ID this model was resolved from, when known. */
  id?: string;
  readonly gatewayId?: string;
  /**
   * Supported URL patterns by media type for the provider.
   *
   * The keys are media type patterns or full media types (e.g. `*\/*` for everything, `audio/*`, `video/*`, or `application/pdf`).
   * and the values are arrays of regular expressions that match the URL paths.
   * The matching should be against lower-case URLs.
   * Matched URLs are supported natively by the model and are not downloaded.
   * @returns A map of supported URL patterns by media type (as a promise or a plain object).
   */
  supportedUrls: PromiseLike<Record<string, RegExp[]>> | Record<string, RegExp[]>;
  /**
   * Whether the wrapped provider model sends native structured output (for example
   * `@ai-sdk/openai-compatible` models created with `supportsStructuredOutputs: true`).
   */
  readonly supportsStructuredOutputs?: boolean;

  #model: LanguageModelV2;

  constructor(config: LanguageModelV2) {
    this.#model = config;
    this.provider = this.#model.provider;
    this.modelId = this.#model.modelId;
    this.gatewayId = (config as { gatewayId?: string }).gatewayId;
    this.supportedUrls = this.#model.supportedUrls;
    const supportsStructuredOutputs = (config as { supportsStructuredOutputs?: unknown }).supportsStructuredOutputs;
    if (typeof supportsStructuredOutputs === 'boolean') {
      this.supportsStructuredOutputs = supportsStructuredOutputs;
    }
  }

  async doGenerate(options: LanguageModelV2CallOptions) {
    const rootMapTools = new Set<string>();
    const generated = await this.#model.doGenerate(
      applyStrictForV2(options, this.provider, this.modelId, rootMapTools),
    );
    const result = rootMapTools.size
      ? { ...generated, content: generated.content.map(part => unwrapRootMapPart(part, rootMapTools)) }
      : generated;

    return {
      ...result,
      request: result.request!,
      response: result.response as unknown as StreamResult['response'],
      stream: createStreamFromGenerateResult(result),
    };
  }

  async doStream(options: LanguageModelV2CallOptions) {
    const rootMapTools = new Set<string>();
    const result = await this.#model.doStream(applyStrictForV2(options, this.provider, this.modelId, rootMapTools));
    if (!rootMapTools.size) return result;
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            controller.enqueue(unwrapRootMapPart(part, rootMapTools));
          },
        }),
      ),
    };
  }

  /**
   * Custom serialization for tracing/observability spans.
   * `#model` is already a true JS private field and not enumerable, so
   * the wrapped provider SDK client can't leak. This method makes the
   * safe shape explicit and avoids walking `supportedUrls` (a
   * PromiseLike / regex map that isn't useful in spans).
   */
  serializeForSpan(): { specificationVersion: 'v2'; modelId: string; provider: string; gatewayId?: string } {
    return {
      specificationVersion: this.specificationVersion,
      modelId: this.modelId,
      provider: this.provider,
      gatewayId: this.gatewayId,
    };
  }
}
