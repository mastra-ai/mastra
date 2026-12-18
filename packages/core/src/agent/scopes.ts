import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_SCOPES_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../request-context';
import type { MastraUser } from '../types/user';
import { getRequestUser } from '../utils/dynamic-argument';

/**
 * Scope types Memory reads as the run's identity. Every other scope type is
 * arbitrary: Core passes it through without giving it meaning.
 */
const IDENTITY_SCOPE_TYPES = new Set(['resource', 'thread']);

const SCOPE_TYPE_PATTERN = /^[a-z][a-z0-9_-]*$/;

export type AgentScopesSnapshot = {
  resourceId?: string;
  threadId?: string;
  /**
   * The full scope set the suspended run resolved, including identity scopes. Present (even
   * empty) means this is a resume: the set is authoritative and Agent configuration is ignored.
   */
  scopes?: readonly string[];
};

/**
 * The Agent `scopes` option: a static list added to the run's incoming scopes, or a function that
 * receives the incoming scopes and returns the run's final set.
 * @experimental
 */
export type AgentScopesConfig<TRequestContext = unknown> =
  | string[]
  | ((args: {
      /** The run's incoming scopes: the call's `scopes`, `defaultOptions.scopes` and `mastra__scopes`. */
      scopes: string[];
      requestContext: RequestContext<TRequestContext>;
      mastra?: any;
      /** The authenticated end user, when the request has one. */
      user?: MastraUser;
    }) => string[] | Promise<string[]>);

/**
 * Applies an Agent's `scopes` option to a run's incoming scopes: no option keeps them, a static
 * list adds to them, a function replaces them with what it returns.
 */
export async function applyAgentScopesConfig<TRequestContext>(
  config: AgentScopesConfig<TRequestContext> | undefined,
  args: { scopes: string[]; requestContext: RequestContext<TRequestContext>; mastra?: unknown },
): Promise<string[]> {
  if (config === undefined) return args.scopes;
  if (typeof config !== 'function') return [...args.scopes, ...config];
  return config({ ...args, user: getRequestUser(args.requestContext) });
}

export type ResolveAgentScopesInput = {
  requestContext?: RequestContext;
  /**
   * The run's scopes after the Agent's `scopes` option ran on the incoming scopes (see
   * `incomingAgentScopes`). When given, it is the run's final set: request-context and call scopes
   * are not added again, but every `resource:`/`thread:` scope among them must still be in it.
   * Ignored on resume.
   */
  agentScopes?: readonly string[];
  /**
   * The incoming scopes `agentScopes` was computed from (see {@link incomingAgentScopes}), including
   * `defaultOptions.scopes`. Every `resource:`/`thread:` scope in it must survive the Agent's
   * function.
   */
  incomingScopes?: readonly string[];
  /** Scopes passed on the call. */
  callScopes?: readonly string[];
  memory?: { resource?: string; thread?: string | { id: string } };
  resourceId?: string;
  threadId?: string;
  snapshot?: AgentScopesSnapshot;
  /**
   * The Mastra instance running the agent. When it has a registered server that does not keep
   * request bodies from supplying scopes, scopes from the call and the request context are refused.
   */
  mastra?: { getMastraServer?(): unknown };
};

export type ResolvedAgentScopes = {
  /** The run's full scope set, identity scopes included. */
  scopes: string[];
  resourceId?: string;
  threadId?: string;
};

/**
 * `mastra__scopes` values Core wrote onto a run's derived context. Nested runs (sub-agents,
 * Subconscious, tools calling agents) receive these, and they stay trusted behind an older server
 * because a request body cannot produce an object in this set.
 */
const runScopeValues = new WeakSet<object>();

function markRunScopes(scopes: string[]): string[] {
  runScopeValues.add(scopes);
  return scopes;
}

/** Sets `mastra__scopes` to scopes a run derived, marking them as written by Core. */
export function setRunAgentScopes(requestContext: RequestContext<any>, scopes: readonly string[]): void {
  requestContext.set(MASTRA_SCOPES_KEY, markRunScopes([...scopes]));
}

