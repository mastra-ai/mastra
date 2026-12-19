import { createHash } from 'node:crypto';
import type { CoreMessage } from '@internal/ai-sdk-v4';
import { jsonSchemaToZod } from '@mastra/schema-compat/json-to-zod';
import { z } from 'zod/v4';
import type { MastraPrimitives } from './action';
import type { ToolsInput } from './agent';
import type { FGACheckContext, MastraFGAPermissionInput } from './auth/ee';
import type { AgentBackgroundConfig, ToolBackgroundConfig } from './background-tasks';
import type { MastraBrowser } from './browser/browser';
import { ErrorCategory, ErrorDomain, MastraError } from './error';
import type { MastraLanguageModel, MastraLegacyLanguageModel } from './llm/model/shared.types';
import type { IMastraLogger } from './logger';
import type { Mastra } from './mastra';
import type { AiMessageType, MastraMemory } from './memory';
import type { ObservabilityContext, TracingPolicy } from './observability';
import type { RequestContext } from './request-context';
import type { CoreTool, VercelTool, VercelToolV5 } from './tools';
import { Tool } from './tools/tool';
import { CoreToolBuilder } from './tools/tool-builder/builder';
import type { ToolToConvert } from './tools/tool-builder/builder';
import { isVercelTool } from './tools/toolchecks';
import type { OutputWriter } from './workflows/types';
import type { Workspace } from './workspace/workspace';

// Re-export Zod utilities for external use (isZodType is defined locally below)
export { getZodTypeName, getZodDef, isZodArray, isZodObject } from './utils/zod-utils';
export { fetchWithRetry } from './utils/fetchWithRetry';
export type { FetchWithRetryOptions } from './utils/fetchWithRetry';

export { boundedStringify, ensureSerializable, isBoundedSerializable, safeStringify } from './utils/safe-stringify';
export { deepEqual } from './utils/deep-equal';
export { getRequestUser, resolveDynamicArgument } from './utils/dynamic-argument';

/** Resolves after `ms`, or as soon as `signal` aborts. */
export const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>(resolve => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Read a positive-integer environment variable (e.g. a TTL in ms). Unset, empty,
 * non-numeric, fractional, or non-positive values fall back to `fallback`.
 */
export function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Checks if a value is a plain object (not an array, function, Date, RegExp, etc.)
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep merges two objects, recursively merging nested plain objects.
 * Arrays, functions, and other non-plain objects are replaced (not merged).
 */
export function deepMerge<T extends object = object>(target: T, source: Partial<T>): T {
  const output = { ...target };

  if (!source) return output;

  Object.keys(source).forEach(key => {
    const targetValue = (output as Record<string, unknown>)[key];
    const sourceValue = (source as Record<string, unknown>)[key];

    // Only deep merge if both values are plain objects
    if (isPlainObject(targetValue) && isPlainObject(sourceValue)) {
      (output as Record<string, unknown>)[key] = deepMerge(targetValue, sourceValue);
    } else if (sourceValue !== undefined) {
      // For arrays, functions, primitives, and other non-plain objects: replace
      (output as Record<string, unknown>)[key] = sourceValue;
    }
  });

  return output;
}

/**
 * Generate an empty object from a JSON Schema definition.
 * Accepts both a JSON string and a pre-parsed object.
 * Recursively initializes nested object properties and respects default values.
 */
export function generateEmptyFromSchema(schema: string | Record<string, unknown>): Record<string, unknown> {
  try {
    const parsedSchema = typeof schema === 'string' ? JSON.parse(schema) : schema;
    if (!parsedSchema || parsedSchema.type !== 'object' || !parsedSchema.properties) return {};
    const obj: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries<Record<string, unknown>>(
      parsedSchema.properties as Record<string, Record<string, unknown>>,
    )) {
      if (prop.default !== undefined) {
        obj[key] =
          typeof prop.default === 'object' && prop.default !== null
            ? JSON.parse(JSON.stringify(prop.default))
            : prop.default;
      } else if (prop.type === 'object' && prop.properties) {
        obj[key] = generateEmptyFromSchema(prop);
      } else if (prop.type === 'object') {
        obj[key] = {};
      } else if (prop.type === 'string') {
        obj[key] = '';
      } else if (prop.type === 'array') {
        obj[key] = [];
      } else if (prop.type === 'number' || prop.type === 'integer') {
        obj[key] = 0;
      } else if (prop.type === 'boolean') {
        obj[key] = false;
      } else {
        obj[key] = null;
      }
    }
    return obj;
  } catch {
    return {};
  }
}

