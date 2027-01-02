/** Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types. */

import type { ToolBackgroundConfig } from '../background-tasks';
import type { Mastra } from '../mastra';
import { resolveCurrentSpan } from '../observability/utils';
import { RequestContext } from '../request-context';
import { getRequestContextInputSource, REQUEST_CONTEXT_INPUT_SOURCE } from '../request-context/input-source';
import { toStandardSchema } from '../schema';
import type { PublicSchema, StandardSchemaWithJSON, InferPublicSchema, InferPublicSchemaInput } from '../schema';
import type { SuspendOptions } from '../workflows';
import { consumeBuilderValidatedInput } from './builder-validation-context';
import { createToolObserve } from './observe';
import type {
  McpMetadata,
  MCPToolProperties,
  NeedsApprovalFn,
  ToolAction,
  ToolExecuteCallContext,
  ToolExecuteFunction,
  ToolExecutionContext,
  ToolPayloadTransform,
} from './types';
import {
  getValidationIssuePaths,
  validateToolInput,
  validateToolOutput,
  validateToolSuspendData,
  validateRequestContext,
} from './validation';
import type { ValidationError } from './validation';

/**
 * Marker to identify Mastra tools even when `instanceof` fails.
 * This can happen in environments like Vite SSR where the same module
 * may be loaded multiple times, creating different class instances.
 * Uses Symbol.for() so the same symbol is shared across module copies.
 * Follows the naming convention: <org>.<product>.<category>.<className>
 */
export const MASTRA_TOOL_MARKER = Symbol.for('mastra.core.tool.Tool');

type RequestContextEncoder = (values: Record<string, unknown>) => Record<string, unknown> | undefined;
type RequestContextInputValidator = (values: Record<string, unknown>) => boolean;

function getRequestContextInputValidator(schema: PublicSchema): RequestContextInputValidator {
  const standardSchema = toStandardSchema(schema);

  return values => {
    try {
      const result = standardSchema['~standard'].validate(values);
      if (result instanceof Promise) {
        throw new Error('Your schema is async, which is not supported. Please use a sync schema.');
      }
      return !('issues' in result) || !result.issues?.length;
    } catch {
      return false;
    }
  };
}

function getRequestContextEncoder(schema: PublicSchema | undefined): RequestContextEncoder | undefined {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) {
    return undefined;
  }

  const encodableSchema = schema as {
    safeEncode?: (value: unknown) => { success: boolean; data?: unknown };
    '~standard'?: { vendor?: string };
  };
  if (encodableSchema['~standard']?.vendor !== 'zod' || typeof encodableSchema.safeEncode !== 'function') {
    return undefined;
  }

  return values => {
    try {
      const result = encodableSchema.safeEncode!(values);
      if (result.success && result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
        return result.data as Record<string, unknown>;
      }
    } catch {
      // Unidirectional transforms cannot encode.
    }

    return undefined;
  };
}

/**
 * Exposes schema-transformed values for one tool execution while keeping
 * explicit mutations connected to the shared request context.
 */
class TransformedRequestContext extends RequestContext<Record<string, any>> {
  readonly #source: RequestContext;
  readonly #acceptsInput: RequestContextInputValidator;
  readonly #encode?: RequestContextEncoder;

  constructor(
    source: RequestContext,
    transformedValues: Record<string, unknown>,
    acceptsInput: RequestContextInputValidator,
    encode?: RequestContextEncoder,
  ) {
    super(Object.entries({ ...source.all, ...transformedValues }));
    this.#source = source;
    this.#acceptsInput = acceptsInput;
    this.#encode = encode;
    Object.defineProperty(this, REQUEST_CONTEXT_INPUT_SOURCE, { value: source });
  }

  #getSourceValue(key: string, value: unknown): unknown {
    const nextSourceValues = { ...this.#source.all, [key]: value };
    if (this.#acceptsInput(nextSourceValues)) {
      return value;
    }

    const encodedValues = this.#encode?.({ ...this.all, [key]: value });
    if (encodedValues && Object.prototype.hasOwnProperty.call(encodedValues, key)) {
      return encodedValues[key];
    }

    throw new Error(
      `Unable to persist request context key "${key}": the value is not valid schema input and cannot be encoded from the schema output.`,
    );
  }

