import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import type { Stream } from 'node:stream';
import type { ToolBackgroundConfig } from '@mastra/core/background-tasks';
import { MastraBase } from '@mastra/core/base';
import type { RequestContext } from '@mastra/core/di';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { AnySpan, TracingContext } from '@mastra/core/observability';
import { createTool, getValidationIssuePaths, validateToolOutput } from '@mastra/core/tools';
import type { NeedsApprovalFn, Tool } from '@mastra/core/tools';
import { toStandardSchema } from '@mastra/schema-compat';
import type { JSONSchema7, StandardSchemaWithJSON } from '@mastra/schema-compat';
import {
  Client,
  LOG_LEVEL_META_KEY,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  DEFAULT_REQUEST_TIMEOUT_MSEC,
} from '@modelcontextprotocol/client';
import type {
  Transport,
  CallToolResult,
  CompleteRequestParams,
  CompleteResult,
  GetPromptResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  LoggingLevel,
  McpSubscription,
  ReadResourceResult,
  ClientCapabilities,
  JSONObject,
  PriorDiscovery,
  SubscriptionFilter,
  VersionNegotiationMode,
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
  Progress,
} from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { z } from 'zod/v4';
import {
  EVENTS_METHODS,
  ListEventsResultSchema,
  PollEventsResultSchema,
  StreamEventsResultSchema,
  SubscribeEventsResultSchema,
  UnsubscribeEventsResultSchema,
  getEventsCapability,
} from '../shared/events';
import type {
  EventsCapability,
  ListEventsResult,
  PollEventsRequestParams,
  PollEventsResult,
  SubscribeEventsRequestParams,
  SubscribeEventsResult,
  UnsubscribeEventsRequestParams,
} from '../shared/events';
import { JSON_SCHEMA_2020_12, jsonSchemaComplexity, toJsonSchema2020 } from '../shared/json-schema-dialect';
import { getMastraToolStrictMeta } from '../shared/mastra-tool-meta';
import { UnauthorizedError } from '../shared/oauth-types';
import { DEFAULT_TASK_TTL_MS, taskKeyOf, tasksCapabilityEntry } from '../shared/tasks';
import type { MCPTask, MCPTaskInputResponses } from '../shared/tasks';
import { takeServerTraceContext, traceContextFromSpan, traceContextToMeta } from '../shared/trace-context';
import { EventClientActions } from './actions/events';
import { ProgressClientActions } from './actions/progress';
import { PromptClientActions } from './actions/prompt';
import { ResourceClientActions } from './actions/resource';
import {
  isHttpRequestRefusal,
  isReconnectableMCPError,
  isRecoverableTaskPollError,
  isUnsentRequestError,
} from './error-utils';
import type { DeliveryDriver } from './events/mode';
import { EventStreamRouter } from './events/stream-router';
import { EventSubscription } from './events/subscription';
import type { EventsPort, EventsWebhookSetup, MCPEventSubscribeOptions, MCPEventSubscription } from './events/types';
import { getInputSchemaError, loadInputSchemaMetaValidator } from './input-schema-meta-schema';
import { registerProcessHook } from './process-hooks';
import { interceptTaskResults, takeTaskHandle } from './tasks/intercept';
import { resolveTasksOptions } from './tasks/options';
import { TaskRequester } from './tasks/requester';
import { MCP_INPUT_REQUEST_SUSPEND_TYPE, readInputRequestResume } from './tasks/suspend';
import type { ToolSuspendHost } from './tasks/suspend';
import { TaskWaitError, waitForTask } from './tasks/wait';
import type { MCPInputRequiredTask, MCPTerminalTask } from './tasks/wait';
import { MCP_CLIENT_PROTOCOL_VERSION } from './types';
import type {
  FetchLike,
  LogHandler,
  ProgressHandler,
  MastraMCPServerDefinition,
  InternalMastraMCPClientOptions,
  MCPClientCapabilities,
  MCPClientProtocolVersion,
  MCPClientTasksOptions,
  MCPServerImplementation,
  MCPTaskProgress,
  RequireToolApproval,
  SerializableMCPToolDefinition,
} from './types';
import { assertHostAllowed, fetchFollowingAllowedRedirects, wrapFetchWithHostPolicy } from './url-policy';

// Re-export types for convenience
export type {
  LoggingLevel,
  LogMessage,
  LogHandler,
  ProgressHandler,
  MastraFetchLike,
  MastraMCPServerDefinition,
  MCPClientCapabilities,
  MCPClientProtocolVersion,
  MCPInputRequest,
  MCPInputRequestHandler,
  InternalMastraMCPClientOptions,
  RequireToolApproval,
  RequireToolApprovalFn,
  RequireToolApprovalContext,
  SerializableMCPToolDefinition,
} from './types';

/** A single entry from the MCP `tools/list` response. */
type MCPToolListEntry = Awaited<ReturnType<Client['listTools']>>['tools'][0];

const DEFAULT_SERVER_CONNECT_TIMEOUT_MSEC = 3000;

/**
 * Total ceiling for a progress-tracked tool call when the caller does not set
 * `progressTracking.maxDuration`. It is never shorter than the per-request timeout, so enabling
 * progress tracking cannot make a call time out sooner than it does today.
 */
const DEFAULT_PROGRESS_MAX_DURATION_MSEC = 5 * 60_000;

/** Largest delay `setTimeout` accepts; a bigger deadline would fire immediately. */
const MAX_TIMER_MSEC = 2_147_483_647;

/** The total deadline of a progress-tracked tool call; it pauses while input rounds are answered. */
type TrackedDeadline = {
  signal: AbortSignal;
  /** Stops the clock until the returned function is called. */
  pause: () => () => void;
  dispose: () => void;
};

function resolveProgressMaxDuration(configured: number | undefined, timeout: number): number {
  if (configured === undefined) {
    return Math.min(MAX_TIMER_MSEC, Math.max(DEFAULT_PROGRESS_MAX_DURATION_MSEC, timeout));
  }
  if (!Number.isInteger(configured) || configured <= 0 || configured > MAX_TIMER_MSEC) {
    throw new Error(
      `progressTracking.maxDuration must be a positive integer no greater than ${MAX_TIMER_MSEC}, got ${String(configured)}`,
    );
  }
  return configured;
}

/** MCP Apps extension id, advertised by default so servers know we can render UI resources. */
const UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

/**
 * Builds the SDK `extensions` capability from a server's configured extensions.
 *
 * `false`, `null` and `undefined` are opt-out sentinels: they drop the extension (including the
 * MCP Apps extension Mastra advertises by default) rather than being sent, since the SDK only
 * accepts JSON objects. Any other value passes through untouched, so a caller can customise an
 * extension's settings. A configured entry always wins over the default `{}`.
 */
function resolveExtensions(
  configured: MCPClientCapabilities['extensions'] | undefined,
  taskOptions: MCPClientTasksOptions | undefined,
): Record<string, JSONObject> {
  const extensions: Record<string, JSONObject> = {};
  for (const [id, value] of Object.entries(configured ?? {})) {
    if (value !== undefined && value !== null && value !== false) extensions[id] = value;
  }
  // Advertise MCP Apps support unless the caller opted out of it above.
  if (configured?.[UI_EXTENSION_ID] === undefined) extensions[UI_EXTENSION_ID] = {};
  if (taskOptions) Object.assign(extensions, tasksCapabilityEntry());
  return extensions;
}

const SUPPORTED_DIALECTS = new Set([
  JSON_SCHEMA_2020_12,
  `${JSON_SCHEMA_2020_12}#`,
  'http://json-schema.org/draft-07/schema',
  'http://json-schema.org/draft-07/schema#',
]);

/**
 * MCP 2026-07-28 schemas default to JSON Schema 2020-12 when they declare no dialect.
 * 2019-09 schemas (e.g. from zod v3 servers) are converted to 2020-12 when that can be done
 * faithfully, so tool calls are not rejected before they run.
 */
function withDefaultDialect(schema: JSONSchema7): JSONSchema7 {
  if (!schema.$schema) return { ...schema, $schema: JSON_SCHEMA_2020_12 };
  if (SUPPORTED_DIALECTS.has(schema.$schema)) return schema;
  return toJsonSchema2020(schema) ?? schema;
}
const DEFAULT_INSTRUCTIONS_MAX_LENGTH = 512;
const DEFAULT_SERVER_LOG_LEVEL: LoggingLevel = 'info';

/**
 * OAuth authorization state of an MCP server connection.
 *
 * - `needs-auth`: the server rejected the connection with a 401 and interactive
 *   authorization is required (see MCPClient.authenticate)
 * - `authorized`: the server accepted the configured authProvider's credentials
 *
 * Servers without an authProvider never carry an auth state.
 */
export type MCPServerAuthState = 'needs-auth' | 'authorized';

const DATADOG_TRACER_TEST_SYMBOL = Symbol.for('mastra.mcp.dd-trace-test-tracer');

type DatadogScopeLike = {
  activate<T>(span: unknown, callback: () => T): T;
};

type DatadogTracerLike = {
  scope?: () => DatadogScopeLike;
  default?: {
    scope?: () => DatadogScopeLike;
  };
};

const PERSISTENT_REQUEST_METHODS = ['subscriptions/listen', EVENTS_METHODS.stream];

/**
 * 2026-07-28 Streamable HTTP has no standalone GET stream; the long-lived requests are the
 * `subscriptions/listen` POST and each MCP Events `events/stream` POST, whose responses stay
 * open for the life of the subscription and must not hold the caller's active Datadog span
 * open with them.
 */
function shouldDetachPersistentTransportRequest(init?: RequestInit): boolean {
  const body = init?.body;
  if (typeof body !== 'string' || !PERSISTENT_REQUEST_METHODS.some(method => body.includes(method))) return false;
  try {
    const message: unknown = JSON.parse(body);
    return (
      typeof message === 'object' &&
      message !== null &&
      'method' in message &&
      typeof message.method === 'string' &&
      PERSISTENT_REQUEST_METHODS.includes(message.method)
    );
  } catch {
    return false;
  }
}

/** Whether a request body is a single JSON-RPC response: the client's reply to a server request. */
function isJsonRpcResponseBody(body: RequestInit['body']): boolean {
  if (typeof body !== 'string') return false;
  try {
    const message: unknown = JSON.parse(body);
    return (
      typeof message === 'object' &&
      message !== null &&
      !Array.isArray(message) &&
      !('method' in message) &&
      'id' in message &&
      ('result' in message || 'error' in message)
    );
  } catch {
    return false;
  }
}

const TASK_WAIT_ERROR_IDS = {
  timeout: 'MCP_CLIENT_TOOL_TASK_TIMEOUT',
  expired: 'MCP_CLIENT_TOOL_TASK_EXPIRED',
  input_unhandled: 'MCP_CLIENT_TOOL_TASK_INPUT_UNHANDLED',
  input_unsupported: 'MCP_CLIENT_TOOL_TASK_INPUT_UNSUPPORTED',
  unreachable: 'MCP_CLIENT_TOOL_TASK_POLL_FAILED',
} as const satisfies Record<TaskWaitError['reason'], Uppercase<string>>;

/**
 * Reports the JSON-RPC id of each `events/stream` request as it goes out on `transport`. The
 * server identifies a push stream by that id, and the SDK doesn't return it to the caller.
 */
function observeEventStreamRequests(transport: Transport, onSent: (id: string) => void): void {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if ('method' in message && message.method === EVENTS_METHODS.stream && 'id' in message) {
      onSent(String(message.id));
    }
    return send(message, options);
  };
}

/**
 * Extract a human-readable error message from a failed CallToolResult's `content`.
 * Joins the text of all `text` content blocks, falling back to a generic message
 * when the server returned no text (e.g. only image/resource content).
 */
function extractToolErrorText(content: unknown): string {
  const fallback = 'MCP tool execution failed';
  if (!Array.isArray(content)) return fallback;
  const text = extractModelTextFromToolContent(content);
  return text || fallback;
}