export interface TagMaskOptions {
  /** Called when masking begins */
  onStart?: () => void;
  /** Called when masking ends */
  onEnd?: () => void;
  /** Called for each chunk that is masked */
  onMask?: (chunk: string) => void;
}

/**
 * Transforms a stream by masking content between XML tags.
 * @param stream Input stream to transform
 * @param tag Tag name to mask between (e.g. for <foo>...</foo>, use 'foo')
 * @param options Optional configuration for masking behavior
 */
export async function* maskStreamTags(
  stream: AsyncIterable<string>,
  tag: string,
  options: TagMaskOptions = {},
): AsyncIterable<string> {
  const { onStart, onEnd, onMask } = options;
  const openTag = `<${tag}>`;
  const closeTag = `</${tag}>`;

  let buffer = '';
  let fullContent = '';
  let isMasking = false;
  let isBuffering = false;

  // used for checking in chunks that include tags or partial tags + some other non-tag text
  // eg: "o <tag_name" or "name> w", can trim before-start to get "<tag_name" or after-end to get "name>"
  const trimOutsideDelimiter = (text: string, delimiter: string, trim: 'before-start' | 'after-end') => {
    if (!text.includes(delimiter)) {
      return text;
    }

    const parts = text.split(delimiter);

    if (trim === `before-start`) {
      return `${delimiter}${parts[1]}`;
    }

    return `${parts[0]}${delimiter}`;
  };

  // Helper to check if text starts with pattern (ignoring whitespace)
  // When checking partial tags: startsWith(buffer, openTag) checks if buffer could be start of tag
  // When checking full tags: startsWith(chunk, openTag) checks if chunk starts with full tag
  const startsWith = (text: string, pattern: string) => {
    // check start of opening tag
    if (pattern.includes('<')) {
      // our pattern for checking the start is always based on xml-like tags
      // if the pattern looks like our opening tag and the pattern also includes
      // some other chunked text before it, we just wanted to check the xml part of the pattern
      pattern = trimOutsideDelimiter(pattern, `<`, `before-start`);
    }

    return text.trim().startsWith(pattern.trim());
  };

  for await (const chunk of stream) {
    fullContent += chunk;

    if (isBuffering) buffer += chunk;

    const chunkHasTag = startsWith(chunk, openTag);
    // The chunk completing a split opening tag can carry body text too, eg "Hello <sec" + "ret>hidden</secret>"
    const bufferTagStart = buffer.indexOf('<');
    const bufferHasTag =
      !chunkHasTag &&
      isBuffering &&
      (startsWith(openTag, buffer) || (bufferTagStart !== -1 && buffer.slice(bufferTagStart).startsWith(openTag)));

    let toYieldBeforeMaskedStartTag = ``;
    // Check if we should start masking chunks
    if (!isMasking && (chunkHasTag || bufferHasTag)) {
      isMasking = true;
      isBuffering = false;

      // check if the buffered text includes text before the start tag. ex "o <tag_name", "o" should be yielded and not masked
      if (bufferTagStart > 0 && buffer.slice(0, bufferTagStart).trim() !== '') {
        toYieldBeforeMaskedStartTag = buffer.slice(0, bufferTagStart);
      }

      buffer = '';
      onStart?.();
    }

    // Check if we should start buffering (looks like part of the opening tag but it's not the full <tag> yet eg <ta - could be <table> but we don't know yet)
    if (!isMasking && !isBuffering && startsWith(openTag, chunk) && chunk.trim() !== '') {
      isBuffering = true;
      buffer += chunk;
      continue;
    }

    // We're buffering, need to check again if our buffer has deviated from the opening <tag> eg <tag2>
    if (isBuffering && buffer && !startsWith(openTag, buffer)) {
      yield buffer;
      buffer = '';
      isBuffering = false;
      continue;
    }

    // Still a possible opening tag: hold the chunk in the buffer
    if (isBuffering) {
      continue;
    }

    // Check if we should stop masking chunks (since the content includes the closing </tag>)
    if (isMasking && fullContent.includes(closeTag)) {
      onMask?.(chunk);
      onEnd?.();
      isMasking = false;
      const lastFullContent = fullContent;
      fullContent = ``; // reset to handle streams with multiple full tags that have text inbetween

      if (toYieldBeforeMaskedStartTag) {
        yield toYieldBeforeMaskedStartTag;
      }

      // check to see if we have a partial chunk outside the close tag. if we do we need to yield it so it isn't swallowed with the masked text
      const textUntilEndTag = trimOutsideDelimiter(lastFullContent, closeTag, 'after-end');
      if (textUntilEndTag !== lastFullContent) {
        yield lastFullContent.replace(textUntilEndTag, ``);
      }

      continue;
    }

    // We're currently masking chunks inside a <tag>
    if (isMasking) {
      onMask?.(chunk);
      // in the case that there was a chunk that included a tag to mask and some other text, ex "o <tag_name" we need to still yield the
      // text before the tag ("o ") so it's not swallowed with the masked text
      if (toYieldBeforeMaskedStartTag) {
        yield toYieldBeforeMaskedStartTag;
      }
      continue;
    }

    // default yield the chunk
    yield chunk;
  }

  // The stream ended on what looked like the start of an opening tag, so it was ordinary text
  if (isBuffering && buffer) {
    yield buffer;
  }
}