/**
 * The run's non-identity scopes, as Core wrote them onto the run's request context. Scopes a host
 * or server supplies (agent config, call `scopes`, a `mastra__scopes` key on the caller's request
 * context) are honored when the run starts, by `resolveAgentScopes`. This reader is for code
 * running inside the run (tools, processors): it returns `[]` unless `mastra__scopes` is the exact
 * array Core marked, so an array written or replaced after resolution gives the run nothing.
 */
export function getRunAgentScopes(requestContext: { get(key: string): unknown } | undefined): string[] {
  const scopes = requestContext?.get(MASTRA_SCOPES_KEY);
  if (!Array.isArray(scopes) || !runScopeValues.has(scopes)) return [];
  return [...(scopes as string[])];
}

export const CAPTURE_DURABLE_TOOL_REQUEST_CONTEXT = Symbol('captureDurableToolRequestContext');

export interface DurableRunScopeGrant {
  version: 1;
  scopes: string[];
}

/** Only Core's durable state, never a raw request context entry, can restore trust. */
export function readDurableRunScopeGrant(grant: unknown): string[] {
  if (!grant || typeof grant !== 'object' || !('version' in grant) || grant.version !== 1) return [];
  const scopes = 'scopes' in grant ? grant.scopes : undefined;
  return Array.isArray(scopes) && scopes.every(scope => typeof scope === 'string') ? scopes : [];
}

export function intersectDurableRunScopeGrants(ceiling: unknown, ...checkpoints: unknown[]): DurableRunScopeGrant {
  let scopes = readDurableRunScopeGrant(ceiling);
  for (const checkpoint of checkpoints) {
    const held = new Set(readDurableRunScopeGrant(checkpoint));
    scopes = scopes.filter(scope => held.has(scope));
  }
  return { version: 1, scopes };
}

export function narrowDurableRunScopeGrant(grant: unknown, requestContext: RequestContext<any>): DurableRunScopeGrant {
  const allowed = new Set(readDurableRunScopeGrant(grant));
  return { version: 1, scopes: getRunAgentScopes(requestContext).filter(scope => allowed.has(scope)) };
}

export function restoreRunAgentScopes(requestContext: RequestContext<any>, grant: unknown, live = false): void {
  const scopes = live ? narrowDurableRunScopeGrant(grant, requestContext).scopes : readDurableRunScopeGrant(grant);
  if (scopes.length) {
    if (!live || scopes.length !== getRunAgentScopes(requestContext).length) setRunAgentScopes(requestContext, scopes);
  } else if (requestContext.get(MASTRA_SCOPES_KEY) !== undefined) {
    requestContext.delete(MASTRA_SCOPES_KEY);
  }
}

/**
 * Reads the scope set Core persisted with a suspended run. `undefined` marks a run suspended before
 * the scopes upgrade; a recorded set, `[]` included, is authoritative.
 *
 * A malformed set is corrupted persisted state, a system fault rather than a caller error, so the
 * error carries no `details.status` and server handlers surface it as HTTP 500. It is never coerced
 * to "no scopes": that would drop the run's scopes and falsely reject re-supplied ones as additions.
 */
export function readPersistedRunScopes(
  scopes: unknown,
  malformed: { text: string; details: Record<string, string> },
): string[] | undefined {
  if (scopes === undefined) return undefined;
  if (!Array.isArray(scopes) || scopes.some(scope => typeof scope !== 'string')) {
    throw new MastraError({
      id: 'AGENT_SCOPES_INVALID',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.SYSTEM,
      text: malformed.text,
      details: malformed.details,
    });
  }
  return scopes;
}

/**
 * True when Mastra has a registered server that does not mark itself as reserving agent scopes.
 * Such a server (released before agent scopes) passes a request body's `scopes` option and
 * `requestContext.mastra__scopes` through to the agent.
 */
function hasOutdatedScopesServer(mastra: ResolveAgentScopesInput['mastra']): boolean {
  const server = mastra?.getMastraServer?.() as { reservesAgentScopes?: boolean } | undefined;
  return !!server && server.reservesAgentScopes !== true;
}

/** Why a value in a thread's `mastra__knowledgeScopes` metadata did not become a run scope. */
export type DroppedThreadScope = { value: unknown; reason: 'not-string' | 'identity' | 'undeclared' };