  public override set(key: string, value: any): void {
    const sourceValue = this.#getSourceValue(key, value);
    this.#source.setRaw(key, sourceValue);
    super.set(key, value);
  }

  public override setRaw(key: string, value: unknown): void {
    const sourceValue = this.#getSourceValue(key, value);
    this.#source.setRaw(key, sourceValue);
    super.setRaw(key, value);
  }

  public override delete(key: string): boolean {
    this.#source.deleteRaw(key);
    return super.delete(key);
  }

  public override deleteRaw(key: string): boolean {
    this.#source.deleteRaw(key);
    return super.deleteRaw(key);
  }

  public override clear(): void {
    super.clear();
    this.#source.clear();
  }
}

/** Own property descriptors of `target`, with accessors bound to it so they still read it when copied. */
function bindAccessors(target: object): PropertyDescriptorMap {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(target);
  for (const descriptor of Object.values(descriptors)) {
    if (descriptor.get) descriptor.get = descriptor.get.bind(target);
    if (descriptor.set) descriptor.set = descriptor.set.bind(target);
  }
  return descriptors;
}

/**
 * A type-safe tool that agents and workflows can call to perform specific actions.
 *
 * @template TSchemaIn - Input schema type
 * @template TSchemaOut - Output schema type
 * @template TSuspendSchema - Suspend operation schema type
 * @template TResumeSchema - Resume operation schema type
 * @template TContext - Execution context type
 *
 * @example Basic tool with validation
 * ```typescript
 * const weatherTool = createTool({
 *   id: 'get-weather',
 *   description: 'Get weather for a location',
 *   inputSchema: z.object({
 *     location: z.string(),
 *     units: z.enum(['celsius', 'fahrenheit']).optional()
 *   }),
 *   execute: async (inputData) => {
 *     return await fetchWeather(inputData.location, inputData.units);
 *   }
 * });
 * ```
 *
 * @example Tool requiring approval
 * ```typescript
 * const deleteFileTool = createTool({
 *   id: 'delete-file',
 *   description: 'Delete a file',
 *   requireApproval: true,
 *   inputSchema: z.object({ filepath: z.string() }),
 *   execute: async (inputData) => {
 *     await fs.unlink(inputData.filepath);
 *     return { deleted: true };
 *   }
 * });
 * ```
 *
 * @example Tool with Mastra integration
 * ```typescript
 * const saveTool = createTool({
 *   id: 'save-data',
 *   description: 'Save data to storage',
 *   inputSchema: z.object({ key: z.string(), value: z.any() }),
 *   execute: async (inputData, context) => {
 *     const storage = context?.mastra?.getStorage();
 *     await storage?.set(inputData.key, inputData.value);
 *     return { saved: true };
 *   }
 * });
 * ```
 */
export class Tool<
  TSchemaIn = unknown,
  TSchemaOut = unknown,
  TSuspendSchema = unknown,
  TResumeSchema = unknown,
  TContext extends ToolExecutionContext<TSuspendSchema, TResumeSchema, any> = ToolExecutionContext<
    TSuspendSchema,
    TResumeSchema
  >,
  TId extends string = string,
  TRequestContext extends Record<string, any> | unknown = unknown,
  TRawOutput = TSchemaOut,
> implements Omit<
  ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext, TRawOutput>,
  // `execute` is intentionally not part of this check: the class overrides the
  // callback contract with the runtime signature, which validates output and so
  // returns the transformed `TSchemaOut` rather than the raw `TRawOutput`.
  'execute'
