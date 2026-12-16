import {
  auditActionsInNamespaces,
  isAuditAction,
  isAuditNamespace,
  isHumanActorId,
  toWireAuditEvent,
} from '@internal/factory-contract';
import type {
  AuditAction,
  AuditContext,
  AuditEventRow,
  AuditTarget,
  WireAuditActor,
  WireAuditPage,
} from '@internal/factory-contract';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute, IUserProvider } from '@mastra/core/server';

import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';
import { getFactoryAuthUser } from '../../../auth.js';
import type { FactoryAuthUser } from '../../../auth.js';
import { loose } from '../../../routes/route.js';
import type { RouteAuth } from '../../../routes/route.js';
import type { FactoryProjectsStorage } from '../projects/base.js';
import type { SourceControlSession } from '../source-control/base.js';
import { ACTOR_PROFILE_METADATA_KEY, auditActorProfile } from './base.js';
import type {
  AuditActorProfileInput,
  AuditEventPage,
  AuditStorage,
  ListAuditEventsInput,
  RecordAuditEventInput,
} from './base.js';

export interface EmitAuditInput {
  action: AuditAction;
  factoryProjectId?: string;
  projectRepositoryId?: string;
  targets: AuditTarget[];
  metadata?: Record<string, unknown>;
}

export interface EmitAgentAuditInput {
  action: AuditAction;
  targets: AuditTarget[];
  metadata?: Record<string, unknown>;
}

export interface AuditEmitter {
  emit(args: { context: Context; input: EmitAuditInput }): Promise<void>;
  /** Records `input` as done by `user`, signed in and acting in their org, for a call with no HTTP request. */
  emitAs(args: {
    tenant: { orgId?: string; userId: string };
    user: FactoryAuthUser;
    input: EmitAuditInput;
  }): Promise<void>;
}

export interface AuditAgentEmitter {
  emitAgent(args: { requestContext: RequestContext; input: EmitAgentAuditInput }): Promise<void>;
}

/** Records with an explicit actor, for the paths that have no request: rule transitions, run starts, run ends. */
export type AuditRecorder = Pick<AuditDomain, 'record'>;

/** Best-effort destination for locally persisted audit events (e.g. an integration's audit log). */
export interface AuditSink {
  id: string;
  audit?(args: { event: AuditEventRow }): Promise<void>;
}

interface FactorySessionState {
  factoryProjectId?: string;
  projectRepositoryId?: string;
}

/** Reads the Factory session row an agent event is attributed to. */
export interface AuditSessionLookup {
  getBySessionId(
    sessionId: string,
  ): Promise<Pick<SourceControlSession, 'orgId' | 'factoryProjectId' | 'projectRepositoryId'> | null>;
}