/**
 * Adds the Knowledge scopes the host stored on the run's thread (`mastra__knowledgeScopes` metadata) to a
 * fresh run's incoming scopes. Only the server writes that key. Values that are not declared Knowledge
 * scopes are dropped and logged, never thrown. Behind an outdated server nothing is added, since such a
 * server may have let a client write the key.
 */
export async function withThreadMetadataScopes({
  incoming,
  knowledge,
  getMemory,
  memory,
  requestContext,
  mastra,
  logger,
}: {
  incoming: string[];
  knowledge:
    | { __threadMetadataScopes(value: unknown): Promise<{ held: string[]; dropped: DroppedThreadScope[] }> }
    | undefined;
  getMemory: () => Promise<
    | {
        getThreadById(args: {
          threadId: string;
        }): Promise<{ resourceId?: string | null; metadata?: Record<string, unknown> } | null>;
      }
    | undefined
  >;
  memory?: { resource?: string; thread?: string | { id: string } };
  requestContext: RequestContext;
  mastra: ResolveAgentScopesInput['mastra'];
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}): Promise<string[]> {
  const server = mastra?.getMastraServer?.() as { reservesThreadKnowledgeScopes?: boolean } | undefined;
  // A server that predates this key lets clients write it, so nothing stored there is trusted.
  if (!knowledge || (server && server.reservesThreadKnowledgeScopes !== true)) return incoming;
  // Same precedence as resolveAgentScopes: identity scopes, then the server-reserved ids, then the caller's memory option.
  const threadId =
    identityFromScopes(incoming, 'thread') ||
    (requestContext.get(MASTRA_THREAD_ID_KEY) as string | undefined) ||
    memoryThreadId(memory);
  const resourceId =
    identityFromScopes(incoming, 'resource') ||
    (requestContext.get(MASTRA_RESOURCE_ID_KEY) as string | undefined) ||
    memory?.resource;
  if (!threadId || !resourceId) return incoming;
  const stored = await (await getMemory())?.getThreadById({ threadId });
  // Only a thread the run's resource owns can add scopes; the run's own ownership check comes later.
  if (!stored || stored.resourceId !== resourceId) return incoming;
  const { held, dropped } = await knowledge.__threadMetadataScopes(stored?.metadata?.mastra__knowledgeScopes);
  for (const reason of new Set(dropped.map(scope => scope.reason))) {
    logger?.warn('Ignored invalid Knowledge scopes stored on the thread', { threadId, reason });
  }
  return [...new Set([...incoming, ...held])];
}

function assertCallerScopesAllowed(
  input: Pick<ResolveAgentScopesInput, 'mastra' | 'requestContext' | 'callScopes'>,
): void {
  if (!hasOutdatedScopesServer(input.mastra)) return;
  const fromContext = input.requestContext?.get(MASTRA_SCOPES_KEY);
  const contextSupplied =
    Array.isArray(fromContext) && fromContext.length > 0 && !runScopeValues.has(fromContext as object);
  if (!contextSupplied && !input.callScopes?.length) return;
  throw new MastraError({
    id: 'AGENT_SCOPES_SERVER_OUTDATED',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text:
      `Agent scopes from the call or the "${MASTRA_SCOPES_KEY}" request context key need a @mastra/server release ` +
      'that keeps request bodies from setting them. The registered server is older, so a client could supply them. ' +
      "Upgrade @mastra/server, or set scopes with the Agent's `scopes` option.",
    // Usually triggered by a request body, so it is a client error rather than a 500.
    details: { status: 400 },
  });
}

function scopesError(id: 'AGENT_SCOPES_INVALID' | 'AGENT_SCOPES_CONFLICT', text: string): MastraError {
  return new MastraError({
    id,
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text,
    // Server handlers map `details.status` to the HTTP status.
    details: { status: 400 },
  });
}

/** Splits a scope address on its first colon. Returns undefined for a malformed address. */
export function parseAgentScope(scope: string): { type: string; value: string } | undefined {
  const separator = scope.indexOf(':');
  if (separator <= 0) return undefined;
  const type = scope.slice(0, separator);
  const value = scope.slice(separator + 1);
  if (!SCOPE_TYPE_PATTERN.test(type) || value.length === 0) return undefined;
  return { type, value };
}