/**
 * Extract LLM-facing text from a successful CallToolResult's `content` blocks.
 * Per MCP spec, `content` is the human/model-readable channel; `structuredContent`
 * is for client/UI consumption.
 */
function extractModelTextFromToolContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  // Embedded resources are part of the model-facing channel too (e.g. GitHub's get_file_contents body).
  const text = content
    .map(part => {
      if (!part || typeof part !== 'object') return undefined;
      const p = part as { type?: unknown; text?: unknown; resource?: { text?: unknown } };
      if (p.type === 'text' && typeof p.text === 'string') return p.text;
      if (p.type === 'resource' && typeof p.resource?.text === 'string') return p.resource.text;
      return undefined;
    })
    .filter((t): t is string => t !== undefined)
    .join('\n')
    .trim();
  return text || undefined;
}

/**
 * Non-enumerable metadata attached to structured tool execute results so
 * `toModelOutput` can read MCP `content` without changing the execute return shape.
 *
 * When a tool has an `outputSchema` and the server returns `structuredContent`,
 * `execute()` returns that structured value directly. The rest of the
 * CallToolResult envelope is preserved on non-enumerable symbols:
 * - {@link MCP_CALL_TOOL_CONTENT} holds the MCP `content` blocks (model-facing text).
 * - {@link MCP_CALL_TOOL_META} holds the result-level `_meta` (e.g. `ui.resourceUri`
 *   used by MCP Apps hosts), with `ui.serverId` stamped by the client.
 *
 * Read them with {@link getMcpCallToolContent} and {@link getMcpCallToolMeta}.
 * Note: scalar or `null` structured results cannot carry properties, so these
 * channels are only available when `structuredContent` is an object or array.
 */
export const MCP_CALL_TOOL_CONTENT = Symbol.for('mastra.mcp.callToolContent');

/** Non-enumerable result-level `_meta` attached to structured tool execute results. */
export const MCP_CALL_TOOL_META = Symbol.for('mastra.mcp.callToolMeta');

function attachMcpCallToolContent(
  structuredContent: unknown,
  content: unknown,
  _meta?: Record<string, unknown>,
): unknown {
  if (structuredContent !== null && typeof structuredContent === 'object') {
    Object.defineProperty(structuredContent, MCP_CALL_TOOL_CONTENT, {
      value: content,
      enumerable: false,
      configurable: true,
    });
    if (_meta !== undefined) {
      Object.defineProperty(structuredContent, MCP_CALL_TOOL_META, {
        value: _meta,
        enumerable: false,
        configurable: true,
      });
    }
  }
  return structuredContent;
}

/**
 * Read the MCP `content` blocks preserved on a structured tool execute result.
 * Returns `undefined` for scalar results or results without a hidden content channel.
 */
export function getMcpCallToolContent(output: unknown): unknown {
  if (output === null || typeof output !== 'object') return undefined;
  return (output as Record<PropertyKey, unknown>)[MCP_CALL_TOOL_CONTENT];
}

/**
 * Read the result-level `_meta` preserved on a structured tool execute result
 * (e.g. `_meta.ui.resourceUri` for MCP Apps detection). Returns `undefined` for
 * scalar results or results whose CallToolResult had no `_meta`.
 */
export function getMcpCallToolMeta(output: unknown): Record<string, unknown> | undefined {
  if (output === null || typeof output !== 'object') return undefined;
  return (output as Record<PropertyKey, unknown>)[MCP_CALL_TOOL_META] as Record<string, unknown> | undefined;
}

function createStructuredToolToModelOutput(): (
  output: unknown,
) => { type: 'text'; value: string } | { type: 'json'; value: unknown } {
  return output => {
    const modelText = extractModelTextFromToolContent(getMcpCallToolContent(output));
    if (modelText !== undefined) {
      return { type: 'text', value: modelText };
    }
    return { type: 'json', value: output };
  };
}

function getDatadogScope(): DatadogScopeLike | null {
  const testTracer = (globalThis as Record<PropertyKey, unknown>)[DATADOG_TRACER_TEST_SYMBOL] as
    DatadogTracerLike | undefined;
  const tracer = testTracer ?? loadDatadogTracer();

  if (typeof tracer?.scope === 'function') {
    return tracer.scope();
  }

  if (typeof tracer?.default?.scope === 'function') {
    return tracer.default.scope();
  }

  return null;
}

function loadDatadogTracer(): DatadogTracerLike | null {
  if (!isDatadogTracerLikelyLoaded()) {
    return null;
  }

  try {
    const req = createRequire(import.meta.url);
    return req('dd-trace') as DatadogTracerLike;
  } catch {
    return null;
  }
}

function isDatadogTracerLikelyLoaded(): boolean {
  if ((globalThis as Record<PropertyKey, unknown>)[DATADOG_TRACER_TEST_SYMBOL]) {
    return true;
  }

  if (process.execArgv.some(arg => arg.includes('dd-trace'))) {
    return true;
  }

  if (process.env.NODE_OPTIONS?.includes('dd-trace')) {
    return true;
  }

  try {
    const req = createRequire(import.meta.url);
    const resolvedPath = req.resolve('dd-trace');
    return Boolean(req.cache[resolvedPath]);
  } catch {
    return false;
  }
}

function runOutsideDatadogTraceScope<T>(callback: () => T): T {
  const scope = getDatadogScope();
  if (!scope) {
    return callback();
  }

  return scope.activate(null, callback);
}

const LOGGABLE_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'AbortError',
  'TimeoutError',
  'McpError',
  'ProtocolError',
  'SdkError',
  'SdkHttpError',
  'SseError',
  'StreamableHTTPError',
  'UnauthorizedError',
  'OAuthError',
  'UnsupportedProtocolVersionError',
]);

const LOGGABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EPIPE',
  'EAI_AGAIN',
  'ABORT_ERR',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Names a tool-call failure for logs without its message: server error text can echo the submitted
 * arguments back (Issue #29318). The full error still reaches the caller.
 */
function errorKind(error: unknown): string {
  if (error instanceof MastraError) return error.id;
  if (error instanceof Error) {
    // `name` and `code` can be set to anything, so only log known names and codes (plus numeric
    // JSON-RPC codes).
    const name = LOGGABLE_ERROR_NAMES.has(error.name) ? error.name : 'Error';
    const code = (error as { code?: unknown }).code;
    const isKnownCode = typeof code === 'number' || (typeof code === 'string' && LOGGABLE_ERROR_CODES.has(code));
    return isKnownCode ? `${name} (${code})` : name;
  }
  return typeof error;
}

/**
 * Convert an MCP LoggingLevel to a logger method name that exists in our logger
 */
function convertLogLevelToLoggerMethod(level: LoggingLevel): 'debug' | 'info' | 'warn' | 'error' {
  switch (level) {
    case 'debug':
      return 'debug';
    case 'info':
    case 'notice':
      return 'info';
    case 'warning':
      return 'warn';
    case 'error':
    case 'critical':
    case 'alert':
    case 'emergency':
      return 'error';
    default:
      return 'info';
  }
}

/** Maps the per-server `protocolVersion` option onto the SDK negotiation mode. */
function negotiationMode(protocolVersion: MCPClientProtocolVersion | undefined): VersionNegotiationMode {
  if (protocolVersion === undefined) return 'auto';
  return protocolVersion === 'legacy' ? 'legacy' : { pin: protocolVersion };
}

/**
 * Internal MCP client implementation for connecting to a single MCP server.
 *
 * Probes the server with `server/discover` unless `protocolVersion` pins a
 * revision, then speaks whichever revision was negotiated. On 2026-07-28 there is
 * no session, embedded input requests are answered through the configured
 * `inputRequests` handler, and change notifications arrive on one managed
 * `subscriptions/listen` stream (see {@link subscribeResource}). Those two
 * facilities fail on a legacy negotiation; everything else works on either revision.
 *
 * @internal
 */
export class InternalMastraMCPClient extends MastraBase {
  name: string;
  private client: Client;
  private readonly timeout: number;
  private processHooks: boolean;
  private logHandler?: LogHandler;
  private readonly serverLogLevel?: LoggingLevel;
  private enableProgressTracking: boolean;
  private readonly progressMaxDuration: number;
  private progressHandler?: ProgressHandler;
  private serverConfig: MastraMCPServerDefinition;
  private transport?: Transport;
  private pendingAuthTransport?: StreamableHTTPClientTransport;
  private clientBaseOnClose?: () => void;
  private clientConnectionOnClose?: () => void;
  private _authState?: MCPServerAuthState;
  private operationContextStore = new AsyncLocalStorage<RequestContext | null>();
  /**
   * The requestContext of the tool call whose execution opened the connection. Only the
   * transport's fetch reads it, so the handshake and the streams the connection keeps open are
   * sent as that call. Messages arriving on those streams are delivered outside it, so server logs
   * are not labelled with it and requests their handlers send are not sent as that call.
   */
  private connectionContextStore = new AsyncLocalStorage<RequestContext | null>();
  /**
   * The connection context of the transport a server message arrived on, as it was when that
   * transport was created, set while the message is delivered. The transport's fetch reads it only for the client's replies to server requests,
   * which belong to the connection rather than to the handler that produced them.
   */
  private replyContextStore = new AsyncLocalStorage<RequestContext | null>();
  /** The total deadline of the progress-tracked tool call an input round belongs to. */
  private trackedDeadlineStore = new AsyncLocalStorage<TrackedDeadline>();
  private releaseProcessHooks?: () => void;
  private serverInstructions?: string;
  private serverImplementation?: MCPServerImplementation;
  /** The verdict of the last successful probe, reused so reconnects skip it. */
  private priorDiscovery?: PriorDiscovery;
  private readonly requireToolApproval: RequireToolApproval | undefined;
  private readonly onToolError: 'throw' | 'return';
  private readonly taskOptions: MCPClientTasksOptions | undefined;
  private readonly taskRequester: TaskRequester;
  private readonly jsonSchemaValidator?: jsonSchemaValidator;
  // Per client: the SDK's Ajv provider reuses compiled validators by `$id`, so sharing one across
  // clients would let one server's schema shadow another's.
  private defaultValidatorLoad?: Promise<jsonSchemaValidator>;

  /** Provides access to resource operations (list, read, notifications) */
  public readonly resources: ResourceClientActions;
  /** Provides access to prompt operations (list, get, notifications) */
  public readonly prompts: PromptClientActions;
  /** Provides access to progress operations (notifications) */
  public readonly progress: ProgressClientActions;
  /**
   * Provides access to MCP Events (list, subscribe, list-changed notifications).
   *
   * @experimental SEP-3415 is a draft; this API may change.
   */
  public readonly events: EventClientActions;

  /**
   * @internal
   */
  constructor({
    name,
    version = '1.0.0',
    clientInfo,
    server,
    timeout = DEFAULT_REQUEST_TIMEOUT_MSEC,
    registerProcessHooks = true,
    webhook,
  }: InternalMastraMCPClientOptions) {
    super({ name: 'MastraMCPClient' });
    this.webhook = webhook;
    // Started early so the sync toolFromDefinition() normally has the input schema check ready.
    void loadInputSchemaMetaValidator();
    this.name = name;
    this.timeout = timeout;
    this.processHooks = registerProcessHooks;
    this.logHandler = server.logger;
    this.serverLogLevel =
      (server.enableServerLogs ?? true) ? (server.serverLogLevel ?? DEFAULT_SERVER_LOG_LEVEL) : undefined;
    this.serverConfig = server;
    const progressTracking = server.progressTracking ?? (server.enableProgressTracking ? {} : undefined);
    this.enableProgressTracking = progressTracking !== undefined;
    this.progressMaxDuration = resolveProgressMaxDuration(progressTracking?.maxDuration, timeout);
    this.requireToolApproval = server.requireToolApproval;
    this.onToolError = server.onToolError ?? 'throw';
    this.jsonSchemaValidator = server.jsonSchemaValidator;
    this.taskOptions = resolveTasksOptions(name, server.tasks);

    const configured = server.capabilities ?? {};
    if (configured.elicitation !== undefined && !server.inputRequests) {
      throw new Error(
        `MCP server '${name}' advertises the elicitation capability without an inputRequests handler. Configure inputRequests or remove capabilities.elicitation.`,
      );
    }
    const clientCapabilities: ClientCapabilities = {
      ...(server.inputRequests ? { elicitation: configured.elicitation ?? { form: {} } } : {}),
      extensions: resolveExtensions(configured.extensions, this.taskOptions),
    };

    this.client = new Client(
      { name: clientInfo?.name ?? name, version: clientInfo?.version ?? version },
      {
        capabilities: clientCapabilities,
        ...(server.jsonSchemaValidator ? { jsonSchemaValidator: server.jsonSchemaValidator } : {}),
        versionNegotiation: { mode: negotiationMode(server.protocolVersion) },
      },
    );
    this.taskRequester = new TaskRequester(this.client, { timeout: this.timeout, meta: () => this.requestMeta() });

    if (server.inputRequests) {
      const handler = server.inputRequests;
      this.client.setRequestHandler('elicitation/create', async (request, ctx) => {
        this.log('debug', `Answering input request '${String(ctx.mcpReq.id)}'`);
        // Time spent answering (often a person) is not request time, so it doesn't count toward
        // the tracked call's progressTracking.maxDuration. Only input rounds the SDK drives from an
        // `input_required` result run inside the call; a mid-call request from an older server
        // carries nothing that links it to the call, so there's no deadline to pause.
        const resume = this.trackedDeadlineStore.getStore()?.pause();
        try {
          return await handler({ key: String(ctx.mcpReq.id), params: request.params, signal: ctx.mcpReq.signal });
        } finally {
          resume?.();
        }
      });
    }

    if (this.serverLogLevel) {
      this.client.setNotificationHandler('notifications/message', notification => {
        const { level, ...params } = notification.params;
        this.log(level, '[MCP SERVER LOG]', params);
      });
    }

    this.resources = new ResourceClientActions({ client: this, logger: this.logger });
    this.prompts = new PromptClientActions({ client: this, logger: this.logger });
    this.progress = new ProgressClientActions({ client: this, logger: this.logger });
    this.events = new EventClientActions({ client: this, logger: this.logger });
    this.eventStreamRouter = new EventStreamRouter(
      {
        request: (params, signal, onSent) => {
          // The router serializes opens, so the next events/stream sent is this one.
          this.onEventStreamSent = onSent;
          return this.client.request(
            { method: EVENTS_METHODS.stream, params: { ...params, _meta: this.requestMeta(params._meta) } },
            StreamEventsResultSchema,
            // The stream lives as long as the subscription; only cancel() or a failure ends it.
            { timeout: 0x7fffffff, signal },
          );
        },
        onNotification: (method, handler) =>
          this.client.setNotificationHandler(method, { params: z.looseObject({}) }, params => handler(params)),
      },
      (level, message, details) => this.log(level, message, details),
    );
  }

  /**
   * Log a message at the specified level
   */
  private log(level: LoggingLevel, message: string, details?: Record<string, any>): void {
    const loggerMethod = convertLogLevelToLoggerMethod(level);
    const msg = `[${this.name}] ${message}`;

    this.logger[loggerMethod](msg, details);

    if (this.logHandler) {
      this.logHandler({
        level,
        message: msg,
        timestamp: new Date(),
        serverName: this.name,
        details,
        requestContext: this.operationContextStore.getStore() ?? null,
      });
    }
  }

  /**
   * Request metadata every outgoing request carries: the per-request log-level
   * opt-in (when enabled) and the W3C trace fields resolved for this request,
   * merged under caller-supplied keys. A configured `traceContext` provider owns
   * the trace fields; without one they name `span`, the span making the request.
   */
  private requestMeta(meta?: Record<string, unknown>, span?: AnySpan): Record<string, unknown> | undefined {
    const traceContext = this.serverConfig.traceContext ? this.serverConfig.traceContext() : traceContextFromSpan(span);
    const merged = {
      ...(this.serverLogLevel ? { [LOG_LEVEL_META_KEY]: this.serverLogLevel } : {}),
      ...(traceContext ? traceContextToMeta(traceContext) : {}),
      ...meta,
    };
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  private buildStdioEnv(): Record<string, string> {
    const configured = this.serverConfig.env || {};
    if (this.serverConfig.inheritDefaultEnv === false) {
      // The SDK's StdioClientTransport unconditionally spreads getDefaultEnvironment()
      // under the env we pass it, so an empty base alone cannot suppress the curated
      // defaults. Explicitly override each curated key with undefined — Node's spawn
      // drops env entries whose value is undefined — so only configured entries reach
      // the subprocess.
      const suppressed: Record<string, string | undefined> = {};
      for (const key of Object.keys(getDefaultEnvironment())) {
        suppressed[key] = undefined;
      }
      return { ...suppressed, ...configured } as Record<string, string>;
    }
    return { ...getDefaultEnvironment(), ...configured };
  }

  private async connectStdio(command: string, generation: number) {
    this.log('debug', `Using Stdio transport for command: ${command}`);
    // Held locally until the connect succeeds, mirroring connectHttp, so a failed
    // attempt leaves `this.transport` unset. connect()'s failure branch keys the
    // process-hook release on that, and a lingering transport would suppress it.
    const transport = new StdioClientTransport({
      command,
      args: this.serverConfig.args,
      env: this.buildStdioEnv(),
      stderr: this.serverConfig.stderr,
      cwd: this.serverConfig.cwd,
    });
    observeEventStreamRequests(transport, this.noteEventStreamSent);
    this.connectingTransport = transport;
    try {
      this.assertSameLifecycle(generation);
      await this.client.connect(transport, {
        timeout: this.serverConfig.timeout ?? this.timeout,
        prior: this.priorDiscovery,
      });
      if (this.taskOptions) interceptTaskResults(transport);
      this.transport = transport;
      this.log('debug', `Successfully connected to MCP server via Stdio`);
    } catch (e) {
      this.log('error', e instanceof Error ? e.stack || e.message : JSON.stringify(e));
      // client.connect() may already have spawned the child before throwing, and
      // nothing else holds this transport now, so close it here or the subprocess
      // outlives the failed attempt.
      await transport.close().catch(() => {});
      throw e;
    } finally {
      if (this.connectingTransport === transport) this.connectingTransport = undefined;
    }
  }

  private async connectHttp(url: URL, generation: number) {
    const { requestInit, authProvider, connectTimeout, fetch: userFetch, allowedHosts } = this.serverConfig;

    // Fail fast with a clear error before any transport is constructed.
    if (allowedHosts !== undefined) {
      assertHostAllowed(url, allowedHosts);
    }

    // Wrap fetch so request-scoped metadata still flows through normal MCP POSTs, while
    // long-lived streams do not inherit the active Datadog span. When allowedHosts is
    // set, the same wrapper enforces the host policy: on the default path via manual
    // redirect following (hops blocked before being sent), and on the custom-fetch path
    // via a pre-request check plus post-hoc response validation.
    const policyUserFetch =
      userFetch && allowedHosts !== undefined ? wrapFetchWithHostPolicy(userFetch, allowedHosts) : undefined;
    const fetch: FetchLike = (requestUrl: string | URL, init?: RequestInit) => {
      const requestContext = this.fetchRequestContext(init);
      const executeFetch = (): Promise<Response> => {
        if (allowedHosts === undefined) {
          return userFetch ? userFetch(requestUrl, init, requestContext) : globalThis.fetch(requestUrl, init);
        }
        if (policyUserFetch) {
          return policyUserFetch(requestUrl, init, requestContext);
        }
        return fetchFollowingAllowedRedirects(
          (u: string | URL, i?: RequestInit) => globalThis.fetch(u, i),
          requestUrl,
          init,
          allowedHosts,
        );
      };

      return shouldDetachPersistentTransportRequest(init) ? runOutsideDatadogTraceScope(executeFetch) : executeFetch();
    };

    this.log('debug', `Connecting to URL: ${url}`);

    // Constructed outside the try so an UnauthorizedError can keep a handle on the
    // transport that started the authorization flow (finishAuth must run on it).
    const transport = new StreamableHTTPClientTransport(url, { requestInit, authProvider, fetch });
    observeEventStreamRequests(transport, this.noteEventStreamSent);
    this.deliverOutsideConnectionContext(transport);
    this.connectingTransport = transport;
    try {
      this.assertSameLifecycle(generation);
      await this.client.connect(transport, {
        timeout: connectTimeout ?? DEFAULT_SERVER_CONNECT_TIMEOUT_MSEC,
        prior: this.priorDiscovery,
      });
      if (this.taskOptions) interceptTaskResults(transport);
      this.transport = transport;
      this.log('debug', 'Successfully connected using Streamable HTTP transport.');
      // Close any transport left pending from an earlier 401: authorization is satisfied.
      this.closePendingAuthTransport();
      if (authProvider) {
        this._authState = 'authorized';
      }
    } catch (error) {
      this.log('debug', `Streamable HTTP transport failed: ${error}`);
      // A 401 means the flow continues on this transport via finishAuth: the SDK has
      // already run discovery and redirected to authorization. Guarded on authProvider
      // so servers without one never carry an auth state.
      if (authProvider && error instanceof UnauthorizedError) {
        this.markNeedsAuth(transport);
      }
      throw error;
    } finally {
      if (this.connectingTransport === transport) this.connectingTransport = undefined;
    }
  }

  /**
   * Connects as a tool call: the handshake and the streams the connection keeps open reach the
   * transport's fetch with the call's requestContext, through the connection context. Any enclosing
   * operation scope is exited first. It would take priority in fetch, and the new streams and stdio
   * child would deliver every later server message in it.
   */
  private connectAsCall<T>(requestContext: RequestContext | null, connect: () => Promise<T>): Promise<T> {
    return this.operationContextStore.exit(() => this.connectionContextStore.run(requestContext, connect));
  }

  /**
   * The requestContext the transport's fetch passes on for an outgoing request. An operation scope
   * owns its requests, even when its requestContext is null. Outside one, the handshake and the
   * streams the connection keeps open use the connection context, and a reply to a server request
   * uses the context of the connection that delivered the request.
   */
  private fetchRequestContext(init?: RequestInit): RequestContext | null {
    const operationContext = this.operationContextStore.getStore();
    if (operationContext !== undefined) return operationContext;
    const connectionContext = this.connectionContextStore.getStore();
    if (connectionContext !== undefined) return connectionContext;
    const replyContext = this.replyContextStore.getStore();
    if (replyContext !== undefined && isJsonRpcResponseBody(init?.body)) return replyContext;
    return null;
  }

  /**
   * Delivers every message the server sends outside the connection context, from the handshake on.
   * A server log, notification or request arriving on a stream the opening call started belongs to
   * no call, so a request its handler sends must not be sent as that call. The client's reply to a
   * server request still is, through `replyContextStore`.
   *
   * The reply context is the connection context this transport was created in, captured once. Read
   * at delivery time, it would carry over to a connection that a handler of an older connection's
   * message opens, such as a `reconnectServer()` from a server log callback.
   *
   * The SDK assigns `onmessage` during `connect()` and swaps it while probing the server, so every
   * assignment is wrapped. A handler that wraps an already wrapped one (`interceptTaskResults`, or
   * the probe restoring its saved handler) runs with the same reply context.
   */
  private deliverOutsideConnectionContext(transport: Transport): void {
    const replyContext = this.connectionContextStore.getStore() ?? null;
    let deliver: Transport['onmessage'];
    Object.defineProperty(transport, 'onmessage', {
      configurable: true,
      enumerable: true,
      get: () => deliver,
      set: (handler: Transport['onmessage']) => {
        deliver =
          handler &&
          ((message, extra) => {
            const dispatch = () => handler.call(transport, message, extra);
            this.connectionContextStore.exit(() => this.replyContextStore.run(replyContext, dispatch));
          });
      },
    });
  }

  /**
   * Detaches whatever transport is still attached to the underlying SDK Client.
   *
   * The SDK assigns its internal `_transport` before `transport.start()` and never
   * clears it when `start()` throws, so a stale transport can remain attached and
   * make every subsequent `client.connect()` throw "Already connected to a
   * transport". Mastra's own `this.transport` is only assigned after a successful
   * connect, so disconnect/forceReconnect never see the stale one.
   */
  private async detachStaleClientTransport(): Promise<void> {
    const stale = this.client.transport;
    if (!stale) {
      return;
    }
    if (stale === this.pendingAuthTransport) {
      // Keep the transport alive: finishAuth must complete the OAuth flow on it.
      // Just sever its link to the SDK client so the next connect isn't rejected.
      this.severClientTransportLink(stale);
      return;
    }
    this.log('debug', 'Closing stale SDK client transport before connect attempt');
    try {
      await stale.close();
    } catch (e) {
      this.log('debug', 'Error closing stale SDK client transport (ignored)', {
        error: e instanceof Error ? e.message : String(e),
      });
    }
    this.severClientTransportLink(stale);
  }

  /**
   * Severs the mutual references between the SDK client and a stale transport
   * without closing it, so a later close() of the stale transport cannot reach
   * into the SDK client and clear the state of a newer live connection.
   */
  private severClientTransportLink(stale: Transport): void {
    stale.onclose = undefined;
    stale.onerror = undefined;
    stale.onmessage = undefined;
    if (this.client.transport === stale) {
      (this.client as unknown as { _transport?: Transport })._transport = undefined;
      // The listen stream rode on this transport; connect() reopens it from interest.
      this.subscriptionStream = undefined;
    }
  }

  /**
   * Closes and clears any transport retained from an unfinished authorization
   * flow. Safe to call when nothing is pending.
   */
  private closePendingAuthTransport(replacement?: StreamableHTTPClientTransport): void {
    const pending = this.pendingAuthTransport;
    this.pendingAuthTransport = replacement;
    if (pending && pending !== replacement) {
      void pending.close().catch(() => {});
    }
  }

  /**
   * Records that the server rejected the connection with a 401 and keeps the
   * transport that started the authorization flow so finishAuth can complete it.
   */
  private markNeedsAuth(transport: StreamableHTTPClientTransport): void {
    this.closePendingAuthTransport(transport);
    this._authState = 'needs-auth';
    this.log('debug', 'Server requires OAuth authorization before connecting.');
  }

  /**
   * OAuth authorization state of this server connection, when it has an authProvider.
   *
   * @internal
   */
  get authState(): MCPServerAuthState | undefined {
    return this._authState;
  }

  /**
   * Completes a pending OAuth authorization-code flow.
   *
   * Exchanges the authorization code captured at the redirect URI on the same
   * transport that started the flow, then leaves the client ready to connect().
   * The RFC 9207 `iss` captured at the redirect is validated against the
   * discovered authorization server before the code is exchanged.
   *
   * @internal
   */
  async finishAuth(authorizationCode: string, issuer?: string): Promise<void> {
    const pending = this.pendingAuthTransport;
    if (!pending) {
      throw new Error('No OAuth authorization is pending for this server. Call connect() first.');
    }
    this.pendingAuthTransport = undefined;
    try {
      await pending.finishAuth(authorizationCode, issuer);
    } finally {
      // The pending transport only ran the token exchange; the next connect() builds a fresh one.
      void pending.close().catch(() => {});
    }
  }

  private isConnected: Promise<boolean> | null = null;
  private reconnectPromise: Promise<void> | null = null;
  /**
   * Transport of the connect attempt still in flight. The SDK only attaches it to
   * the client once version negotiation finishes, so a server that never answers
   * would otherwise leave nothing that disconnect() or a newer attempt can close.
   */
  private connectingTransport?: Transport;

  /**
   * Closes the transport of an unfinished connect attempt. Closing makes the SDK
   * reject that attempt and reap the child (and any negotiation probe) it spawned.
   */
  private async abandonPendingConnect(): Promise<void> {
    const pending = this.connectingTransport;
    if (!pending) return;
    this.connectingTransport = undefined;
    await pending.close().catch(() => {});
  }

  /**
   * Whether a connect or reconnect is still running on this client. A failed attempt
   * that a newer one replaced reports true here, since the newer attempt owns the client.
   *
   * @internal
   */
  hasPendingConnect(): boolean {
    return this.isConnected !== null || this.reconnectPromise !== null;
  }

  private assertSameLifecycle(generation: number): void {
    if (this.lifecycleGeneration !== generation) {
      throw new Error('MCP client was disconnected while connecting');
    }
  }

  /**
   * Change notifications the caller has asked for. The client keeps exactly one
   * `subscriptions/listen` stream open for this interest set, replaces it when the
   * set changes and reopens it after a reconnect.
   */
  private subscriptionInterest = {
    toolsListChanged: false,
    promptsListChanged: false,
    resourcesListChanged: false,
    resourceSubscriptions: new Set<string>(),
  };
  private subscriptionStream?: McpSubscription;
  private subscriptionUpdate: Promise<unknown> = Promise.resolve();
  private lifecycleGeneration = 0;
  private readonly eventStreamRouter: EventStreamRouter;
  private onEventStreamSent?: (id: string) => void;

  private readonly noteEventStreamSent = (id: string): void => {
    const onSent = this.onEventStreamSent;
    this.onEventStreamSent = undefined;
    onSent?.(id);
  };
  /** Live MCP Events subscriptions, restored after a reconnect and cancelled on disconnect. */
  private readonly eventSubscriptions = new Set<EventSubscription>();
  /** Webhook settings and receiver shared with the owning `MCPClient`, when configured. */
  readonly webhook?: EventsWebhookSetup;

  /**
   * Connects to the MCP server using the configured transport.
   *
   * Safe to call multiple times - returns existing connection if already connected.
   *
   * @internal
   */
  async connect(generation = this.lifecycleGeneration) {
    if (this.isConnected) {
      return this.isConnected;
    }

    const attempt: Promise<boolean> = new Promise<boolean>(async (resolve, reject) => {
      try {
        // An attempt that a reconnect replaced must not keep its child running.
        await this.abandonPendingConnect();
        await this.detachStaleClientTransport();

        const { command, url } = this.serverConfig;

        if (command) {
          await this.connectStdio(command, generation);
        } else if (url) {
          await this.connectHttp(url, generation);
        } else {
          throw new Error('Server configuration must include either a command or a url.');
        }

        this.serverInstructions = this.client.getInstructions();
        this.serverImplementation = this.client.getServerVersion();
        this.rememberNegotiation();
        // The new server may offer different event types.
        this.events.invalidate();

        if (this.hasSubscriptionInterest()) {
          try {
            await this.enqueueSubscriptionUpdate(() => this.replaceSubscriptionStream());
          } catch (error) {
            // The connection stays usable; the next subscribe/handler registration retries.
            this.log('error', 'Failed to restore subscriptions/listen after connecting', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        resolve(true);
        for (const subscription of this.eventSubscriptions) subscription.onReconnected();

        // Scope the reset to this connection so an older handler retained across
        // reconnects cannot clear the state of a replacement connection.
        const connectedTransport = this.transport;
        const connectionPromise = this.isConnected;
        if (this.client.onclose !== this.clientConnectionOnClose) {
          this.clientBaseOnClose = this.client.onclose;
        }
        const connectionOnClose = () => {
          if (this.transport === connectedTransport) {
            this.log('debug', `MCP server connection closed`);
            const staleTransport = this.transport;
            this.transport = undefined;
            if (this.isConnected === connectionPromise) {
              this.isConnected = null;
            }
            this.serverInstructions = undefined;
            this.serverImplementation = undefined;
            this.subscriptionStream = undefined;
            if (staleTransport) {
              this.severClientTransportLink(staleTransport);
              void staleTransport.close().catch(() => {});
            }
          }
          this.clientBaseOnClose?.();
        };
        this.clientConnectionOnClose = connectionOnClose;
        this.client.onclose = connectionOnClose;
      } catch (e) {
        // Deliver the connect failure first: the cleanup below can fail in a host that
        // refuses it, and it must not leave the caller's connect() pending forever with the
        // connect error lost to an unhandled rejection (#30820).
        reject(e);
        // A newer attempt that abandoned this one already owns the connection state
        // and the process hooks, so leave both to it.
        if (this.isConnected === attempt) {
          // Drop the rejected attempt before the release, because the release can fail and a
          // host logger can throw while it is reported. A cached rejected attempt would answer
          // the next connect() with the old rejection instead of a fresh connection (#30820).
          this.isConnected = null;
          // A connect that never reached a transport leaves nothing for disconnect() to tear
          // down, so the process hooks must not outlive the failed attempt. A live transport
          // means an earlier connection still owns them. The release reports a refusal itself
          // and never throws, so it cannot undo the rejection above.
          if (!this.transport) {
            this.unregisterProcessHooks();
          }
        }
        // A failed connect invalidates the cached verdict so a legacy verdict cannot stick.
        this.priorDiscovery = undefined;
      }
    });
    this.isConnected = attempt;

    // Registered before the connection settles so an exit during a connect attempt still
    // tears down anything the transport already started (a spawned stdio child, say).
    // The failure path inside the promise removes them again. Hosts that own shutdown must
    // skip even the first registration: the default hooks end the process, and only the last
    // client to release them restores the host's own signal handling.
    if (this.processHooks) {
      this.registerProcessHooks();
    }

    return this.isConnected;
  }

  /**
   * Installs the process-exit and signal handlers that tear this client down when the
   * host process goes away. Idempotent, so repeated connects add at most one registration.
   *
   * The listeners themselves are shared and reference-counted across clients: the first
   * registration installs them and the last release removes them, so a disconnected host gets its
   * own signal handling back instead of ending the process before its cleanup finishes (#29547).
   */
  private registerProcessHooks() {
    if (!this.releaseProcessHooks) {
      this.releaseProcessHooks = registerProcessHook(
        async () => {
          this.log('debug', `Disconnecting MCP server during exit`);
          await this.disconnect();
        },
        {
          wait: 5000,
          onReleaseError: (hook, error) => this.reportHookReleaseFailure(hook, error),
        },
      );
    }
  }

  /**
   * Releases the process hooks this client registered. Keyed on the registration this client
   * holds rather than on connection state, so a client that never reached a transport still
   * releases it.
   *
   * The lifecycle owner attempts each `process.off` on its own and reports a refusal through
   * {@link reportHookReleaseFailure} without throwing (#30820). It keeps tracking a listener it
   * could not remove, so a later connect registers no duplicate (#29547).
   */
  private unregisterProcessHooks() {
    if (this.releaseProcessHooks) {
      this.releaseProcessHooks();
      this.releaseProcessHooks = undefined;
    }
  }

  /**
   * Transfers lifecycle ownership away from this client's own process hooks.
   * Releases any currently registered hooks without disconnecting and prevents
   * future connects from re-registering them. Called by {@link MCPClient} when
   * `toMCPServerProxies()` delegates lifecycle to a Mastra instance.
   *
   * @internal
   */
  __transferLifecycle(): void {
    this.processHooks = false;
    this.unregisterProcessHooks();
  }

  /**
   * Reports a process hook that could not be released. The report is guarded because the host
   * supplies the logger: a logger that throws while receiving this message must not turn a
   * failed release into a thrown one (#30820).
   */
  private reportHookReleaseFailure(hook: string, error: unknown) {
    try {
      this.log('error', `Failed to release the MCP client process hooks (${hook})`, {
        error: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // The host logger is the thing that failed, so there is nowhere left to report it.
    }
  }

  /**
   * Gets the stderr stream of the child process, if using stdio transport with `stderr: 'pipe'`.
   *
   * @internal
   */
  get stderr(): Stream | null {
    if (this.transport instanceof StdioClientTransport) {
      return this.transport.stderr;
    }
    return null;
  }

  get instructions(): string | undefined {
    return this.serverInstructions;
  }

  /** The identity (`serverInfo`) the server announced on connect; `undefined` until connected or if the server announced none. */
  get serverInfo(): MCPServerImplementation | undefined {
    return this.serverImplementation;
  }

  /** The protocol revision negotiated with the server; `undefined` until connected. */
  get negotiatedProtocolVersion(): string | undefined {
    return this.client.getNegotiatedProtocolVersion();
  }

  private rememberNegotiation(): void {
    if (this.serverConfig.protocolVersion !== undefined) return;
    const discover = this.client.getDiscoverResult();
    this.priorDiscovery =
      this.client.getProtocolEra() === 'modern' && discover ? { kind: 'modern', discover } : { kind: 'legacy' };
    this.log('debug', `Negotiated protocol revision ${this.negotiatedProtocolVersion}`);
  }

  /** Fails a call that only the 2026-07-28 revision supports when the server negotiated an older one. */
  private assertCurrentRevision(feature: string): void {
    const negotiated = this.negotiatedProtocolVersion;
    if (negotiated !== undefined && negotiated !== MCP_CLIENT_PROTOCOL_VERSION) {
      throw new Error(
        `${feature} needs MCP ${MCP_CLIENT_PROTOCOL_VERSION}, but server '${this.name}' negotiated ${negotiated}`,
      );
    }
  }

  get forwardInstructions(): boolean {
    return this.serverConfig.forwardInstructions ?? false;
  }

  get instructionsMaxLength(): number {
    return this.serverConfig.instructionsMaxLength ?? DEFAULT_INSTRUCTIONS_MAX_LENGTH;
  }

  async disconnect() {
    // Invalidate tool calls that started before this explicit teardown. Their
    // recovery path must not establish a replacement connection afterwards.
    this.lifecycleGeneration++;

    // A connect that never finishes would otherwise hold the reconnect awaited below forever.
    await this.abandonPendingConnect();
    const reconnectPromise = this.reconnectPromise;
    if (reconnectPromise) {
      await reconnectPromise.catch(() => {});
    }

    this.closePendingAuthTransport();
    await this.cancelEventSubscriptions();
    if (!this.transport) {
      await this.detachStaleClientTransport();
      // A client whose connect() failed still holds process hooks; there is simply no
      // transport to close. Release them here or they outlive the client entirely.
      this.unregisterProcessHooks();
      this.log('debug', 'Disconnect called but no transport was connected.');
      return;
    }
    this.log('debug', `Disconnecting from MCP server`);
    const disconnectedTransport = this.transport;
    try {
      await this.closeSubscriptionStream();
      await disconnectedTransport.close();
      this.log('debug', 'Successfully disconnected from MCP server');
    } catch (e) {
      this.log('error', 'Error during MCP server disconnect', {
        error: e instanceof Error ? e.stack : JSON.stringify(e, null, 2),
      });
      throw e;
    } finally {
      this.severClientTransportLink(disconnectedTransport);
      this.transport = undefined;
      this.isConnected = null;
      this.serverInstructions = undefined;
      this.serverImplementation = undefined;

      this.unregisterProcessHooks();
    }
  }

  /**
   * Forces a reconnection to the MCP server by disconnecting and reconnecting.
   *
   * @internal
   */
  async forceReconnect(): Promise<void> {
    if (this.reconnectPromise) {
      this.log('debug', 'Reconnection already in progress; waiting for it to complete');
      return await this.reconnectPromise;
    }

    const generation = this.lifecycleGeneration;
    const reconnectPromise = (async () => {
      this.log('debug', 'Forcing reconnection to MCP server...');

      this.closePendingAuthTransport();

      const disconnectedTransport = this.transport;
      try {
        if (disconnectedTransport) {
          await disconnectedTransport.close();
        }
      } catch (e) {
        this.log('debug', 'Error during force disconnect (ignored)', {
          error: e instanceof Error ? e.message : String(e),
        });
      } finally {
        if (disconnectedTransport) {
          this.severClientTransportLink(disconnectedTransport);
        }
      }

      // Reset connection state only when it still belongs to the transport that
      // this reconnect attempt disconnected.
      if (!disconnectedTransport || this.transport === disconnectedTransport) {
        this.transport = undefined;
        this.isConnected = null;
        this.serverInstructions = undefined;
        this.serverImplementation = undefined;
      }

      this.assertSameLifecycle(generation);
      // A reconnect inside a tool call opens the connection as that call, like a hydrated tool's
      // first connect.
      const callContext = this.operationContextStore.getStore();
      await (callContext === undefined
        ? this.connect(generation)
        : this.connectAsCall(callContext, () => this.connect(generation)));
      this.log('debug', 'Successfully reconnected to MCP server');
    })();
    this.reconnectPromise = reconnectPromise;

    try {
      await reconnectPromise;
    } finally {
      if (this.reconnectPromise === reconnectPromise) {
        this.reconnectPromise = null;
      }
    }
  }

  /**
   * After an HTTP 4xx, check whether the connection itself still works. An expired session
   * rejects every request, so only a probe that fails the same way justifies reconnecting.
   * A probe that succeeds, is rate limited, times out or is cancelled leaves the shared
   * transport alone. `tools/list` is used because `ping` does not exist in every protocol
   * revision; `bypass` forces a real round trip and leaves the SDK's tool cache untouched.
   */
  private async isRefusedRequestOnHealthyConnection(
    failedTransport: Transport | undefined,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (!failedTransport || this.transport !== failedTransport || this.reconnectPromise) return false;
    try {
      await this.client.listTools(
        { _meta: this.requestMeta() },
        { timeout: this.timeout, signal, cacheMode: 'bypass' },
      );
    } catch (probeError) {
      if (!signal?.aborted && isReconnectableMCPError(probeError)) return false;
    }
    return this.transport === failedTransport;
  }

  private async reconnectAfterTransportFailure(failedTransport: Transport | undefined, lifecycleGeneration: number) {
    while (true) {
      if (this.lifecycleGeneration !== lifecycleGeneration) {
        throw new Error('MCP client was disconnected while recovering the failed transport');
      }

      const reconnectPromise = this.reconnectPromise;
      if (reconnectPromise) {
        await reconnectPromise;
        continue;
      }

      if (failedTransport && this.transport && this.transport !== failedTransport) {
        this.log('debug', 'Connection was already replaced after the failed operation; skipping reconnect');
        return;
      }

      await this.forceReconnect();

      if (this.lifecycleGeneration !== lifecycleGeneration) {
        throw new Error('MCP client was disconnected while recovering the failed transport');
      }
      return;
    }
  }

  async listResources(): Promise<ListResourcesResult> {
    this.log('debug', `Requesting resources from MCP server`);
    return await this.client.listResources({ _meta: this.requestMeta() }, { timeout: this.timeout });
  }

  async readResource(uri: string): Promise<ReadResourceResult> {
    this.log('debug', `Reading resource from MCP server: ${uri}`);
    return await this.client.readResource({ uri, _meta: this.requestMeta() }, { timeout: this.timeout });
  }

  async listResourceTemplates(): Promise<ListResourceTemplatesResult> {
    this.log('debug', `Requesting resource templates from MCP server`);
    return await this.client.listResourceTemplates({ _meta: this.requestMeta() }, { timeout: this.timeout });
  }

  /**
   * Fetch the list of available prompts from the MCP server.
   */
  async listPrompts(): Promise<ListPromptsResult> {
    this.log('debug', `Requesting prompts from MCP server`);
    return await this.client.listPrompts({ _meta: this.requestMeta() }, { timeout: this.timeout });
  }

  /**
   * Get a prompt and its dynamic messages from the server.
   */
  async getPrompt({ name, args }: { name: string; args?: Record<string, any> }): Promise<GetPromptResult> {
    this.log('debug', `Requesting prompt from MCP server: ${name}`);
    return await this.client.getPrompt({ name, arguments: args, _meta: this.requestMeta() }, { timeout: this.timeout });
  }

  /**
   * Ask the server for completions of a prompt argument or resource template variable.
   * Throws an `SdkError` with code `CapabilityNotSupported` when the server doesn't declare `completions`.
   */
  async complete(params: Omit<CompleteRequestParams, '_meta'>): Promise<CompleteResult['completion']> {
    if (!this.client.getServerCapabilities()?.completions) {
      throw new SdkError(
        SdkErrorCode.CapabilityNotSupported,
        `Server ${this.name} does not support completions (required for completion/complete)`,
      );
    }
    this.log('debug', `Requesting completions from MCP server`, { ref: params.ref, argument: params.argument.name });
    const { completion } = await this.client.complete(
      { ...params, _meta: this.requestMeta() },
      { timeout: this.timeout },
    );
    return completion;
  }

  private hasSubscriptionInterest(): boolean {
    const interest = this.subscriptionInterest;
    return (
      interest.toolsListChanged ||
      interest.promptsListChanged ||
      interest.resourcesListChanged ||
      interest.resourceSubscriptions.size > 0
    );
  }

  private subscriptionFilter(): SubscriptionFilter {
    const interest = this.subscriptionInterest;
    return {
      ...(interest.toolsListChanged ? { toolsListChanged: true } : {}),
      ...(interest.promptsListChanged ? { promptsListChanged: true } : {}),
      ...(interest.resourcesListChanged ? { resourcesListChanged: true } : {}),
      ...(interest.resourceSubscriptions.size > 0
        ? { resourceSubscriptions: [...interest.resourceSubscriptions].sort() }
        : {}),
    };
  }

  /** Serializes stream replacements so concurrent mutations apply in order. */
  private enqueueSubscriptionUpdate<T>(update: () => Promise<T>): Promise<T> {
    const operation = this.subscriptionUpdate.catch(() => {}).then(update);
    this.subscriptionUpdate = operation;
    return operation;
  }

  /**
   * Opens a `subscriptions/listen` stream for the current interest set, then closes the
   * previous one so no notification is lost between filters. Resource subscriptions the
   * server declines are an error; declined list-changed bits only mean the server has
   * nothing to announce. Older revisions push list-changed notifications unprompted, so
   * they need no stream unless resource subscriptions are requested.
   */
  private async replaceSubscriptionStream(): Promise<void> {
    const negotiated = this.negotiatedProtocolVersion;
    if (
      negotiated !== undefined &&
      negotiated !== MCP_CLIENT_PROTOCOL_VERSION &&
      this.subscriptionInterest.resourceSubscriptions.size === 0
    ) {
      const previous = this.subscriptionStream;
      this.subscriptionStream = undefined;
      await previous?.close();
      return;
    }
    this.assertCurrentRevision('subscriptions/listen');
    const previous = this.subscriptionStream;
    const filter = this.subscriptionFilter();
    this.log('debug', 'Opening subscriptions/listen stream', { filter });
    const replacement = this.hasSubscriptionInterest()
      ? await this.client.listen(filter, { timeout: this.timeout })
      : undefined;

    if (replacement && filter.resourceSubscriptions) {
      const honored = new Set(replacement.honoredFilter.resourceSubscriptions ?? []);
      const declined = filter.resourceSubscriptions.filter(uri => !honored.has(uri));
      if (declined.length > 0) {
        await replacement.close();
        throw new Error(`Server declined resource subscriptions for: ${declined.join(', ')}`);
      }
    }

    this.subscriptionStream = replacement;
    if (replacement) {
      void replacement.closed.then(() => {
        if (this.subscriptionStream === replacement) this.subscriptionStream = undefined;
      });
    }
    await previous?.close();
  }

  private async closeSubscriptionStream(): Promise<void> {
    await this.subscriptionUpdate.catch(() => {});
    const stream = this.subscriptionStream;
    this.subscriptionStream = undefined;
    await stream?.close();
  }

  /** Applies an interest change to the live stream when connected; otherwise connect() opens it. */
  private async applySubscriptionInterest(): Promise<void> {
    if (!this.transport) return;
    await this.enqueueSubscriptionUpdate(() => this.replaceSubscriptionStream());
  }

  /**
   * Subscribes to `notifications/resources/updated` for a resource. The subscription is
   * carried on the client's single `subscriptions/listen` stream and survives reconnects.
   */
  async subscribeResource(uri: string): Promise<void> {
    this.log('debug', `Subscribing to resource: ${uri}`);
    await this.enqueueSubscriptionUpdate(async () => {
      if (this.subscriptionInterest.resourceSubscriptions.has(uri) && this.subscriptionStream) return;
      const next = new Set(this.subscriptionInterest.resourceSubscriptions);
      next.add(uri);
      await this.updateResourceSubscriptions(next);
    });
  }

  async unsubscribeResource(uri: string): Promise<void> {
    this.log('debug', `Unsubscribing from resource: ${uri}`);
    await this.enqueueSubscriptionUpdate(async () => {
      if (!this.subscriptionInterest.resourceSubscriptions.has(uri)) return;
      const next = new Set(this.subscriptionInterest.resourceSubscriptions);
      next.delete(uri);
      await this.updateResourceSubscriptions(next);
    });
  }

  private async updateResourceSubscriptions(next: Set<string>): Promise<void> {
    const previous = this.subscriptionInterest.resourceSubscriptions;
    this.subscriptionInterest.resourceSubscriptions = next;
    if (!this.transport) return;
    try {
      await this.replaceSubscriptionStream();
    } catch (error) {
      this.subscriptionInterest.resourceSubscriptions = previous;
      throw error;
    }
  }

  async setPromptListChangedNotificationHandler(handler: () => void): Promise<void> {
    this.client.setNotificationHandler('notifications/prompts/list_changed', () => {
      handler();
    });
    this.subscriptionInterest.promptsListChanged = true;
    await this.applySubscriptionInterest();
  }

  async setToolListChangedNotificationHandler(handler: () => void): Promise<void> {
    this.client.setNotificationHandler('notifications/tools/list_changed', () => {
      handler();
    });
    this.subscriptionInterest.toolsListChanged = true;
    await this.applySubscriptionInterest();
  }

  setResourceUpdatedNotificationHandler(handler: (params: { uri: string }) => void): void {
    this.client.setNotificationHandler('notifications/resources/updated', notification => {
      handler(notification.params);
    });
  }

  async setResourceListChangedNotificationHandler(handler: () => void): Promise<void> {
    this.client.setNotificationHandler('notifications/resources/list_changed', () => {
      handler();
    });
    this.subscriptionInterest.resourcesListChanged = true;
    await this.applySubscriptionInterest();
  }

  /**
   * Registers the subscriber for progress updates.
   *
   * The handler is stored rather than installed as the SDK's `notifications/progress` handler:
   * the SDK dispatches progress by its own per-request token, and only that dispatch can resume
   * a request's timeout. Tool calls forward their SDK progress here.
   */
  setProgressNotificationHandler(handler: ProgressHandler): void {
    this.progressHandler = handler;
  }

  /**
   * Composes the caller's abort signal with an independent total deadline for a progress-tracked
   * request. The SDK only checks `maxTotalTimeout` when progress arrives, so a call whose last
   * notification lands just before the ceiling would otherwise keep renewing its inactivity
   * timeout forever. The deadline pauses while an `inputRequests` round is being answered.
   */
  private trackedRequestSignal(callerSignal: AbortSignal | undefined): TrackedDeadline {
    const controller = new AbortController();
    let remaining = this.progressMaxDuration;
    let startedAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pauses = 0;

    const arm = () => {
      startedAt = Date.now();
      timer = setTimeout(() => {
        controller.abort(
          new DOMException(
            `MCP request exceeded progressTracking.maxDuration (${this.progressMaxDuration} ms)`,
            'TimeoutError',
          ),
        );
      }, remaining);
      timer.unref?.();
    };
    arm();

    return {
      signal: callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal,
      // Concurrent input requests of one round share the pause.
      pause: () => {
        if (pauses++ === 0 && timer) {
          clearTimeout(timer);
          timer = undefined;
          remaining = Math.max(0, remaining - (Date.now() - startedAt));
        }
        let resumed = false;
        return () => {
          if (resumed) return;
          resumed = true;
          if (--pauses === 0 && !controller.signal.aborted) arm();
        };
      },
      dispose: () => {
        clearTimeout(timer);
        timer = undefined;
        pauses = Number.POSITIVE_INFINITY;
      },
    };
  }

  /**
   * The server's MCP Events capability, or `undefined` when it does not advertise the extension.
   *
   * @experimental SEP-3415 is a draft; this API may change.
   */
  getEventsCapability(): EventsCapability | undefined {
    return getEventsCapability(this.client.getServerCapabilities());
  }

  /**
   * Fetches one page of `events/list`.
   *
   * @experimental SEP-3415 is a draft; this API may change.
   */
  async listEvents(cursor?: string): Promise<ListEventsResult> {
    this.log('debug', 'Requesting events from MCP server');
    return await this.client.request(
      { method: EVENTS_METHODS.list, params: { ...(cursor ? { cursor } : {}), _meta: this.requestMeta() } },
      ListEventsResultSchema,
      { timeout: this.timeout },
    );
  }

  /**
   * Sends one `events/poll` request.
   *
   * @experimental SEP-3415 is a draft; this API may change.
   */
  async pollEvents(params: PollEventsRequestParams, signal?: AbortSignal): Promise<PollEventsResult> {
    return await this.client.request(
      { method: EVENTS_METHODS.poll, params: { ...params, _meta: this.requestMeta(params._meta) } },
      PollEventsResultSchema,
      { timeout: this.timeout, signal },
    );
  }

  /**
   * Sends one `events/subscribe` request (webhook delivery).
   *
   * @experimental SEP-3415 is a draft; this API may change.
   */
  async subscribeEvents(params: SubscribeEventsRequestParams, signal?: AbortSignal): Promise<SubscribeEventsResult> {
    return await this.client.request(
      { method: EVENTS_METHODS.subscribe, params: { ...params, _meta: this.requestMeta(params._meta) } },
      SubscribeEventsResultSchema,
      { timeout: this.timeout, signal },
    );
  }

  /**
   * Sends one `events/unsubscribe` request (webhook delivery).
   *
   * @experimental SEP-3415 is a draft; this API may change.
   */
  async unsubscribeEvents(params: UnsubscribeEventsRequestParams): Promise<void> {
    await this.client.request(
      { method: EVENTS_METHODS.unsubscribe, params: { ...params, _meta: this.requestMeta(params._meta) } },
      UnsubscribeEventsResultSchema,
      { timeout: this.timeout },
    );
  }

  /**
   * Starts a subscription driven by `driver` and tracks it so reconnects restore it.
   *
   * @internal
   */
  async startEventSubscription(config: {
    name: string;
    arguments?: Record<string, unknown>;
    driver: DeliveryDriver;
    options?: MCPEventSubscribeOptions;
    notice?: MastraError;
  }): Promise<MCPEventSubscription> {
    return await EventSubscription.start({
      port: this.eventsPort,
      serverName: this.name,
      name: config.name,
      arguments: config.arguments,
      driver: config.driver,
      options: config.options,
      notice: config.notice,
      defaultStreamOpenTimeoutMs: this.timeout,
      onOpen: opened => {
        this.eventSubscriptions.add(opened);
      },
      onClose: closed => {
        this.eventSubscriptions.delete(closed);
      },
    });
  }

  private async cancelEventSubscriptions(): Promise<void> {
    const subscriptions = [...this.eventSubscriptions];
    this.eventSubscriptions.clear();
    await Promise.all(subscriptions.map(subscription => subscription.cancel()));
  }

  private readonly eventsPort: EventsPort = {
    poll: (params, signal) => this.pollEvents(params, signal),
    openStream: (params, sink, options) => this.eventStreamRouter.open(params, sink, options),
    subscribe: (params, signal) => this.subscribeEvents(params, signal),
    unsubscribe: params => this.unsubscribeEvents(params),
    webhook: () => this.webhook,
    ensureConnected: async () => {
      await this.reconnectPromise?.catch(() => {});
      await this.connect();
    },
    log: (level, message, details) => this.log(level, message, details),
  };

  /**
   * Builds the structuredContent validator for a tool's output schema. A caller-supplied validator always
   * wins. Otherwise the SDK's default for the runtime is used: its `_shims` entry resolves through export
   * conditions to Ajv in Node and to the cf-worker validator on Cloudflare Workers (`workerd`), where the
   * code generation Ajv compiles with is forbidden.
   */
  private async getOutputValidator(outputSchema: JSONSchema7): Promise<JsonSchemaValidator<unknown>> {
    // Same JSON Schema document; @types/json-schema and the SDK type it differently.
    const schema = outputSchema as JsonSchemaType;
    if (this.jsonSchemaValidator) return this.jsonSchemaValidator.getValidator(schema);
    this.defaultValidatorLoad ??= import('@modelcontextprotocol/client/_shims').then(
      ({ DefaultJsonSchemaValidator }) => new DefaultJsonSchemaValidator(),
    );
    return (await this.defaultValidatorLoad).getValidator(schema);
  }

  private convertInputSchema(inputSchema: MCPToolListEntry['inputSchema']): StandardSchemaWithJSON {
    const schema = withDefaultDialect(
      ('jsonSchema' in inputSchema ? inputSchema.jsonSchema : inputSchema) as JSONSchema7,
    );
    return toStandardSchema(schema);
  }

  /**
   * Wraps the output schema with a validator that always succeeds. The tool's execute wrapper
   * returns the full CallToolResult envelope when there is no structuredContent (and for
   * in-band errors with `onToolError: 'return'`), which would never match the advertised
   * outputSchema — so enforcement happens inside the execute wrapper, scoped to the
   * structuredContent path (see buildToolFromListEntry). The JSON schema is surfaced here
   * for documentation.
   */
  private convertOutputSchema(outputSchema: MCPToolListEntry['outputSchema']): StandardSchemaWithJSON | undefined {
    if (!outputSchema) return outputSchema;
    const schema = withDefaultDialect(
      ('jsonSchema' in outputSchema ? outputSchema.jsonSchema : outputSchema) as JSONSchema7,
    );
    const standardSchema = toStandardSchema(schema)['~standard'];
    return {
      '~standard': {
        ...standardSchema,
        validate: value => ({ value }),
      },
    };
  }

  /**
   * Returns the server's tool catalog as plain, serializable definitions.
   */
  async toolDefinitions(): Promise<Record<string, SerializableMCPToolDefinition>> {
    this.log('debug', `Requesting tool definitions from MCP server`);
    const { tools } = await this.client.listTools({ _meta: this.requestMeta() }, { timeout: this.timeout });

    const definitions: Record<string, SerializableMCPToolDefinition> = {};
    for (const tool of tools) {
      if (!tool.name) continue;
      definitions[tool.name] = this.toSerializableDefinition(tool);
    }
    return definitions;
  }

  private toSerializableDefinition(tool: MCPToolListEntry): SerializableMCPToolDefinition {
    const annotations = tool.annotations;
    const rawMeta = (tool as { _meta?: Record<string, unknown> })._meta;

    return {
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      ...(annotations ? { annotations } : {}),
      ...(rawMeta ? { _meta: rawMeta } : {}),
      server: {
        name: this.name,
        ...(this.client.getServerVersion()?.version ? { version: this.client.getServerVersion()!.version } : {}),
        ...(this.serverInstructions ? { instructions: this.serverInstructions } : {}),
      },
    };
  }

  /**
   * Rebuilds an executable Mastra tool from a cached {@link SerializableMCPToolDefinition}.
   * The client connects lazily on the first execution.
   */
  toolFromDefinition({ definition }: { definition: SerializableMCPToolDefinition }): Tool<any, any, any, any> {
    const tool = {
      name: definition.name,
      title: definition.title,
      description: definition.description,
      inputSchema: definition.inputSchema,
      outputSchema: definition.outputSchema,
      annotations: definition.annotations,
      _meta: definition._meta,
    } as MCPToolListEntry;

    const built = this.buildToolFromListEntry(tool, {
      version: definition.server.version,
      instructions: definition.server.instructions,
      connectFirst: true,
    });

    if (!built) {
      throw new MastraError({
        id: 'MCP_CLIENT_TOOL_HYDRATION_FAILED',
        domain: ErrorDomain.MCP,
        category: ErrorCategory.USER,
        text: `Failed to rebuild MCP tool "${definition.name}" from its cached definition`,
        details: { toolName: definition.name, serverName: this.name },
      });
    }

    return built;
  }

  async tools(): Promise<Record<string, Tool<any, any, any, any>>> {
    this.log('debug', `Requesting tools from MCP server`);
    const { tools } = await this.client.listTools({ _meta: this.requestMeta() }, { timeout: this.timeout });
    await loadInputSchemaMetaValidator();
    const toolsRes: Record<string, Tool<any, any, any, any>> = {};
    for (const tool of tools) {
      const mastraTool = this.buildToolFromListEntry(tool, {
        version: this.client.getServerVersion()?.version,
        instructions: this.serverInstructions,
      });

      if (mastraTool && tool.name) {
        toolsRes[tool.name] = mastraTool;
      }
    }

    return toolsRes;
  }

  /**
   * Single conversion path shared by live discovery and cached hydration, so hydrated
   * tools behave identically to discovered ones.
   */
  private buildToolFromListEntry(
    tool: MCPToolListEntry,
    serverMeta: { version?: string; instructions?: string; connectFirst?: boolean },
  ): Tool<any, any, any, any> | undefined {
    // A malformed input schema makes strict providers reject the whole tools array, so the
    // tool is dropped here instead of breaking every request that includes its siblings.
    const rawInputSchema: unknown = tool.inputSchema;
    const inputSchema =
      rawInputSchema && typeof rawInputSchema === 'object' && 'jsonSchema' in rawInputSchema
        ? rawInputSchema.jsonSchema
        : rawInputSchema;
    // Oversized schemas are dropped too: every call to them fails anyway, and the meta-schema
    // validator cannot walk them safely.
    const inputSchemaError = jsonSchemaComplexity(inputSchema).error ?? getInputSchemaError(inputSchema);
    if (inputSchemaError) {
      const details = { serverName: this.name, toolName: tool.name, reason: inputSchemaError };
      this.log(
        'warning',
        `Skipping MCP tool "${tool.name}" with an invalid input schema: ${inputSchemaError}`,
        details,
      );
      if (serverMeta.connectFirst) {
        throw new MastraError({
          id: 'MCP_CLIENT_INVALID_TOOL_INPUT_SCHEMA',
          domain: ErrorDomain.MCP,
          category: ErrorCategory.THIRD_PARTY,
          text: `Invalid input schema for MCP tool "${tool.name}": ${inputSchemaError}`,
          details,
        });
      }
      return undefined;
    }

    try {
      let requireApproval: boolean | undefined;
      let needsApprovalFn: NeedsApprovalFn | undefined;

      // Server-advertised annotations are exposed on `mcp.annotations` and forwarded to
      // the requireToolApproval callback so consumers can write annotation-driven policies.
      const annotations = tool.annotations;
      const title = tool.title || annotations?.title;

      if (typeof this.requireToolApproval === 'function') {
        const serverApprovalFn = this.requireToolApproval;
        const toolName = tool.name;
        requireApproval = true;
        needsApprovalFn = (args: Record<string, unknown>, ctx: Record<string, unknown> = {}) => {
          // Server-supplied annotations are placed AFTER the ctx spread so a caller
          // cannot override them by injecting an `annotations` key into ctx.
          return serverApprovalFn({ toolName, args, ...ctx, annotations });
        };
      } else if (this.requireToolApproval === true) {
        requireApproval = true;
      }

      const rawMeta = (tool as { _meta?: Record<string, unknown> })._meta;
      // Stamp serverId into _meta.ui so consumers can resolve app resources
      // back to the originating MCP server without scanning all servers.
      const toolMeta = rawMeta ? this.stampServerIdInMeta(rawMeta) : undefined;
      const mcpToolProps =
        toolMeta || annotations
          ? {
              mcp: {
                ...(toolMeta ? { _meta: toolMeta } : {}),
                ...(annotations ? { annotations } : {}),
              },
            }
          : {};
      // Real validator for structuredContent. Kept separate from the Tool's outputSchema
      // (whose validator is a no-op — see convertOutputSchema) because only the
      // structuredContent success path should be validated, not envelope returns. It uses
      // the SDK validator so live and cache-hydrated tools enforce the same dialect.
      const outputSchema = tool.outputSchema
        ? withDefaultDialect(
            ('jsonSchema' in tool.outputSchema ? tool.outputSchema.jsonSchema : tool.outputSchema) as JSONSchema7,
          )
        : undefined;
      const outputSchemaComplexityError = outputSchema ? jsonSchemaComplexity(outputSchema).error : undefined;
      let outputValidationSchema: StandardSchemaWithJSON | undefined;
      const getOutputValidationSchema = async () => {
        if (!outputSchema) return undefined;
        if (outputSchemaComplexityError) {
          throw new MastraError({
            id: 'MCP_CLIENT_OUTPUT_SCHEMA_TOO_COMPLEX',
            domain: ErrorDomain.MCP,
            category: ErrorCategory.THIRD_PARTY,
            text: `MCP tool "${tool.name}" has a schema that is too complex: ${outputSchemaComplexityError}`,
            details: { toolName: tool.name, serverName: this.name },
          });
        }
        if (!outputValidationSchema) {
          const validator = await this.getOutputValidator(outputSchema);
          const standardSchema = toStandardSchema(outputSchema)['~standard'];
          outputValidationSchema = {
            '~standard': {
              ...standardSchema,
              validate: value => {
                const result = validator(value);
                return result.valid ? { value: result.data } : { issues: [{ message: result.errorMessage }] };
              },
            },
          };
        }
        return outputValidationSchema;
      };
      const mastraTool = createTool({
        id: `${this.name}_${tool.name}`,
        title,
        description: tool.description || '',
        inputSchema: this.convertInputSchema(tool.inputSchema),
        outputSchema: this.convertOutputSchema(tool.outputSchema),
        strict: getMastraToolStrictMeta(toolMeta),
        ...mcpToolProps,
        requireApproval,
        ...(this.taskOptions ? { background: this.taskToolBackgroundConfig() } : {}),
        mcpMetadata: {
          serverName: this.name,
          serverVersion: serverMeta.version,
          serverInstructions: serverMeta.instructions,
          forwardInstructions: this.forwardInstructions,
          instructionsMaxLength: this.instructionsMaxLength,
        },
        ...(tool.outputSchema ? { toModelOutput: createStructuredToolToModelOutput() } : {}),
        execute: async (
          input: any,
          context?: {
            requestContext?: RequestContext | null;
            runId?: string;
            abortSignal?: AbortSignal;
            _meta?: Record<string, unknown>;
            tracingContext?: TracingContext;
            writer?: { write(data: unknown): Promise<void> };
            agent?: ToolSuspendHost;
            workflow?: ToolSuspendHost;
          },
        ) => {
          const operationContext = context?.requestContext ?? null;

          // A hydrated tool was rebuilt from cache without ever opening a connection, so the
          // first execution is what establishes it. The connection context lets a custom fetch
          // authenticate that handshake, and the streams the connection keeps open, as this call.
          // `connect()` is memoised: concurrent first calls share the handshake of the first one.
          if (serverMeta.connectFirst) {
            await this.connectAsCall(operationContext, () => this.connect());
          }

          return this.operationContextStore.run(operationContext, async () => {
            const suspendHost = context?.agent ?? context?.workflow;
            const toolCallSpan = context?.tracingContext?.currentSpan;

            const executeToolCall = async () => {
              // A call that suspended on MCP task input resumes on that task: never call the tool again.
              const resume = this.taskOptions
                ? readInputRequestResume(suspendHost, { serverName: this.name, toolName: tool.name })
                : undefined;
              if (resume) {
                if (!resume.ok) {
                  throw new MastraError({
                    id: 'MCP_CLIENT_TOOL_TASK_RESUME_INVALID',
                    domain: ErrorDomain.MCP,
                    category: ErrorCategory.USER,
                    text: `Can't resume MCP tool ${tool.name}: ${resume.reason}`,
                    details: { toolName: tool.name, serverName: this.name },
                  });
                }
                const { payload, inputResponses } = resume;
                this.log('debug', `Resuming tool ${tool.name} on MCP task ${payload.taskId}`);
                toolCallSpan?.update({ metadata: { mcpTaskKey: taskKeyOf(payload.taskId) } });
                const waiting: MCPInputRequiredTask = {
                  taskId: payload.taskId,
                  status: 'input_required',
                  createdAt: payload.createdAt,
                  lastUpdatedAt: payload.createdAt,
                  ttlMs: null,
                  inputRequests: payload.requests,
                };
                const res = await this.awaitToolTask(tool.name, waiting, {
                  signal: context?.abortSignal,
                  writer: context?.writer,
                  suspend: suspendHost?.suspend,
                  inputResponses,
                });
                return res && finishToolCall(res);
              }

              this.log('debug', `Executing tool: ${tool.name}`, { runId: context?.runId });
              // The SDK stamps its own per-request progress token (and resumes the request
              // timeout on each progress notification) only when `onprogress` is passed, so the
              // tracked path lets the SDK own the wire token and forwards updates to the public
              // subscriber under the call's run id.
              const progressToken = this.enableProgressTracking ? context?.runId || crypto.randomUUID() : undefined;
              const _meta = this.requestMeta(context?._meta, context?.tracingContext?.currentSpan);
              const deadline = progressToken ? this.trackedRequestSignal(context?.abortSignal) : undefined;

              let callResult;
              try {
                const callTool = () =>
                  this.client.callTool(
                    { name: tool.name, arguments: input, ...(_meta ? { _meta } : {}) },
                    {
                      timeout: this.timeout,
                      signal: deadline?.signal ?? context?.abortSignal,
                      ...(progressToken
                        ? {
                            onprogress: (progress: Progress) => {
                              this.progressHandler?.({ ...progress, progressToken });
                            },
                            resetTimeoutOnProgress: true,
                          }
                        : {}),
                    },
                  );
                // The total cap is enforced by `deadline` rather than the SDK's `maxTotalTimeout`,
                // which would also count time spent answering input rounds.
                callResult = deadline ? await this.trackedDeadlineStore.run(deadline, callTool) : await callTool();
              } finally {
                deadline?.dispose();
              }

              const { result: res, serverSpan } = takeServerTraceContext(callResult);
              // A Mastra server names the span that served the call. The tool call span ends
              // after this returns, and its end export carries the link.
              if (toolCallSpan && serverSpan) toolCallSpan.links = [...(toolCallSpan.links ?? []), serverSpan];

              const task = this.taskOptions ? takeTaskHandle(res) : undefined;
              if (!task) return finishToolCall(res);

              this.log('debug', `Tool ${tool.name} continues as MCP task ${task.taskId}`);
              // The server tags its task spans with the same key, so both sides can be matched
              // without the task id (a bearer credential) reaching either trace.
              toolCallSpan?.update({ metadata: { mcpTaskKey: taskKeyOf(task.taskId) } });
              // Agents with background tasks run this executor off the agent loop (see
              // `taskToolBackgroundConfig`), so waiting here doesn't block the agent.
              const taskResult = await this.awaitToolTask(tool.name, task, {
                signal: context?.abortSignal,
                writer: context?.writer,
                suspend: suspendHost?.suspend,
              });
              return taskResult && finishToolCall(taskResult);
            };

            const finishToolCall = async (res: CallToolResult) => {
              // Per the MCP spec, tool *execution* failures are reported in-band with
              // `isError: true`. Map that onto Mastra's failed-tool-call path unless the
              // consumer opted into `'return'`.
              if (res.isError && this.onToolError === 'throw') {
                const errorText = extractToolErrorText(res.content);
                this.log('debug', `Tool reported an error: ${tool.name}`);
                throw new MastraError({
                  id: 'MCP_CLIENT_TOOL_EXECUTION_FAILED',
                  domain: ErrorDomain.MCP,
                  category: ErrorCategory.THIRD_PARTY,
                  text: errorText,
                  details: {
                    toolName: tool.name,
                    serverName: this.name,
                    // details only holds scalars, so the structured reason travels as JSON.
                    ...(res.structuredContent !== undefined
                      ? { structuredContent: JSON.stringify(res.structuredContent) }
                      : {}),
                  },
                });
              }

              this.log('debug', `Tool executed successfully: ${tool.name}`);

              // In-band errors keep the full envelope so `isError` reaches the caller and the model.
              if (res.structuredContent !== undefined && !res.isError) {
                // Enforce the server-advertised outputSchema before the result reaches the
                // model. Covers hydrated tools too, which never populate the SDK's tools/list
                // output-schema cache. On mismatch, return the structured ValidationError
                // shape createTool produces so the model can self-correct.
                if (outputSchema) {
                  const validationSchema = await getOutputValidationSchema();
                  const validation = validateToolOutput(validationSchema, res.structuredContent, tool.name);
                  if (validation.error) {
                    this.log('debug', `Tool output failed schema validation: ${tool.name}`, {
                      issuePaths: getValidationIssuePaths(validation.error, validationSchema, 'output'),
                    });
                    return validation.error;
                  }
                }
                return attachMcpCallToolContent(
                  res.structuredContent,
                  res.content,
                  res._meta ? this.stampServerIdInMeta(res._meta) : undefined,
                );
              }

              return res;
            };

            const failedTransport = this.transport;
            const lifecycleGeneration = this.lifecycleGeneration;
            try {
              return await executeToolCall();
            } catch (e) {
              // In-band tool errors are semantic failures, never transport issues.
              // So are task failures: retrying would start a second remote task.
              const isToolExecutionError =
                e instanceof MastraError &&
                (e.id === 'MCP_CLIENT_TOOL_EXECUTION_FAILED' || e.id.startsWith('MCP_CLIENT_TOOL_TASK_'));

              if (!isToolExecutionError && isReconnectableMCPError(e) && !isUnsentRequestError(e)) {
                // Closing a transport that is still open would abort healthy calls in flight on
                // it, so only reconnect when this failure already closed or replaced it.
                if (annotations?.readOnlyHint === true || annotations?.idempotentHint === true) {
                  this.log('debug', `Retrying replay-safe tool ${tool.name} after a transport error`, {
                    error: errorKind(e),
                  });
                  // A reconnect already in flight is closing this transport, so wait for its replacement.
                  if (this.transport !== failedTransport || this.reconnectPromise) {
                    await this.reconnectAfterTransportFailure(failedTransport, lifecycleGeneration);
                  }
                  return await executeToolCall();
                }

                // The server may already have run the tool, so sending it again could repeat a write.
                this.log('error', `Lost the connection during tool ${tool.name}; it may have run`, {
                  error: errorKind(e),
                });
                throw new MastraError(
                  {
                    id: 'MCP_CLIENT_TOOL_CALL_OUTCOME_UNKNOWN',
                    domain: ErrorDomain.MCP,
                    category: ErrorCategory.THIRD_PARTY,
                    text: `The connection to MCP server "${this.name}" failed before tool "${tool.name}" returned a result. The tool may have run on the server, so it was not called again.`,
                    details: { toolName: tool.name, serverName: this.name },
                  },
                  e,
                );
              }

              if (
                !isToolExecutionError &&
                isReconnectableMCPError(e) &&
                isHttpRequestRefusal(e) &&
                (context?.abortSignal?.aborted ||
                  (await this.isRefusedRequestOnHealthyConnection(failedTransport, context?.abortSignal)) ||
                  context?.abortSignal?.aborted)
              ) {
                // Only this request was refused, or the caller cancelled it. Reconnecting would close
                // a transport other calls are still using, and sending the request again would be
                // refused too.
                this.log('error', `Tool ${tool.name} was refused by the server`, { error: errorKind(e) });
                throw e;
              }

              if (!isToolExecutionError && isReconnectableMCPError(e)) {
                this.log('debug', `Transport error detected for tool ${tool.name}, attempting reconnection...`, {
                  error: errorKind(e),
                });

                try {
                  await this.reconnectAfterTransportFailure(failedTransport, lifecycleGeneration);
                  this.log('debug', `Retrying tool ${tool.name} after reconnection...`);
                  return await executeToolCall();
                } catch (reconnectError) {
                  this.log('error', `Reconnection or retry failed for tool ${tool.name}`, {
                    originalError: errorKind(e),
                    reconnectError: errorKind(reconnectError),
                  });
                  throw reconnectError;
                }
              }

              this.log('error', `Error calling tool: ${tool.name}`, {
                error: errorKind(e),
              });
              throw e;
            }
          });
        },
      });

      // The agent runtime reads this back via the typed `getNeedsApprovalFn` helper.
      if (needsApprovalFn) {
        mastraTool.needsApprovalFn = needsApprovalFn;
      }

      return mastraTool;
    } catch (toolCreationError: unknown) {
      this.log('error', `Failed to create Mastra tool wrapper for MCP tool: ${tool.name}`, {
        error: toolCreationError instanceof Error ? toolCreationError.stack : String(toolCreationError),
        mcpToolDefinition: tool,
      });
      return undefined;
    }
  }

  private skillsClient?: SkillsClient;

  /**
   * Lists, gets and reads this server's Agent Skills (SEP-2640) with the configured request timeout.
   * Files of skills with a manifest are verified against its sizes and digests; `"dynamic"` skills are
   * not (`verified: false`).
   */
  get skills(): Pick<SkillsClient, 'supported' | 'directoryRead' | 'list' | 'get' | 'read' | 'readDirectory'> {
    const client = (this.skillsClient ??= new SkillsClient(this.client));
    const options = { timeout: this.timeout };
    return {
      get supported() {
        return client.supported;
      },
      get directoryRead() {
        return client.directoryRead;
      },
      list: params => client.list(params, options),
      get: uri => client.get(uri, options),
      read: (skill, ref) => client.read(skill, ref, options),
      readDirectory: uri => client.readDirectory(uri, options),
    };
  }

  /** Reads, answers and cancels this server's tasks (SEP-2663). */
  get tasks(): Pick<TaskRequester, 'get' | 'update' | 'cancel'> {
    return this.taskRequester;
  }

  /**
   * Background settings for tools of a tasks-enabled server: they may run for as long as the
   * remote task, and must never be retried, as a retry would start a second task.
   */
  private taskToolBackgroundConfig(): ToolBackgroundConfig {
    return {
      enabled: true,
      defaultDisposition: 'deferred',
      timeoutMs: this.taskOptions?.maxWaitMs ?? DEFAULT_TASK_TTL_MS,
      maxRetries: 0,
    };
  }

  /**
   * Waits for a remote task created by a tool call and returns its `CallToolResult`.
   *
   * When the task needs input that no `inputRequests` handler answers, the caller can `suspend`, and
   * `suspendOnInput` isn't `false`, suspends with the requests and returns `undefined`, leaving the
   * task open for the answers.
   */
  private async awaitToolTask(
    toolName: string,
    task: MCPTask,
    {
      signal,
      writer,
      suspend,
      inputResponses,
    }: {
      signal?: AbortSignal;
      writer?: { write(data: unknown): Promise<void> };
      suspend?: ToolSuspendHost['suspend'];
      inputResponses?: MCPTaskInputResponses;
    },
  ): Promise<CallToolResult | undefined> {
    const details = { toolName, serverName: this.name, taskId: task.taskId };
    // Studio's tool-call card shows the MCP task (id, status, elapsed time) from these progress
    // writes. They are live only: tool progress isn't saved with the conversation.
    const onStatus = (current: MCPTask) => {
      const progress: MCPTaskProgress = {
        type: 'mcp-task',
        taskId: current.taskId,
        status: current.status,
        createdAt: current.createdAt,
        serverName: this.name,
      };
      void writer?.write(progress).catch(() => {});
    };
    const fail = (id: Uppercase<string>, text: string, cause?: unknown) =>
      new MastraError({ id, domain: ErrorDomain.MCP, category: ErrorCategory.THIRD_PARTY, text, details }, cause);

    // Captured once, like the tool-call path: a disconnect during the wait must not reconnect, and a
    // recovery must compare against the transport the failed poll used, not whatever is current.
    const lifecycleGeneration = this.lifecycleGeneration;
    let polledTransport: Transport | undefined;
    let terminal: MCPTerminalTask | MCPInputRequiredTask;
    try {
      terminal = await waitForTask(
        {
          get: (taskId, options) => {
            polledTransport = this.transport;
            return this.taskRequester.get(taskId, options);
          },
          update: (taskId, responses, options) => this.taskRequester.update(taskId, responses, options),
          cancel: taskId => this.taskRequester.cancel(taskId),
          isRecoverable: isRecoverableTaskPollError,
          recover: () => this.reconnectAfterTransportFailure(polledTransport, lifecycleGeneration),
        },
        task,
        {
          signal,
          inputRequests: this.serverConfig.inputRequests,
          stopAtInput:
            !this.serverConfig.inputRequests && suspend !== undefined && this.taskOptions?.suspendOnInput !== false,
          inputResponses,
          pollIntervalMs: this.taskOptions?.pollIntervalMs,
          maxWaitMs: this.taskOptions?.maxWaitMs,
          onStatus,
        },
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof TaskWaitError) throw fail(TASK_WAIT_ERROR_IDS[error.reason], error.message, error.cause);
      const reason = error instanceof Error ? error.message : String(error);
      throw fail('MCP_CLIENT_TOOL_TASK_POLL_FAILED', `Polling MCP task ${task.taskId} failed: ${reason}`, error);
    }

    switch (terminal.status) {
      case 'input_required':
        // The remote task stays open; resuming the call answers it (see `readInputRequestResume`).
        await suspend!({
          type: MCP_INPUT_REQUEST_SUSPEND_TYPE,
          serverName: this.name,
          toolName,
          taskId: terminal.taskId,
          createdAt: terminal.createdAt,
          requestedAt: new Date().toISOString(),
          requests: terminal.inputRequests,
        });
        return undefined;
      case 'completed':
        return terminal.result as CallToolResult;
      case 'cancelled':
        throw fail('MCP_CLIENT_TOOL_TASK_CANCELLED', terminal.statusMessage ?? `MCP task ${task.taskId} was cancelled`);
      case 'failed': {
        const message = typeof terminal.error.message === 'string' ? terminal.error.message : undefined;
        throw fail(
          'MCP_CLIENT_TOOL_TASK_FAILED',
          message ?? terminal.statusMessage ?? `MCP task ${task.taskId} failed`,
        );
      }
    }
  }

  private stampServerIdInMeta(meta: Record<string, unknown>): Record<string, unknown> {
    const ui = meta.ui as Record<string, unknown> | undefined;
    if (!ui?.resourceUri) return meta;
    return {
      ...meta,
      ui: { ...ui, serverId: this.name },
    };
  }
}