/**
 * Resolve serialized zod output - This function takes the string output ot the `jsonSchemaToZod` function
 * and instantiates the zod object correctly.
 *
 * @param schema - serialized zod object
 * @returns resolved zod object
 */
export function resolveSerializedZodOutput(schema: string): z.ZodType {
  // Creates and immediately executes a new function that takes 'z' as a parameter
  // The function body is a string that returns the serialized zod schema
  // When executed with the 'z' parameter, it reconstructs the zod schema in the current context
  return Function('z', `"use strict";return (${schema});`)(z);
}

export interface ToolOptions extends Partial<ObservabilityContext> {
  name: string;
  runId?: string;
  threadId?: string;
  resourceId?: string;
  logger?: IMastraLogger;
  description?: string;
  mastra?: (Mastra & MastraPrimitives) | MastraPrimitives;
  requestContext: RequestContext;
  tracingPolicy?: TracingPolicy;
  memory?: MastraMemory;
  agentName?: string;
  agentId?: string;
  model?: MastraLanguageModel | MastraLegacyLanguageModel;
  /**
   * Set to `false` to send the tool's input schema as written, without provider schema compat
   * rewrites. Set from the agent's `toolSchemaCompat` option.
   */
  toolSchemaCompat?: boolean;
  /**
   * Optional async writer used to stream tool output chunks back to the caller. Tools should treat this as fire-and-forget I/O.
   */
  outputWriter?: OutputWriter;
  requireApproval?:
    | boolean
    | ((
        input: any,
        ctx?: { requestContext?: Record<string, unknown>; workspace?: Workspace },
      ) => boolean | Promise<boolean>);
  // Workflow-specific properties
  workflow?: any;
  workflowId?: string;
  state?: any;
  setState?: (state: any) => void;
  /**
   * Workspace available for tool execution. When provided, tools can access
   * workspace.filesystem and workspace.sandbox for file operations and command execution.
   */
  workspace?: Workspace;
  backgroundConfig?: ToolBackgroundConfig;
  /**
   * Agent-level backgroundTasks config. Combined with `backgroundConfig` (the
   * tool-level config) to decide whether the `_background` override schema is
   * injected for this specific tool. See `isToolBackgroundEligible`.
   */
  agentBackgroundConfig?: AgentBackgroundConfig;
  /**
   * Browser available for tool execution. When provided, tools can access
   * browser capabilities for web automation, screenshots, and data extraction.
   */
  browser?: MastraBrowser;
  /**
   * Resolves what this tool's `tools:execute` check authorizes against, when the tool's owner has its
   * own rule (`MCPServer` checks its tools against its own resource and `fga` mapping). Without it,
   * the check uses the standalone or agent tool resource.
   * @internal
   */
  resolveExecuteFGA?: (ctx: { user: unknown; requestContext?: RequestContext }) => Promise<ToolExecuteFGACheck>;
}