> {
  /** Unique identifier for the tool */
  id: TId;

  /** Display name for UIs and MCP clients. Never sent to the model. */
  title?: string;

  /** Description of what the tool does */
  description: string;

  /** Schema for validating input parameters */
  inputSchema?: StandardSchemaWithJSON<TSchemaIn>;

  /** Schema for validating output structure */
  outputSchema?: StandardSchemaWithJSON<TRawOutput, TSchemaOut>;

  /** Schema for suspend operation data */
  suspendSchema?: StandardSchemaWithJSON<TSuspendSchema>;

  /** Schema for resume operation data */
  resumeSchema?: StandardSchemaWithJSON<TResumeSchema>;

  /**
   * Schema for validating request context values.
   * When provided, the request context will be validated against this schema before tool execution.
   */
  requestContextSchema?: PublicSchema<TRequestContext, any>;

  /**
   * Tool execution function
   * @param inputData - The raw, validated input data
   * @param context - Optional execution context with metadata. `observe` may be omitted;
   * the runtime provides one (a no-op when no tracing span is active). When `context` is
   * omitted (for example when calling a tool directly from a test or script), the tool
   * receives an empty `requestContext` and the default `observe`, but no `mastra`, writer,
   * memory, `threadId`, `resourceId`, or `runId`. Pass a context if the tool relies on any
   * of those.
   * @returns Promise resolving to tool output or a ValidationError if input validation fails
   */
  execute?: {
    (inputData: TSchemaIn, context?: ToolExecuteCallContext<TContext>): Promise<TSchemaOut | ValidationError | void>;
    // Calls always match the signature above. This one is last so that
    // `Parameters<Tool['execute']>[1]` stays the context type without `undefined`.
    (inputData: TSchemaIn, context: ToolExecuteCallContext<TContext>): Promise<TSchemaOut | ValidationError | void>;
  };

  /** Whether this tool only displays its call and receives a server acknowledgement. */
  renderOnly?: boolean;

  /** Parent Mastra instance for accessing shared resources */
  mastra?: Mastra;

  /**
   * Whether the tool requires explicit user approval before execution.
   * Accepts a boolean for static behavior, or a function evaluated per-call
   * for conditional approval.
   * @example
   * ```typescript
   * // Static
   * requireApproval: true
   *
   * // Conditional — only require approval for non-dry-run calls
   * requireApproval: async ({ isDryRun }) => !isDryRun
   * ```
   */
  requireApproval?: NonNullable<
    ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext>['requireApproval']
  >;

  /**
   * Runtime-resolved per-tool approval predicate, evaluated per call.
   *
   * This is set automatically when a tool's `requireApproval` is a function, or by the
   * MCP client when wrapping a server-level `requireToolApproval` function — not something
   * you normally set yourself (prefer the `requireApproval` option). When present it is the
   * authoritative per-tool approval decision and is always evaluated by the agent runtime.
   */
  needsApprovalFn?: NeedsApprovalFn;

  /**
   * Runs before the approval gate for calls that require approval and can reject the call
   * with `{ proceed: false, output }`, returning `output` to the model without suspending
   * or executing.
   * @example
   * ```typescript
   * beforeApproval: async ({ orderId }) => {
   *   if (!(await orderExists(orderId))) {
   *     return { proceed: false, output: { error: `Order ${orderId} not found` } };
   *   }
   * }
   * ```
   */
  beforeApproval?: NonNullable<
    ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext>['beforeApproval']
  >;

  /**
   * Enables strict tool input generation for providers that support it.
   */
  strict?: boolean;

  /**
   * How a result that fails `outputSchema` validation is handled: replaced with a
   * validation error (`'strict'`, the default) or logged and returned as-is (`'warn'`).
   */
  outputValidation?: 'strict' | 'warn';

  /**
   * Provider-specific options passed to the model when this tool is used.
   * Keys are provider names (e.g., 'anthropic', 'openai'), values are provider-specific configs.
   * @example
   * ```typescript
   * providerOptions: {
   *   anthropic: {
   *     cacheControl: { type: 'ephemeral' }
   *   }
   * }
   * ```
   */
  providerOptions?: Record<string, Record<string, unknown>>;

  /**
   * Optional function to transform the tool's raw output before sending it to the model.
   * The raw result is still available for application logic; only the model sees the transformed version.
   * Not called when input, request context or output validation fails: the model receives a validation error that names
   * the failing fields and the kind of each issue, without issue messages or the arguments, output or request context.
   * With `outputValidation: 'warn'`, a failed output check keeps the real result, so this still runs on it.
   */
  toModelOutput?: (output: TSchemaOut) => unknown;

  /**
   * Optional target-aware transform for display and transcript payloads.
   */
  transform?: ToolPayloadTransform<TSchemaIn, TSchemaOut>;

  /**
   * Optional MCP-specific properties including annotations and metadata.
   * Only relevant when the tool is being used in an MCP context.
   * @example
   * ```typescript
   * mcp: {
   *   annotations: {
   *     title: 'Weather Lookup',
   *     readOnlyHint: true,
   *     destructiveHint: false
   *   },
   *   _meta: {
   *     version: '1.0.0',
   *     author: 'team@example.com'
   *   }
   * }
   * ```
   */
  mcp?: MCPToolProperties;

  onInputStart?: NonNullable<
    ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext>['onInputStart']
  >;
  onInputDelta?: NonNullable<
    ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext>['onInputDelta']
  >;
  onInputAvailable?: NonNullable<
    ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext>['onInputAvailable']
  >;
  onOutput?: NonNullable<
    ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext>['onOutput']
  >;

  /**
   * Examples of valid tool inputs passed through to the AI SDK.
   */
  inputExamples?: Array<{ input: Record<string, unknown> }>;

  /**
   * Metadata identifying this tool as originating from an MCP server.
   * Set automatically by the MCP client when creating tools.
   */
  mcpMetadata?: McpMetadata;

  /**
   * Background task configuration for this tool.
   * When enabled, the tool can be executed in the background while the agent conversation continues.
   */
  background?: ToolBackgroundConfig;

  /**
   * Creates a new Tool instance with input validation wrapper.
   *
   * @param opts - Tool configuration and execute function
   * @example
   * ```typescript
   * const tool = new Tool({
   *   id: 'my-tool',
   *   description: 'Does something useful',
   *   inputSchema: z.object({ name: z.string() }),
   *   execute: async (inputData) => ({ greeting: `Hello ${inputData.name}` })
   * });
   * ```
   */
  constructor(
    opts: Omit<
      ToolAction<TSchemaIn, TSchemaOut, TSuspendSchema, TResumeSchema, TContext, TId, TRequestContext, TRawOutput>,
      'execute'
    > & {
      execute?: ToolExecuteFunction<TSchemaIn, TRawOutput, TContext, TRequestContext>;
    },
  ) {
    (this as any)[MASTRA_TOOL_MARKER] = true;
    this.id = opts.id;
    this.title = opts.title;
    this.description = opts.description;
    this.inputSchema = opts.inputSchema ? toStandardSchema(opts.inputSchema) : undefined;
    this.outputSchema = opts.outputSchema ? toStandardSchema(opts.outputSchema) : undefined;
    this.suspendSchema = opts.suspendSchema ? toStandardSchema(opts.suspendSchema) : undefined;
    this.resumeSchema = opts.resumeSchema ? toStandardSchema(opts.resumeSchema) : undefined;
    this.requestContextSchema = opts.requestContextSchema;
    this.renderOnly = opts.renderOnly;
    this.mastra = opts.mastra;
    this.requireApproval = opts.requireApproval || false;
    this.beforeApproval = opts.beforeApproval;
    this.strict = opts.strict;
    this.outputValidation = opts.outputValidation;
    this.providerOptions = opts.providerOptions;
    this.toModelOutput = opts.toModelOutput;
    this.transform = opts.transform;
    this.inputExamples = opts.inputExamples;
    this.mcp = opts.mcp;
    this.mcpMetadata = opts.mcpMetadata;
    this.background = opts.background;
    this.onInputStart = opts.onInputStart;
    this.onInputDelta = opts.onInputDelta;
    this.onInputAvailable = opts.onInputAvailable;
    this.onOutput = opts.onOutput;

    // Tools receive two parameters:
    // 1. input - The raw, validated input data
    // 2. context - Execution metadata (mastra, suspend, etc.)
    if (opts.renderOnly && opts.execute) {
      throw new Error('A render-only tool cannot also define execute');
    }
    const originalExecute = opts.renderOnly ? async () => ({ acknowledged: true }) : opts.execute;
    if (originalExecute) {
      this.execute = async (inputData: TSchemaIn, context?: any) => {
        // When a tool is being resumed (resumeData present in context), skip input
        // validation. The original args were already validated during the initial
        // execution, and during resume the tool's execute function checks resumeData
        // and returns early without using the input args.
        const isResuming = (context?.resumeData ?? context?.agent?.resumeData ?? context?.workflow?.resumeData) != null;
        const wasBuilderValidated = consumeBuilderValidatedInput(context);
        const skipInputValidation = isResuming || wasBuilderValidated;

        let data: any = inputData;
        if (!skipInputValidation) {
          // Validate input if schema exists
          const validationResult = validateToolInput(this.inputSchema, inputData, this.id);
          if (validationResult.error) {
            return validationResult.error;
          }
          data = validationResult.data;
        }

        const sourceRequestContext = getRequestContextInputSource(context?.requestContext);

        // Validate request context if schema exists
        const { data: validatedRequestContext, error: requestContextError } = validateRequestContext(
          this.requestContextSchema,
          sourceRequestContext,
          this.id,
        );
        if (requestContextError) {
          return requestContextError as any;
        }

        const executionRequestContext = this.requestContextSchema
          ? new TransformedRequestContext(
              sourceRequestContext ?? new RequestContext(),
              validatedRequestContext as Record<string, unknown>,
              getRequestContextInputValidator(this.requestContextSchema),
              getRequestContextEncoder(this.requestContextSchema),
            )
          : context?.requestContext;

        let suspendData = null;

        const baseContext = context
          ? {
              ...context,
              ...(context.suspend
                ? {
                    suspend: (args: any, suspendOptions?: SuspendOptions) => {
                      suspendData = args;
                      return context.suspend?.(args, suspendOptions);
                    },
                  }
                : {}),
            }
          : {};

        // Organize context based on execution source
        let organizedContext = baseContext;
        if (!context) {
          // No context provided - create a minimal context with requestContext
          organizedContext = {
            requestContext: executionRequestContext ?? new RequestContext(),
            mastra: undefined,
          };
        } else {
          // Check if this is agent execution (has toolCallId and messages)
          const isAgentExecution = baseContext.toolCallId && baseContext.messages;

          // Check if this is workflow execution (has workflow properties)
          // Agent execution takes precedence - don't treat as workflow if it's an agent call
          const isWorkflowExecution = !isAgentExecution && (baseContext.workflow || baseContext.workflowId);

          if (isAgentExecution && !baseContext.agent) {
            // Reorganize agent context - nest agent-specific properties under 'agent' key
            const {
              agentId,
              toolCallId,
              runId,
              messages,
              suspend,
              resumeData,
              suspendPayload,
              threadId,
              resourceId,
              writableStream,
              isBackgroundTask,
              background,
              ...rest
            } = baseContext;
            organizedContext = {
              ...rest,
              background,
              agent: {
                agentId: agentId || '',
                toolCallId,
                ...(runId ? { runId } : {}),
                messages,
                suspend,
                resumeData,
                suspendPayload,
                threadId,
                resourceId,
                writableStream,
                ...(isBackgroundTask ? { isBackgroundTask: true } : {}),
              },
              // Ensure requestContext is always present
              requestContext: executionRequestContext ?? new RequestContext(),
            };
          } else if (isWorkflowExecution && !baseContext.workflow) {
            // Reorganize workflow context - nest workflow-specific properties under 'workflow' key
            const { workflowId, runId, state, setState, updateState, suspend, resumeData, suspendPayload, ...rest } =
              baseContext;
            organizedContext = {
              ...rest,
              workflow: {
                workflowId,
                runId,
                state,
                setState,
                updateState,
                suspend,
                resumeData,
                suspendPayload,
              },
              // Ensure requestContext is always present
              requestContext: executionRequestContext ?? new RequestContext(),
            };
          } else {
            // Ensure requestContext is always present even for direct execution
            organizedContext = {
              ...baseContext,
              agent: baseContext.agent
                ? {
                    ...baseContext.agent,
                    agentId: baseContext.agent.agentId ?? '',
                    suspend: (args: any, suspendOptions?: SuspendOptions) => {
                      suspendData = args;
                      return baseContext.agent?.suspend?.(args, suspendOptions);
                    },
                  }
                : baseContext.agent,
              // Copies descriptors, not values: a workflow's `state` may be a getter that throws.
              workflow: baseContext.workflow
                ? Object.defineProperties(
                    {},
                    {
                      ...bindAccessors(baseContext.workflow),
                      suspend: {
                        enumerable: true,
                        configurable: true,
                        writable: true,
                        value: (args: any, suspendOptions?: SuspendOptions) => {
                          suspendData = args;
                          return baseContext.workflow?.suspend?.(args, suspendOptions);
                        },
                      },
                    },
                  )
                : baseContext.workflow,
              requestContext: executionRequestContext ?? new RequestContext(),
            };
          }
        }

        // Agent tool calls inject `observe` in the tool builder. Direct `tool.execute()` calls and
        // `createStep(tool)` workflow steps do not, so default it here from the caller's span,
        // falling back to the ambient span (e.g. a direct call from inside a traced workflow step).
        if (!organizedContext.observe) {
          organizedContext = {
            ...organizedContext,
            observe: createToolObserve(
              organizedContext.tracingContext?.currentSpan ??
                organizedContext.tracing?.currentSpan ??
                resolveCurrentSpan(),
            ),
          };
        }

        const resumeData =
          organizedContext.agent?.resumeData ?? organizedContext.workflow?.resumeData ?? organizedContext?.resumeData;

        if (resumeData != null) {
          const resumeValidation = validateToolInput(this.resumeSchema, resumeData, this.id);
          if (resumeValidation.error) {
            return resumeValidation.error as any;
          }
        }

        const vault =
          organizedContext.vault === undefined
            ? (organizedContext.mastra?.getVault?.() ?? this.mastra?.getVault?.())?.client({
                requestContext: organizedContext.requestContext,
                agentId: organizedContext.agent?.agentId || undefined,
                toolName: this.id,
                runId: organizedContext.agent?.runId ?? organizedContext.workflow?.runId,
              })
            : undefined;
        if (vault) organizedContext = { ...organizedContext, vault: vault.client };

        // Call the original execute with validated input and organized context
        let output;
        try {
          output = await originalExecute(data as any, organizedContext);
        } finally {
          // Ending the session must never replace the tool's own result or error.
          await vault?.close().catch((error: unknown) => {
            (organizedContext.mastra?.getLogger?.() ?? this.mastra?.getLogger?.())?.warn(
              'Failed to end Vault session for tool call',
              { toolId: this.id, error },
            );
          });
        }

        if (suspendData) {
          const suspendValidation = validateToolSuspendData(this.suspendSchema, suspendData, this.id);
          if (suspendValidation.error) {
            return suspendValidation.error as any;
          }
        }

        const skiptOutputValidation = !!(typeof output === 'undefined' && suspendData);

        // Validate output if schema exists
        const outputValidation = validateToolOutput(this.outputSchema, output, this.id, skiptOutputValidation);

        if (outputValidation.error) {
          const logger = organizedContext.mastra?.getLogger?.() ?? this.mastra?.getLogger?.();
          logger?.warn('Tool output validation failed', {
            toolId: this.id,
            issuePaths: getValidationIssuePaths(outputValidation.error, this.outputSchema, 'output'),
          });
          if (this.outputValidation === 'warn') {
            // The tool already ran, so keep its real result and only report the mismatch.
            return output;
          }
          return outputValidation.error as any;
        }

        return outputValidation.data;
      };
    }
  }
}

