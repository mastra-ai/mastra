import type { MCPServerConfig as CoreMCPServerConfig } from '@mastra/core/mcp';
import type { RequestContext } from '@mastra/core/request-context';
import type { StandardSchemaWithJSON } from '@mastra/core/schema';
import type { MCPServerContext } from '@mastra/core/tools';
import type { McpUiResourceMeta } from '@modelcontextprotocol/ext-apps';
import type {
  CacheHint,
  CallToolResult,
  InputRequiredResult,
  Prompt,
  PromptMessage,
  Resource,
  ResourceTemplateType,
} from '@modelcontextprotocol/server';

/** The only protocol revision `@mastra/mcp` serves. */
export const MCP_PROTOCOL_VERSION = '2026-07-28' as const;

/** Operations whose results can advertise cache hints. */
export type MCPServerCacheableMethod =
  | 'tools/list'
  | 'prompts/list'
  | 'resources/list'
  | 'resources/templates/list'
  | 'resources/read'
  | 'server/discover';

/** Cache hints (`ttlMs` / `cacheScope`) advertised on cacheable results, keyed by operation. */
export type MCPServerCacheHints = Partial<Record<MCPServerCacheableMethod, CacheHint>>;

/** What `MCPServerToolResultOptions.transform` receives for a tool call that completed. */
export interface MCPServerToolResultContext {
  /** The name the tool is served under, e.g. `readFile` or `ask_researcher`. */
  toolName: string;
  /** The value the tool returned. */
  output: unknown;
  /** The result the server would send, after `modelOutput` mapping when it is on. */
  result: CallToolResult;
  /** The request context the tool ran with. */
  requestContext: RequestContext;
  /**
   * Whether the caller is served MCP Apps, so a host renders the tool's linked app with this result.
   * Hosts give the model `content` and the app `structuredContent` and `_meta`, so an app-linked tool
   * can send the model a summary and the app the full output. Always `false` for the result of a tool
   * task, since a client polling a task may not render the app; the app link stays for callers that do.
   */
  apps: boolean;
}

/** Controls how a tool's return value becomes the `CallToolResult` an MCP client receives. */
export interface MCPServerToolResultOptions {
  /**
   * Build the result content from each tool's `toModelOutput`, the same output a Mastra agent
   * sends to its model. Text becomes text blocks, image and audio media become `image` and `audio`
   * blocks, and other media become embedded resources. Tools with an `outputSchema` keep their
   * `structuredContent` and JSON text block; the mapped blocks follow it.
   *
   * Defaults to `false`: the output is sent as JSON text. The default becomes `true` in the next
   * major version; set `false` explicitly to keep today's output.
   */
  modelOutput?: boolean;
  /**
   * Rewrites the result of every tool call that completed, including agent and workflow tools,
   * before it is sent. Return `undefined` to keep `result`. Not called for thrown errors or for
   * workflow tasks. If it throws, the client receives the tool error result.
   */
  transform?: (context: MCPServerToolResultContext) => CallToolResult | undefined | Promise<CallToolResult | undefined>;
}

/**
 * Protocol context handed to resource and prompt callbacks: the same object tools
 * receive as `context.mcp.extra` (cancellation signal, request id, `_meta`, auth).
 */
export type MCPRequestHandlerExtra = MCPServerContext;

/**
 * Request-scoped context handed to resource and prompt callbacks.
 *
 * `extra` carries the protocol facilities of the current request and
 * `requestContext` the trusted application context (`authInfo`, mapped `user`).
 * `suspend`, `resumeData` and `suspendPayload` are the same continuation vocabulary
 * tools use: calling `suspend(payload)` ends the request as `input_required`; the
 * continuation re-enters with the client's answer in `resumeData` and the payload it
 * suspended with in `suspendPayload`.
 */
export interface MCPServerRequest<TSuspend = unknown, TResume = unknown> {
  extra: MCPRequestHandlerExtra;
  requestContext: RequestContext;
  suspend: (payload: TSuspend) => Promise<void>;
  resumeData?: TResume;
  suspendPayload?: TSuspend;
}

/** The argument being completed and the values of arguments the client has already resolved. */
export interface MCPServerCompletionRequest {
  /** The argument (prompt argument or URI template variable) being completed. */
  argument: { name: string; value: string };
  /** Earlier arguments of the same prompt or template, by name. */
  context?: { arguments?: Record<string, string> };
  extra: MCPRequestHandlerExtra;
  requestContext: RequestContext;
}

/**
 * Suggestions for an argument, ranked by relevance. At most 100 values are sent; extra
 * values are dropped and `hasMore` is set.
 */
export interface MCPServerCompletion {
  values: string[];
  /** Total number of matches, which may exceed the values returned. */
  total?: number;
  /** Whether more matches exist beyond the values returned. Implied when `total` exceeds the values sent. */
  hasMore?: boolean;
}