/**
 * The FGA check a tool runs before each execution, as returned by `ToolOptions.resolveExecuteFGA`.
 * @internal
 */
export interface ToolExecuteFGACheck {
  resource: { type: string; id: string };
  permission: MastraFGAPermissionInput;
  /** Merged into the check context the FGA provider receives. */
  context?: FGACheckContext;
  /** Merged into the check metadata the FGA provider receives. */
  metadata?: Record<string, unknown>;
}

/**
 * Checks if a value is a Zod type
 * @param value - The value to check
 * @returns True if the value is a Zod type, false otherwise
 */
export function isZodType(value: unknown): value is z.ZodType {
  // Check if it's a Zod schema by looking for common Zod properties and methods
  return (
    typeof value === 'object' &&
    value !== null &&
    '_def' in value &&
    'parse' in value &&
    typeof (value as any).parse === 'function' &&
    'safeParse' in value &&
    typeof (value as any).safeParse === 'function'
  );
}

// Helper function to create a deterministic hash
function createDeterministicId(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8); // Take first 8 characters for a shorter but still unique ID
}

/**
 * Sets the properties for a Vercel Tool, including an ID and inputSchema
 * @param tool - The tool to set the properties for
 * @returns The tool with the properties set
 */
function setVercelToolProperties(tool: VercelTool) {
  // Check if the tool already has inputSchema (v5 format)
  // If it does, use it directly (it might be a function)
  // Otherwise, convert the parameters to inputSchema
  const inputSchema = 'inputSchema' in tool ? tool.inputSchema : convertVercelToolParameters(tool);

  const toolId = !('id' in tool)
    ? tool.description
      ? `tool-${createDeterministicId(tool.description)}`
      : `tool-${Math.random().toString(36).substring(2, 9)}`
    : tool.id;

  return {
    ...tool,
    id: toolId,
    inputSchema,
  };
}

/**
 * Ensures a tool has an ID and inputSchema by generating one if not present
 * @param tool - The tool to ensure has an ID and inputSchema
 * @returns The tool with an ID and inputSchema
 */
export function ensureToolProperties(tools: ToolsInput): ToolsInput {
  const toolsWithProperties = Object.keys(tools).reduce<ToolsInput>((acc, key) => {
    const tool = tools?.[key];
    if (tool) {
      // Check if the tool is a plain function (not a Tool instance or Vercel tool)
      // This catches the common mistake of passing a tool factory function instead of the tool itself
      // We need to cast to unknown first since ToolsInput doesn't include functions in its type,
      // but users can still pass functions at runtime which causes silent failures
      if (typeof tool === 'function' && !((tool as unknown) instanceof Tool) && !isVercelTool(tool)) {
        throw new MastraError({
          id: 'TOOL_INVALID_FORMAT',
          domain: ErrorDomain.TOOL,
          category: ErrorCategory.USER,
          text: `Tool "${key}" is not a valid tool format. Tools must be created using createTool() or be a valid Vercel AI SDK tool. Received a function.`,
        });
      }

      if (isVercelTool(tool)) {
        acc[key] = setVercelToolProperties(tool) as VercelTool;
      } else {
        acc[key] = tool;
      }
    }
    return acc;
  }, {});

  return toolsWithProperties;
}

function convertVercelToolParameters(tool: VercelTool): z.ZodType {
  // If the tool is a Vercel Tool, check if the parameters are already a zod object
  // If not, convert the parameters to a zod object using jsonSchemaToZod
  // Handle case where parameters (or inputSchema in v5) is a function that returns a schema
  let schema = tool.parameters ?? z.object({});

  // If schema is a function, call it to get the actual schema
  if (typeof schema === 'function') {
    schema = schema();
  }

  return isZodType(schema) ? schema : resolveSerializedZodOutput(jsonSchemaToZod(schema));
}

/**
 * Converts a Vercel Tool or Mastra Tool into a CoreTool format
 * @param originalTool - The tool to convert (either VercelTool or ToolAction)
 * @param options - Tool options including Mastra-specific settings
 * @param logType - Type of tool to log (tool or toolset)
 * @returns A CoreTool that can be used by the system
 */