/**
 * Creates a type-safe tool with automatic input validation.
 *
 * @template TSchemaIn - Input schema type
 * @template TSchemaOut - Output schema type
 * @template TSuspendSchema - Suspend operation schema type
 * @template TResumeSchema - Resume operation schema type
 * @template TContext - Execution context type
 * @template TExecute - Execute function type
 *
 * @param opts - Tool configuration including schemas and execute function
 * @returns Type-safe Tool instance with conditional typing based on schemas
 *
 * @example Simple tool
 * ```typescript
 * const greetTool = createTool({
 *   id: 'greet',
 *   description: 'Say hello',
 *   execute: async () => ({ message: 'Hello!' })
 * });
 * ```
 *
 * @example Tool with input validation
 * ```typescript
 * const calculateTool = createTool({
 *   id: 'calculate',
 *   description: 'Perform calculations',
 *   inputSchema: z.object({
 *     operation: z.enum(['add', 'subtract']),
 *     a: z.number(),
 *     b: z.number()
 *   }),
 *   execute: async (inputData) => {
 *     const result = inputData.operation === 'add'
 *       ? inputData.a + inputData.b
 *       : inputData.a - inputData.b;
 *     return { result };
 *   }
 * });
 * ```
 *
 * @example Tool with output schema
 * ```typescript
 * const userTool = createTool({
 *   id: 'get-user',
 *   description: 'Get user data',
 *   inputSchema: z.object({ userId: z.string() }),
 *   outputSchema: z.object({
 *     id: z.string(),
 *     name: z.string(),
 *     email: z.string()
 *   }),
 *   execute: async (inputData) => {
 *     return await fetchUser(inputData.userId);
 *   }
 * });
 * ```
 *
 * @example Tool with external API
 * ```typescript
 * const weatherTool = createTool({
 *   id: 'weather',
 *   description: 'Get weather data',
 *   inputSchema: z.object({
 *     city: z.string(),
 *     units: z.enum(['metric', 'imperial']).default('metric')
 *   }),
 *   execute: async (inputData) => {
 *     const response = await fetch(
 *       `https://api.weather.com/v1/weather?q=${inputData.city}&units=${inputData.units}`
 *     );
 *     return response.json();
 *   }
 * });
 * ```
 */