function validateScopes(source: string, scopes: unknown): string[] {
  if (scopes === undefined || scopes === null) return [];
  if (!Array.isArray(scopes)) {
    throw scopesError('AGENT_SCOPES_INVALID', `Agent ${source} must be an array of "<type>:<value>" strings.`);
  }
  for (const scope of scopes) {
    if (typeof scope !== 'string') {
      throw scopesError('AGENT_SCOPES_INVALID', `Agent ${source} must be an array of "<type>:<value>" strings.`);
    }
    const parsed = parseAgentScope(scope);
    if (!parsed) {
      throw scopesError(
        'AGENT_SCOPES_INVALID',
        `Invalid agent scope "${scope}" in ${source}. Scopes are "<type>:<value>" addresses with a lowercase type, such as "org:acme" or "thread:t1".`,
      );
    }
    if (IDENTITY_SCOPE_TYPES.has(parsed.type) && parsed.value.includes(':thread:')) {
      throw scopesError(
        'AGENT_SCOPES_INVALID',
        `Invalid agent scope "${scope}" in ${source}. Pass the thread as its own "thread:<id>" scope.`,
      );
    }
  }
  return scopes as string[];
}

/**
 * The scopes a run starts from before the Agent's `scopes` option: the reserved `mastra__scopes`
 * request-context key, the call's `scopes` and `defaultOptions.scopes`.
 */
export function incomingAgentScopes(input: {
  requestContext?: RequestContext;
  callScopes?: readonly string[];
  defaultScopes?: readonly string[];
  mastra?: ResolveAgentScopesInput['mastra'];
}): string[] {
  assertCallerScopesAllowed(input);
  return [
    ...new Set([
      ...validateScopes(`request context "${MASTRA_SCOPES_KEY}"`, input.requestContext?.get(MASTRA_SCOPES_KEY)),
      ...validateScopes('option "scopes"', input.callScopes),
      ...validateScopes('default option "scopes"', input.defaultScopes),
    ]),
  ];
}

function identityFromScopes(scopes: readonly string[], type: 'resource' | 'thread'): string | undefined {
  let found: string | undefined;
  for (const scope of scopes) {
    const parsed = parseAgentScope(scope);
    if (parsed?.type !== type) continue;
    if (found !== undefined && found !== parsed.value) {
      throw scopesError(
        'AGENT_SCOPES_CONFLICT',
        `Agent scopes contain more than one ${type}: "${type}:${found}" and "${type}:${parsed.value}".`,
      );
    }
    found = parsed.value;
  }
  return found;
}

function assertMatches(
  type: 'resource' | 'thread',
  fromScopes: string,
  sources: ReadonlyArray<readonly [label: string, value: string | undefined]>,
) {
  for (const [label, value] of sources) {
    if (value && value !== fromScopes) {
      throw scopesError(
        'AGENT_SCOPES_CONFLICT',
        `Agent scope "${type}:${fromScopes}" conflicts with ${label} "${value}". Pass the same ${type} in both places, or only one of them.`,
      );
    }
  }
}

function memoryThreadId(memory: ResolveAgentScopesInput['memory']): string | undefined {
  const thread = memory?.thread;
  if (!thread) return undefined;
  return typeof thread === 'string' ? thread : thread.id || undefined;
}

/**
 * True when `value` contains a lone UTF-16 surrogate: a high surrogate (0xd800–0xdbff) that is
 * not followed by a low one, or a low surrogate (0xdc00–0xdfff) that does not follow a high one.
 * Derived-ID encoders such as `encodeURIComponent` throw a `URIError` on either.
 */
function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Rejects a Memory identity that cannot be encoded as a well-formed URI. The message never
 * interpolates the malformed value, so it stays safe to log and echo back to a client.
 *
 * Exported only for `thread-stream-topic` to guard direct runtime identities at the single
 * thread-key constructor; it is module-internal and is not part of the package's public API.
 */