export function makeCoreTool(
  originalTool: ToolToConvert,
  options: ToolOptions,
  logType?: 'tool' | 'toolset' | 'client-tool',
  autoResumeSuspendedTools?: boolean,
  backgroundTaskEnabled?: boolean,
): CoreTool {
  return new CoreToolBuilder({
    originalTool,
    options,
    logType,
    autoResumeSuspendedTools,
    backgroundTaskEnabled,
  }).build();
}

const rebindToRequestContext = Symbol('rebindToRequestContext');

/**
 * Converts a raw tool an input processor added during a step. The processor does not run
 * again before a suspended call resumes, so the converted tool remembers how to rebuild
 * itself for the resuming call's request context (see {@link rebindProcessorTools}).
 */
export function makeProcessorCoreTool(...args: Parameters<typeof makeCoreTool>): CoreTool {
  const [originalTool, options, ...rest] = args;
  const tool = makeCoreTool(originalTool, options, ...rest);
  Object.defineProperty(tool, rebindToRequestContext, {
    value: (requestContext: RequestContext) =>
      makeProcessorCoreTool(originalTool, { ...options, requestContext }, ...rest),
  });
  return tool;
}

/**
 * Rebuilds the processor-added tools in `tools` for `requestContext`, the way request tools
 * are rebuilt when a suspended run resumes, so an approved processor tool runs with the
 * approver's request context like a statically defined tool does.
 */
export function rebindProcessorTools<T extends Record<string, unknown>>(tools: T, requestContext: RequestContext): T {
  const rebound: Record<string, unknown> = { ...tools };
  for (const [name, tool] of Object.entries(tools)) {
    const rebind = (tool as { [rebindToRequestContext]?: (rc: RequestContext) => CoreTool } | undefined)?.[
      rebindToRequestContext
    ];
    if (rebind) rebound[name] = rebind(requestContext);
  }
  return rebound as T;
}

/**
 * Rebuilds a suspended step's tools for the caller resuming it, so nothing built for an earlier
 * caller runs for this one. Tools a processor added are rebuilt for `requestContext` (#27544).
 * Every other tool is replaced by the caller's own, or dropped when the caller's build lacks it.
 * Tools the step did not offer stay out: the model already chose its call.
 */
export function refreshStepToolsForCaller<T extends Record<string, unknown>>(
  stepTools: T,
  callerTools: Record<string, unknown>,
  requestContext: RequestContext,
): T {
  const next: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(stepTools)) {
    const rebind = (tool as { [rebindToRequestContext]?: (rc: RequestContext) => unknown } | undefined)?.[
      rebindToRequestContext
    ];
    if (rebind) next[name] = rebind(requestContext);
    else if (name in callerTools) next[name] = callerTools[name];
  }
  return next as T;
}

export function makeCoreToolV5(
  originalTool: ToolToConvert,
  options: ToolOptions,
  logType?: 'tool' | 'toolset' | 'client-tool',
  autoResumeSuspendedTools?: boolean,
  backgroundTaskEnabled?: boolean,
): VercelToolV5 {
  return new CoreToolBuilder({
    originalTool,
    options,
    logType,
    autoResumeSuspendedTools,
    backgroundTaskEnabled,
  }).buildV5();
}

/**
 * Creates a proxy for a Mastra instance to handle deprecated properties
 * @param mastra - The Mastra instance to proxy
 * @param logger - The logger to use for warnings
 * @returns A proxy for the Mastra instance
 */