/** Completes an argument of a listed prompt (`ref/prompt`). */
export type MCPServerPromptCompleteCallback = (
  params: { name: string } & MCPServerCompletionRequest,
) => Promise<MCPServerCompletion>;

/**
 * Completes a variable of a listed resource template (`ref/resource`). `uri` is the template's `uriTemplate`,
 * even when the client referenced the template by a concrete URI that matches it.
 */
export type MCPServerResourceCompleteCallback = (
  params: { uri: string } & MCPServerCompletionRequest,
) => Promise<MCPServerCompletion>;

/** Content for an MCP resource, either text or binary (base64-encoded). */
export type MCPServerResourceContent = { text?: string } | { blob?: string };

export type MCPServerResourceContentCallback = (
  params: { uri: string } & MCPServerRequest,
) => Promise<MCPServerResourceContent | MCPServerResourceContent[] | void>;

/** Configuration for MCP server resource handling. */
export type MCPServerResources = {
  listResources: (params: { extra: MCPRequestHandlerExtra; requestContext: RequestContext }) => Promise<Resource[]>;
  getResourceContent: MCPServerResourceContentCallback;
  resourceTemplates?: (params: {
    extra: MCPRequestHandlerExtra;
    requestContext: RequestContext;
  }) => Promise<ResourceTemplateType[]>;
  /**
   * Suggests values for a variable of one of the caller's `resourceTemplates`
   * (`completion/complete` with a `ref/resource`). Setting it, or `prompts.complete`,
   * declares the `completions` capability.
   */
  complete?: MCPServerResourceCompleteCallback;
  /**
   * Shape of the answer a suspended `getResourceContent` expects. Required for
   * `suspend` to be usable; it must describe a flat object of primitives because it
   * becomes the form the client fills in.
   */
  resumeSchema?: StandardSchemaWithJSON;
};

export type MCPServerPromptMessagesCallback = (
  params: { name: string; args?: Record<string, unknown> } & MCPServerRequest,
) => Promise<PromptMessage[] | void>;

/** Configuration for MCP server prompt handling. */
export type MCPServerPrompts = {
  listPrompts: (params: { extra: MCPRequestHandlerExtra; requestContext: RequestContext }) => Promise<Prompt[]>;
  getPromptMessages?: MCPServerPromptMessagesCallback;
  /**
   * Suggests values for an argument of one of the caller's listed prompts
   * (`completion/complete` with a `ref/prompt`). Setting it, or `resources.complete`,
   * declares the `completions` capability.
   */
  complete?: MCPServerPromptCompleteCallback;
  /** Shape of the answer a suspended `getPromptMessages` expects; see `MCPServerResources.resumeSchema`. */
  resumeSchema?: StandardSchemaWithJSON;
};

/**
 * Integrity protection for continuation state. `requestState` round-trips through
 * the client on every `input_required` round: the server signs it with `key` so a
 * tampered, expired or foreign envelope is rejected before any handler runs.
 *
 * Every instance that may answer a continuation must share the same key (set it from
 * the environment in multi-instance and serverless deployments). Without a key the
 * server generates one per process and continuations only succeed on that process.
 *
 * The envelope is bound to the authenticated caller. On a server without
 * authorization every caller shares one anonymous principal, so a `requestState`
 * acts as a bearer credential for its round until `ttlSeconds` elapse.
 */
export interface MCPServerRequestStateOptions {
  /** HMAC key, at least 32 bytes. */
  key?: string | Uint8Array;
  /** How long a suspended round stays answerable. Defaults to 600 seconds. */
  ttlSeconds?: number;
}

/** Request-security options accepted by `startHTTP`. */
export interface MCPServerHTTPRequestOptions {
  /**
   * Check the `Host` header against `allowedHosts` and the `Origin` header against
   * `allowedOrigins` before handling the request. A check only runs when its list is
   * non-empty; a rejected request receives a `403` JSON-RPC error.
   */
  enableDnsRebindingProtection?: boolean;
  /** Hostnames accepted in the `Host` header. Ports are ignored when matching. */
  allowedHosts?: string[];
  /**
   * Origins accepted in the `Origin` header. Only the hostname is compared, and
   * requests without an `Origin` header pass because non-browser clients don't send one.
   */
  allowedOrigins?: string[];
}

export type MCPAuthInfoToUserMapper = NonNullable<CoreMCPServerConfig['mapAuthInfoToUser']>;

export type { Prompt, PromptMessage, Resource, ResourceTemplateType as ResourceTemplate, InputRequiredResult };

/** Configuration for a single MCP App resource served under the `ui://` scheme. */
export interface AppResource {
  name: string;
  description?: string;
  html?: string;
  htmlPath?: string;
  meta?: McpUiResourceMeta;
}

/** Map of `ui://` URIs to their app resource configurations. */
export type AppResources = Record<string, AppResource>;