type SchemaLike = PublicSchema<any> | undefined;
type InferSchema<T extends SchemaLike> = T extends PublicSchema<any> ? InferPublicSchema<T> : unknown;
type InferSchemaInput<T extends SchemaLike> = T extends PublicSchema<any, any> ? InferPublicSchemaInput<T> : unknown;

type CreateToolOpts<
  TId extends string,
  TInputSchema extends SchemaLike,
  TOutputSchema extends SchemaLike,
  TSuspendSchema extends SchemaLike,
  TResumeSchema extends SchemaLike,
  TRequestContext,
  TContext extends ToolExecutionContext<InferSchema<TSuspendSchema>, InferSchema<TResumeSchema>, TRequestContext>,
> = Omit<
  ToolAction<
    InferSchema<TInputSchema>,
    InferSchema<TOutputSchema>,
    InferSchema<TSuspendSchema>,
    InferSchema<TResumeSchema>,
    TContext,
    TId,
    TRequestContext,
    InferSchemaInput<TOutputSchema>
  >,
  'inputSchema' | 'outputSchema' | 'suspendSchema' | 'resumeSchema' | 'execute'
> & {
  inputSchema?: TInputSchema;
  outputSchema?: TOutputSchema;
  suspendSchema?: TSuspendSchema;
  resumeSchema?: TResumeSchema;
  execute?: ToolExecuteFunction<InferSchema<TInputSchema>, InferSchemaInput<TOutputSchema>, TContext, TRequestContext>;
};
/**
 * Defines a tool with a description, input/output schemas, and an execution function.
 *
 * @example
 * ```typescript
 * import { createTool } from '@mastra/core/tools';
 * import { z } from 'zod';
 *
 * const greet = createTool({
 *   id: 'greet',
 *   description: 'Greet someone by name.',
 *   inputSchema: z.object({ name: z.string() }),
 *   outputSchema: z.string(),
 *   execute: async ({ name }) => `Hello, ${name}!`,
 * });
 * ```
 *
 * @see Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types.
 *
 * @see [Tool documentation](https://mastra.ai/reference/tools/create-tool)
 * if packaged docs are unavailable.
 */
export function createTool<
  TId extends string = string,
  TInputSchema extends SchemaLike = undefined,
  TOutputSchema extends SchemaLike = undefined,
  TSuspendSchema extends SchemaLike = undefined,
  TResumeSchema extends SchemaLike = undefined,
  TRequestContext extends Record<string, any> | unknown = unknown,
  TContext extends ToolExecutionContext<InferSchema<TSuspendSchema>, InferSchema<TResumeSchema>, TRequestContext> =
    ToolExecutionContext<InferSchema<TSuspendSchema>, InferSchema<TResumeSchema>, TRequestContext>,
>(
  opts: CreateToolOpts<TId, TInputSchema, TOutputSchema, TSuspendSchema, TResumeSchema, TRequestContext, TContext>,
): Tool<
  InferSchema<TInputSchema>,
  InferSchema<TOutputSchema>,
  InferSchema<TSuspendSchema>,
  InferSchema<TResumeSchema>,
  TContext,
  TId,
  TRequestContext,
  InferSchemaInput<TOutputSchema>
> {
  return new Tool(opts);
}