export function assertWellFormedMemoryId(field: 'threadId' | 'resourceId', value: string | undefined): void {
  if (value === undefined || !hasLoneSurrogate(value)) return;
  throw new MastraError({
    id: 'AGENT_MEMORY_ID_INVALID',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text: `Agent memory ${field} must be well-formed Unicode without lone surrogates.`,
    // Server handlers map `details.status` to the HTTP status; `field` names the offending option.
    details: { status: 400, field },
  });
}

/**
 * Resolves the scopes an agent run acts with, and the Memory resource/thread they imply.
 *
 * The incoming scopes (the reserved `mastra__scopes` request-context key and the call's `scopes`)
 * go through the Agent's `scopes` option first (`agentScopes`): a static list adds to them, a
 * function replaces them. `resource:` and `thread:` scopes set the
 * run's Memory identity; every other source of resource/thread must agree with them or the
 * call throws. Resource and thread resolve independently: when scopes carry neither, the
 * existing precedence applies (reserved ID key, then options, then memory, then snapshot).
 *
 * On resume, the snapshot's scope set is authoritative. Scopes from the call or request
 * context may be any subset of it; a scope the snapshot does not hold throws. The Agent's
 * configured scopes are validated but not applied, so changing them never blocks a resume.
 */
export function resolveAgentScopes(input: ResolveAgentScopesInput): ResolvedAgentScopes {
  const { requestContext, memory, snapshot } = input;
  assertCallerScopesAllowed(input);
  const agentScopes = validateScopes('config "scopes"', input.agentScopes);
  const fromContext = validateScopes(`request context "${MASTRA_SCOPES_KEY}"`, requestContext?.get(MASTRA_SCOPES_KEY));
  const callScopes = validateScopes('option "scopes"', input.callScopes);
  let supplied: Set<string>;
  if (input.agentScopes !== undefined && !snapshot?.scopes) {
    // The Agent's `scopes` option already ran on the incoming scopes; its result is the run's set.
    supplied = new Set(agentScopes);
    const incoming = validateScopes('incoming scopes', input.incomingScopes);
    for (const scope of [...fromContext, ...callScopes, ...incoming]) {
      if (isIdentityAgentScope(scope) && !supplied.has(scope)) {
        throw scopesError(
          'AGENT_SCOPES_INVALID',
          `The agent's scopes function dropped "${scope}". A run keeps the "resource:" and "thread:" scopes it was given.`,
        );
      }
    }
  } else {
    // On resume the Agent's own configuration is not re-supplied by the caller: the suspended run
    // keeps its scopes, so an agent that adds or changes its resolver can still resume older runs.
    supplied = new Set<string>([...fromContext, ...callScopes]);
  }

  let scopes: string[];
  if (snapshot?.scopes) {
    scopes = [...validateScopes('snapshot scopes', snapshot.scopes)];
    const held = new Set(scopes);
    for (const scope of supplied) {
      if (held.has(scope)) continue;
      // Naming the suspended run's own resource or thread is not a new scope.
      const parsed = parseAgentScope(scope)!;
      const snapshotIdentity =
        parsed.type === 'resource' ? snapshot.resourceId : parsed.type === 'thread' ? snapshot.threadId : undefined;
      if (snapshotIdentity !== undefined && parsed.value === snapshotIdentity) {
        scopes.push(scope);
      } else {
        throw scopesError(
          'AGENT_SCOPES_CONFLICT',
          `Agent scope "${scope}" was not part of the suspended run's scopes. A resumed run keeps the scopes it started with.`,
        );
      }
    }
  } else {
    scopes = [...supplied];
  }

  const resourceFromContext = requestContext?.get(MASTRA_RESOURCE_ID_KEY) as string | undefined;
  const threadFromContext = requestContext?.get(MASTRA_THREAD_ID_KEY) as string | undefined;
  const threadFromMemory = memoryThreadId(memory);

  let resourceId = identityFromScopes(scopes, 'resource');
  if (resourceId) {
    assertMatches('resource', resourceId, [
      [`request context "${MASTRA_RESOURCE_ID_KEY}"`, resourceFromContext],
      ['option "resourceId"', input.resourceId],
      ['option "memory.resource"', memory?.resource],
      ['the suspended run resource', snapshot?.resourceId],
    ]);
  } else {
    resourceId = resourceFromContext || input.resourceId || memory?.resource || snapshot?.resourceId;
  }

  let threadId = identityFromScopes(scopes, 'thread');
  if (threadId) {
    assertMatches('thread', threadId, [
      [`request context "${MASTRA_THREAD_ID_KEY}"`, threadFromContext],
      ['option "threadId"', input.threadId],
      ['option "memory.thread"', threadFromMemory],
      ['the suspended run thread', snapshot?.threadId],
    ]);
  } else {
    threadId = threadFromContext || threadFromMemory || input.threadId || snapshot?.threadId;
  }

  // Derived-ID encoders (e.g. `encodeURIComponent` in the thread-stream topic) throw a `URIError`
  // on a lone surrogate, which surfaces as an HTTP 500. Reject the resolved identity as a client
  // error instead. This runs after precedence and conflict resolution, so the reported field is
  // the identity the run would actually use.
  assertWellFormedMemoryId('resourceId', resourceId);
  assertWellFormedMemoryId('threadId', threadId);

  return { scopes, resourceId: resourceId || undefined, threadId: threadId || undefined };
}