export function createMastraProxy({ mastra, logger }: { mastra: Mastra; logger: IMastraLogger }) {
  return new Proxy(mastra, {
    get(target, prop) {
      const hasProp = Reflect.has(target, prop);

      if (hasProp) {
        const value = Reflect.get(target, prop);
        const isFunction = typeof value === 'function';
        if (isFunction) {
          return value.bind(target);
        }
        return value;
      }

      if (prop === 'logger') {
        logger.warn("Please use 'getLogger' instead, logger is deprecated");
        return Reflect.apply(target.getLogger, target, []);
      }

      if (prop === 'storage') {
        logger.warn("Please use 'getStorage' instead, storage is deprecated");
        return Reflect.get(target, 'storage');
      }

      if (prop === 'agents') {
        logger.warn("Please use 'listAgents' instead, agents is deprecated");
        return Reflect.apply(target.listAgents, target, []);
      }

      if (prop === 'tts') {
        logger.warn("Please use 'getTTS' instead, tts is deprecated");
        return Reflect.apply(target.getTTS, target, []);
      }

      if (prop === 'vectors') {
        logger.warn("Please use 'getVectors' instead, vectors is deprecated");
        return Reflect.apply(target.getVectors, target, []);
      }

      if (prop === 'memory') {
        logger.warn("Please use 'getMemory' instead, memory is deprecated");
        return Reflect.get(target, 'memory');
      }

      return Reflect.get(target, prop);
    },
  });
}

export function checkEvalStorageFields(traceObject: any, logger?: IMastraLogger) {
  const missingFields = [];
  if (!traceObject.input) missingFields.push('input');
  if (!traceObject.output) missingFields.push('output');
  if (!traceObject.agentName) missingFields.push('agent_name');
  if (!traceObject.metricName) missingFields.push('metric_name');
  if (!traceObject.instructions) missingFields.push('instructions');
  if (!traceObject.globalRunId) missingFields.push('global_run_id');
  if (!traceObject.runId) missingFields.push('run_id');

  if (missingFields.length > 0) {
    if (logger) {
      logger.warn('Skipping evaluation storage due to missing required fields', {
        missingFields,
        runId: traceObject.runId,
        agentName: traceObject.agentName,
      });
    } else {
      console.warn('Skipping evaluation storage due to missing required fields', {
        missingFields,
        runId: traceObject.runId,
        agentName: traceObject.agentName,
      });
    }
    return false;
  }

  return true;
}

// lifted from https://github.com/vercel/ai/blob/main/packages/ai/core/prompt/detect-prompt-type.ts#L27
function detectSingleMessageCharacteristics(
  message: any,
): 'has-ui-specific-parts' | 'has-core-specific-parts' | 'message' | 'other' {
  if (
    typeof message === 'object' &&
    message !== null &&
    (message.role === 'function' || // UI-only role
      message.role === 'data' || // UI-only role
      'toolInvocations' in message || // UI-specific field
      'parts' in message || // UI-specific field
      'experimental_attachments' in message)
  ) {
    return 'has-ui-specific-parts';
  } else if (
    typeof message === 'object' &&
    message !== null &&
    'content' in message &&
    (Array.isArray(message.content) || // Core messages can have array content
      'experimental_providerMetadata' in message ||
      'providerOptions' in message)
  ) {
    return 'has-core-specific-parts';
  } else if (
    typeof message === 'object' &&
    message !== null &&
    'role' in message &&
    'content' in message &&
    typeof message.content === 'string' &&
    ['system', 'user', 'assistant', 'tool'].includes(message.role)
  ) {
    return 'message';
  }
  return 'other';
}

export function isUiMessage(message: CoreMessage | AiMessageType): message is AiMessageType {
  return detectSingleMessageCharacteristics(message) === `has-ui-specific-parts`;
}
export function isCoreMessage(message: CoreMessage | AiMessageType): message is CoreMessage {
  return [`has-core-specific-parts`, `message`].includes(detectSingleMessageCharacteristics(message));
}

/** Represents a validated SQL identifier (e.g., table or column name). */
type SqlIdentifier = string & { __brand: 'SqlIdentifier' };
/** Represents a validated dot-separated SQL field key. */
type FieldKey = string & { __brand: 'FieldKey' };

const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Parses and returns a valid SQL identifier (such as a table or column name).
 * The identifier must:
 *   - Start with a letter (a-z, A-Z) or underscore (_)
 *   - Contain only letters, numbers, or underscores
 *   - Be at most 63 characters long
 *
 * @param name - The identifier string to parse.
 * @param kind - Optional label for error messages (e.g., 'table name').
 * @returns The validated identifier as a branded type.
 * @throws {Error} If the identifier does not conform to SQL naming rules.
 *
 * @example
 * const id = parseSqlIdentifier('my_table'); // Ok
 * parseSqlIdentifier('123table'); // Throws error
 */