function readStoredActorProfile(metadata: Record<string, unknown> | undefined): AuditActorProfileInput | undefined {
  if (!metadata) return undefined;
  const raw = metadata[ACTOR_PROFILE_METADATA_KEY];
  if (!raw || typeof raw !== 'object') return undefined;
  const profile = raw as Record<string, unknown>;
  const name = typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim() : undefined;
  const avatarUrl =
    typeof profile.avatarUrl === 'string' && profile.avatarUrl.trim() ? profile.avatarUrl.trim() : undefined;
  if (!name && !avatarUrl) return undefined;
  return { ...(name ? { name } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

export interface AuditDomainOptions {
  auth: RouteAuth;
  /** Audit storage domain handle. */
  audit: AuditStorage;
  /** Projects domain handle, used to scope the audit trail route. */
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  /** Resolve persisted human actor ids to display names and profile images. */
  users?: Pick<IUserProvider, 'getUser' | 'getUsers'>;
  /** Best-effort fan-out destinations notified after each recorded event. */
  sinks?: AuditSink[];
  /** Resolve the acting tenant for agent-emitted events from the request context. */
  agentTenant?: (requestContext: RequestContext) => { orgId?: string; userId?: string } | undefined;
  /**
   * Factory session rows, read on every agent event. Session state is writable
   * by the session's user, so a row that exists decides the project and
   * session state is used only when the session has no row. Without this
   * option, agent events take the project from session state.
   */
  sessions?: AuditSessionLookup;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ACTOR_PROFILES = 100;

/** The actions a `namespaces=` query names: none when it names only unknown ones, `undefined` when it names nothing. */
function actionsInRequestedNamespaces(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  return auditActionsInNamespaces(
    raw
      .split(',')
      .map(namespace => namespace.trim())
      .filter(isAuditNamespace),
  );
}

function requestedActions(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  return raw
    .split(',')
    .map(action => action.trim())
    .filter(isAuditAction);
}

function parseActorIdsParam(raw: string | undefined): string[] {
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map(actorId => actorId.trim())
        .filter(isHumanActorId),
    ),
  ].slice(0, MAX_ACTOR_PROFILES);
}

function parseLimitParam(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const limit = Number.parseInt(raw, 10);
  return Number.isFinite(limit) ? limit : undefined;
}

export function auditRequestContext(c: Context): AuditContext {
  const location = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  const userAgent = c.req.header('user-agent');
  return {
    ...(location ? { location } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

/** Who a browser request is and where it came from: the pair every funnel row carries. */
export function auditRequestOrigin(c: Context): {
  actorProfile: AuditActorProfileInput | undefined;
  context: AuditContext;
} {
  return { actorProfile: auditActorProfile(getFactoryAuthUser(c)), context: auditRequestContext(c) };
}

/** Factory-owned audit behavior backed by the audit storage domain. */
export class AuditDomain implements AuditEmitter, AuditAgentEmitter {
  readonly #auth: RouteAuth;
  readonly #audit: AuditStorage;
  readonly #projects: AuditDomainOptions['projects'];
  readonly #users: AuditDomainOptions['users'];
  readonly #sinks: AuditSink[];
  readonly #agentTenant: AuditDomainOptions['agentTenant'];
  readonly #sessions: AuditDomainOptions['sessions'];

  constructor({ auth, audit, projects, users, sinks = [], agentTenant, sessions }: AuditDomainOptions) {
    this.#auth = auth;
    this.#audit = audit;
    this.#projects = projects;
    this.#users = users;
    this.#sinks = sinks;
    this.#agentTenant = agentTenant;
    this.#sessions = sessions;

    const ids = new Set<string>();
    for (const sink of this.#sinks) {
      if (!sink.id) throw new Error('Audit integration id must not be empty');
      if (ids.has(sink.id)) throw new Error(`Duplicate audit integration id '${sink.id}'`);
      ids.add(sink.id);
    }
  }

  async record(input: RecordAuditEventInput<AuditAction>): Promise<AuditEventRow | null> {
    try {
      await this.#audit.ensureReady();
      const { event: row, created } = input.idempotencyKey
        ? await this.#audit.recordOnce(input)
        : { event: await this.#audit.record(input), created: true };
      if (!created) return row;
      for (const sink of this.#sinks) {
        if (!sink.audit) continue;
        void Promise.resolve()
          .then(() => sink.audit?.({ event: row }))
          .catch(err => {
            console.warn('[Audit] Audit integration failed', {
              integration: sink.id,
              action: row.action,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
      return row;
    } catch (err) {
      console.warn('[Audit] Failed to record audit event', {
        action: input.action,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async list(input: ListAuditEventsInput): Promise<AuditEventPage> {
    await this.#audit.ensureReady();
    return this.#audit.list(input);
  }

  async runCounts(project: { orgId: string; factoryProjectId: string }, starts: readonly number[]) {
    try {
      await this.#audit.ensureReady();
      return await this.#audit.runCounts(project, starts);
    } catch (error) {
      // Keep card counts available without reporting zero runs when the audit store fails.
      console.warn('[Audit] Failed to read run activity', error);
      return null;
    }
  }

  async emit({ context, input }: { context: Context; input: EmitAuditInput }): Promise<void> {
    await this.#emit(input, () => ({
      tenant: this.#auth.tenant(context),
      user: getFactoryAuthUser(context),
      context: auditRequestContext(context),
    }));
  }

  async emitAs({
    tenant,
    user,
    input,
  }: {
    tenant: { orgId?: string; userId: string };
    user: FactoryAuthUser;
    input: EmitAuditInput;
  }): Promise<void> {
    await this.#emit(input, () => ({ tenant, user, context: {} }));
  }

  async #emit(
    input: EmitAuditInput,
    origin: () => {
      tenant: { orgId?: string; userId: string } | undefined;
      user: FactoryAuthUser | undefined;
      context: AuditContext;
    },
  ): Promise<void> {
    try {
      const { tenant, user, context } = origin();
      const orgId = tenant?.orgId;
      const userId = tenant?.userId;
      if (!orgId || !userId) return;
      await this.record({
        orgId,
        actorId: userId,
        actorProfile: auditActorProfile(user),
        action: input.action,
        targets: input.targets,
        metadata: input.metadata,
        factoryProjectId: input.factoryProjectId,
        projectRepositoryId: input.projectRepositoryId,
        context,
      });
    } catch (err) {
      console.warn('[Audit] Failed to emit audit event', {
        action: input.action,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Record an agent event under the session's project. Errors are logged and
   * never thrown, so a failed audit write cannot fail the agent's tool call.
   */
  async emitAgent({
    requestContext,
    input,
  }: {
    requestContext: RequestContext;
    input: EmitAgentAuditInput;
  }): Promise<void> {
    try {
      const context = requestContext.get('controller') as
        | AgentControllerRequestContext<FactorySessionState>
        | undefined;
      const tenant = this.#agentTenant?.(requestContext);
      const orgId = tenant?.orgId;
      const userId = tenant?.userId;
      const threadId = context?.threadId;
      if (!context || !orgId || !userId || !threadId) return;
      const project = await this.#agentProject({
        sessionId: context.sessionId,
        orgId,
        state: context.getState(),
        action: input.action,
      });
      if (!project?.factoryProjectId) return;

      const modelId = context.session.modelId?.trim();
      await this.record({
        orgId,
        actorId: `agent:${threadId}`,
        actorType: 'agent',
        action: input.action,
        targets: input.targets,
        metadata: {
          ...input.metadata,
          startedBy: userId,
          ...(modelId ? { modelId } : {}),
        },
        factoryProjectId: project.factoryProjectId,
        projectRepositoryId: project.projectRepositoryId,
        context: {},
      });
    } catch (err) {
      console.warn('[Audit] Failed to emit agent audit event', {
        action: input.action,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The project and repository link an agent event is filed under, or
   * `undefined` when the event must not be recorded. Only Factory writes the
   * session row, while the session's user can write any session state key, so
   * a row that exists decides alone: its project and link, or no event when it
   * belongs to another organization or has no project. State is used only for
   * sessions without a row, such as chat channel sessions.
   */
  async #agentProject({
    sessionId,
    orgId,
    state,
    action,
  }: {
    sessionId: string;
    orgId: string;
    state: FactorySessionState | undefined;
    action: AuditAction;
  }): Promise<FactorySessionState | undefined> {
    const fromState = { factoryProjectId: state?.factoryProjectId, projectRepositoryId: state?.projectRepositoryId };
    if (!this.#sessions) return fromState;

    // One storage read per agent event. Factory's lookup reads every
    // source-control provider's sessions table in parallel.
    let row: Awaited<ReturnType<AuditSessionLookup['getBySessionId']>>;
    try {
      row = await this.#sessions.getBySessionId(sessionId);
    } catch (err) {
      // Drop the event. Falling back to state would accept a forged project
      // exactly when the row cannot be checked, and a storage failure that
      // breaks this read usually breaks the audit write as well.
      console.warn('[Audit] Dropped agent audit event: session lookup failed', {
        action,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    if (!row) return fromState;
    if (row.orgId !== orgId) {
      console.warn('[Audit] Dropped agent audit event: session belongs to another organization', {
        action,
        sessionId,
      });
      return undefined;
    }
    // Null only on rows the backfill could not resolve. State cannot fill the
    // gap, because a forged project there would pass unchecked.
    if (!row.factoryProjectId) {
      console.warn('[Audit] Dropped agent audit event: session row has no project', { action, sessionId });
      return undefined;
    }
    // The row's repository link stays paired with the row's project, even when null.
    return { factoryProjectId: row.factoryProjectId, projectRepositoryId: row.projectRepositoryId ?? undefined };
  }

  async #resolveActorProfiles(
    events: AuditEventRow[],
    requestedActorIds: string[] = [],
  ): Promise<Record<string, WireAuditActor>> {
    const humanActorIds = [
      ...new Set(
        [
          ...requestedActorIds,
          ...events.filter(event => event.actorType === 'human').map(event => event.actorId),
        ].filter(isHumanActorId),
      ),
    ].slice(0, MAX_ACTOR_PROFILES);
    if (humanActorIds.length === 0) return {};

    // Prefer the profile stamped into event metadata at record time: it works
    // regardless of the auth provider's ability to resolve a user by id
    // (MastraAuthStudio needs a platform credential to list org members, and
    // former members never resolve), and every provider stamps it uniformly.
    const profiles: Record<string, WireAuditActor> = {};
    for (const event of events) {
      if (event.actorType !== 'human') continue;
      if (!isHumanActorId(event.actorId)) continue;
      if (profiles[event.actorId]) continue;
      const stored = readStoredActorProfile(event.metadata);
      if (!stored?.name) continue;
      profiles[event.actorId] = {
        id: event.actorId,
        name: stored.name,
        ...(stored.avatarUrl ? { avatarUrl: stored.avatarUrl } : {}),
      };
    }

    const unresolved = humanActorIds.filter(actorId => !profiles[actorId]);
    if (unresolved.length === 0 || !this.#users) return profiles;

    try {
      const users = this.#users.getUsers
        ? await this.#users.getUsers(unresolved)
        : await Promise.all(unresolved.map(actorId => this.#users?.getUser(actorId) ?? null));
      for (const [index, user] of users.entries()) {
        if (!user) continue;
        const name = user.name?.trim() || user.email?.trim() || user.id;
        const actorId = unresolved[index] ?? user.id;
        profiles[actorId] = {
          id: user.id,
          name,
          ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
        };
      }
    } catch (err) {
      console.warn('[Audit] Failed to resolve audit actor profiles', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return profiles;
  }

  routes(): ApiRoute[] {
    return [
      registerApiRoute('/web/factory/projects/:id/audit', {
        method: 'GET',
        handler: async cc => {
          const c = loose(cc);
          const tenant = await this.#resolveTenant(c);
          if ('response' in tenant) return tenant.response;

          const projectId = c.req.param('id');
          if (!projectId || !UUID_RE.test(projectId)) return c.json({ error: 'Project not found' }, 404);
          await this.#projects.ensureReady();
          const project = await this.#projects.get({ orgId: tenant.orgId, id: projectId });
          if (!project) return c.json({ error: 'Project not found' }, 404);

          const inNamespaces = actionsInRequestedNamespaces(c.req.query('namespaces'));
          if (inNamespaces?.length === 0) return c.json({ error: 'unknown_namespaces' }, 400);
          const named = requestedActions(c.req.query('actions'));
          const actions =
            named && inNamespaces ? named.filter(action => inNamespaces.includes(action)) : (named ?? inNamespaces);
          if (actions?.length === 0) return c.json({ error: 'unknown_actions' }, 400);

          const page = await this.list({
            orgId: tenant.orgId,
            factoryProjectId: projectId,
            actions,
            actorId: c.req.query('actor') || undefined,
            before: c.req.query('before') || undefined,
            limit: parseLimitParam(c.req.query('limit')),
          });
          const actors = await this.#resolveActorProfiles(page.events, parseActorIdsParam(c.req.query('actorIds')));
          const body: WireAuditPage = {
            events: page.events.map(toWireAuditEvent),
            actors,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          };
          return c.json(body);
        },
      }),
    ];
  }

  async #resolveTenant(c: Context): Promise<{ orgId: string; userId: string } | { response: Response }> {
    await this.#auth.ensureUser(c);
    const tenant = this.#auth.tenant(c);
    if (!tenant) return { response: c.json({ error: 'unauthorized' }, 401) };
    if (!tenant.orgId) {
      return {
        response: c.json({ error: 'organization_required', message: 'The audit trail requires an organization.' }, 403),
      };
    }
    return { orgId: tenant.orgId, userId: tenant.userId };
  }
}