/** Returns true when the scope is a Memory identity scope (`resource:` or `thread:`). */
export function isIdentityAgentScope(scope: string): boolean {
  const parsed = parseAgentScope(scope);
  return !!parsed && IDENTITY_SCOPE_TYPES.has(parsed.type);
}

/** The scopes a run passes downstream: its resolved set without `resource:`/`thread:`. */
export function withoutIdentityAgentScopes(scopes: readonly string[]): string[] {
  return scopes.filter(scope => !isIdentityAgentScope(scope));
}

/**
 * Builds the request context a run hands to tools, processors, sub-agents and snapshots.
 *
 * The caller's context is never modified. When the run has scopes, or the caller's context
 * carries `mastra__scopes`, the run works on a copy whose `mastra__scopes` holds only the
 * non-identity scopes, so nested calls that pick a different thread or resource do not
 * conflict with the parent's identity. Otherwise the caller's context is returned as-is.
 */
export function deriveAgentRunRequestContext<T extends RequestContext<any>>(
  requestContext: T,
  scopes: readonly string[],
): T {
  if (scopes.length === 0 && !requestContext.has(MASTRA_SCOPES_KEY)) return requestContext;
  const derived = new RequestContext(Array.from(requestContext.entries()) as [string, unknown][]) as T;
  const downstream = withoutIdentityAgentScopes(scopes);
  if (downstream.length > 0) {
    setRunAgentScopes(derived, downstream);
  } else {
    derived.delete(MASTRA_SCOPES_KEY);
  }
  return derived;
}

type ScopedRunOptions = {
  requestContext?: RequestContext<any>;
  memory?: { resource?: string; thread?: string | { id: string } };
};

/**
 * Returns the options a run executes with once its scopes are resolved. When scopes carry
 * `resource:`/`thread:`, `memory` is set from them so every downstream reader sees the same
 * identity. When the run has scopes, `requestContext` is the run-scoped copy from
 * `deriveAgentRunRequestContext`. Options for a run without scopes are returned unchanged.
 */
export function applyResolvedAgentScopes<T extends ScopedRunOptions>(
  options: T,
  resolved: ResolvedAgentScopes,
  requestContext: RequestContext<any>,
): T {
  const scopeResource = resolved.scopes.some(scope => parseAgentScope(scope)?.type === 'resource');
  const scopeThread = resolved.scopes.some(scope => parseAgentScope(scope)?.type === 'thread');
  let next = options;
  if (scopeResource || scopeThread) {
    const memory = options.memory;
    const memoryThreadId = typeof memory?.thread === 'string' ? memory.thread : memory?.thread?.id;
    next = {
      ...next,
      memory: {
        ...memory,
        resource: scopeResource ? resolved.resourceId : memory?.resource,
        thread: scopeThread && memoryThreadId !== resolved.threadId ? resolved.threadId : memory?.thread,
      },
    };
  }
  const runRequestContext = deriveAgentRunRequestContext(requestContext, resolved.scopes);
  if (runRequestContext !== requestContext) {
    next = { ...next, requestContext: runRequestContext };
  }
  return next;
}