export function parseSqlIdentifier(name: string, kind = 'identifier'): SqlIdentifier {
  if (!SQL_IDENTIFIER_PATTERN.test(name) || name.length > 63) {
    throw new Error(
      `Invalid ${kind}: ${name}. Must start with a letter or underscore, contain only letters, numbers, or underscores, and be at most 63 characters long.`,
    );
  }
  return name as SqlIdentifier;
}

/**
 * Parses and returns a valid dot-separated SQL field key (e.g., 'user.profile.name').
 * Each segment must:
 *   - Start with a letter (a-z, A-Z) or underscore (_)
 *   - Contain only letters, numbers, or underscores
 *   - Be at most 63 characters long
 *
 * @param key - The dot-separated field key string to parse.
 * @returns The validated field key as a branded type.
 * @throws {Error} If any segment of the key is invalid.
 *
 * @example
 * const key = parseFieldKey('user_profile.name'); // Ok
 * parseFieldKey('user..name'); // Throws error
 * parseFieldKey('user.123name'); // Throws error
 */
export function parseFieldKey(key: string): FieldKey {
  if (!key) throw new Error('Field key cannot be empty');
  const segments = key.split('.');
  for (const segment of segments) {
    if (!SQL_IDENTIFIER_PATTERN.test(segment) || segment.length > 63) {
      throw new Error(`Invalid field key segment: ${segment} in ${key}`);
    }
  }
  return key as FieldKey;
}

/**
 * Removes specific keys from an object.
 * @param obj - The original object
 * @param keysToOmit - Keys to exclude from the returned object
 * @returns A new object with the specified keys removed
 */
export function omitKeys<T extends Record<string, any>>(obj: T, keysToOmit: string[]): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !keysToOmit.includes(key))) as Partial<T>;
}

/**
 * Selectively extracts specific fields from an object using dot notation.
 * Does not error if fields don't exist - simply omits them from the result.
 * @param obj - The source object to extract fields from
 * @param fields - Array of field paths (supports dot notation like 'output.text')
 * @returns New object containing only the specified fields
 */
export function selectFields(obj: any, fields: string[]): any {
  if (!obj || typeof obj !== 'object') {
    return obj;
  }

  const result: any = {};

  for (const field of fields) {
    const value = getNestedValue(obj, field);
    if (value !== undefined) {
      setNestedValue(result, field, value);
    }
  }

  return result;
}

/**
 * Gets a nested value from an object using dot notation
 * @param obj - Source object
 * @param path - Dot notation path (e.g., 'output.text')
 * @returns The value at the path, or undefined if not found
 */
export function getNestedValue(obj: any, path: string): any {
  return path.split('.').reduce((current, key) => {
    return current && typeof current === 'object' ? current[key] : undefined;
  }, obj);
}

/**
 * Sets a nested value in an object using dot notation
 * @param obj - Target object
 * @param path - Dot notation path (e.g., 'output.text')
 * @param value - Value to set
 */
export function setNestedValue(obj: any, path: string, value: any): void {
  const keys = path.split('.');
  const lastKey = keys.pop();
  if (!lastKey) return;

  // Validate every segment up-front so we never walk or assign through
  // a prototype-mutating key like "__proto__", "constructor", or "prototype".
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return;
    }
  }
  if (lastKey === '__proto__' || lastKey === 'constructor' || lastKey === 'prototype') {
    return;
  }

  let current = obj;
  for (const key of keys) {
    const existing = Object.prototype.hasOwnProperty.call(current, key) ? current[key] : undefined;
    if (existing === null || typeof existing !== 'object') {
      // Use a null-prototype object so intermediate containers cannot be
      // used as a prototype-pollution sink even if a sanitizer check is
      // bypassed upstream.
      const container = Object.create(null);
      Object.defineProperty(current, key, { value: container, writable: true, enumerable: true, configurable: true });
    }
    current = current[key];
  }

  Object.defineProperty(current, lastKey, { value, writable: true, enumerable: true, configurable: true });
}

export const removeUndefinedValues = (obj: Record<string, any>) => {
  return Object.fromEntries(Object.entries(obj).filter(([_, value]) => value !== undefined));
};
