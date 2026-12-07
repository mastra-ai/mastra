import type { MastraCodeState } from '@mastra/code-sdk/schema';
import type { AgentController, AgentControllerSessionCreatedInfo } from '@mastra/core/agent-controller';

import { readSessionCheckoutPosture } from '../rules/binding-context.js';
import type { SessionCheckoutPosture } from '../rules/binding-context.js';
import type { SourceControlSession } from '../storage/domains/source-control/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { hydrateSessionDefaultModel } from './default-model-hydration.js';
import type { DefaultModelHydrationDependencies } from './default-model-hydration.js';
import type { SourceControlSessionLookup } from './factory-session.js';
import type { MemorySettingsHydrationSession } from './memory-settings-hydration.js';
import { hydrateSessionMemorySettings, restoreSessionFactoryProject } from './memory-settings-hydration.js';
import { hasResolvedOrg } from './org-seed.js';

export interface SessionHydrationDependencies extends Omit<DefaultModelHydrationDependencies, 'sourceControl'> {
  sourceControlSessions: Pick<SourceControlSessionLookup, 'getBySessionId'>;
  workItems: DefaultModelHydrationDependencies['workItems'] &
    Pick<WorkItemsStorage, 'listRunBindingsForSession' | 'get'>;
}

/** How long a rebuilt session reuses the row facts or untrusted verdict read for an earlier step of its run. */
const RESTORED_TTL_MS = 60_000;
/**
 * How long a rebuilt session without a row skips the lookup. Rows are written
 * when the session is created, before any run, so a miss during a run almost
 * always stays a miss. The window stays short for the rare row written later.
 */
const RESTORED_MISS_TTL_MS = 5_000;
/** Bounds each cache when many runs are in flight on one process. */
const RESTORED_CACHE_SIZE = 500;

/**
 * Register the blocking hooks that seed a session from its source-control row.
 * `createSession` awaits them in this order. The organization and project
 * hooks also run, in the same order, on a session core rebuilt for a durable
 * step: it starts from `initialState`, so tool hooks, tool gates and board
 * processors would otherwise see no org or project. A rebuilt session then
 * also gets its checkout posture back from its run bindings. Default-model
 * hydration stays create-only, because the run's model comes from its binding
 * and thread, not from the rebuilt session.
 */
export function registerSessionHydration(
  controller: Pick<AgentController<MastraCodeState>, 'onSessionCreated'>,
  { sourceControlSessions, projects, workItems, modelDefaults }: SessionHydrationDependencies,
): void {
  const restoredRows = createRestoredRowLookup(sourceControlSessions);
  const untrustedVerdicts = createExpiringCache<SessionCheckoutPosture>();
  /** The cached lookup for a rebuilt session, storage itself for a created one. */
  const rowsFor = (info?: AgentControllerSessionCreatedInfo) => ({
    sessions: info?.restored ? restoredRows : sourceControlSessions,
  });

  // The organization first, so per-invocation memory settings and knowledge
  // capture use the correct tenant immediately.
  controller.onSessionCreated(
    (session, info) => hydrateSessionMemorySettings(session, { sourceControl: rowsFor(info) }),
    { blocking: true, workerRestore: true },
  );

  // Personal default models seed interactive user sessions only. Active Factory
  // run bindings are excluded and continue to use the project default model.
  controller.onSessionCreated(
    session =>
      hydrateSessionDefaultModel(session, {
        sourceControl: sourceControlSessions,
        projects,
        workItems,
        modelDefaults,
      }),
    { blocking: true },
  );

  // Must follow default-model hydration, which skips any session whose state
  // already names a project. On a rebuilt session it follows the organization
  // hook directly, which it needs: it only pairs a project with the row's org.
  // The checkout posture is restored in the same listener so the blocking list
  // `createSession` walks keeps its shape.
  controller.onSessionCreated(
    async (session, info) => {
      await restoreSessionFactoryProject(session, { sourceControl: rowsFor(info) });
      if (info?.restored) {
        await restoreCheckoutPosture(session, { workItems, sessions: restoredRows, untrustedVerdicts });
      }
    },
    { blocking: true, workerRestore: true },
  );
}

/**
 * Restore `untrustedCheckout` and `baseRef` on a session rebuilt for a durable
 * step. Once hydration names the project, tool resolution reads the session
 * directly and no longer heals these from the run binding, so a review run
 * would otherwise load the pull request branch's own AGENTS.md. Only tightens:
 * a trusted verdict leaves the field unset, so prompt creation still runs its
 * full check.
 */
async function restoreCheckoutPosture(
  session: MemorySettingsHydrationSession,
  options: {
    workItems: Pick<WorkItemsStorage, 'listRunBindingsForSession' | 'get'>;
    sessions: Pick<SourceControlSessionLookup, 'getBySessionId'>;
    untrustedVerdicts: ExpiringCache<SessionCheckoutPosture>;
  },
): Promise<void> {
  const orgId = session.state.get()?.factoryOrgId;
  if (!orgId || !hasResolvedOrg(orgId)) return;
  const sessionId = session.identity.getId();
  const key = `${orgId}:${sessionId}`;
  let posture = options.untrustedVerdicts.get(key)?.value;
  if (!posture) {
    try {
      posture = await readSessionCheckoutPosture({
        orgId,
        sessionId,
        storage: options.workItems,
        sessions: options.sessions,
      });
      // Bindings are never deleted and keep their role, so an untrusted verdict
      // read from storage holds for the session. A trusted one can still turn
      // when the session is bound to a review later.
      if (posture.untrusted) options.untrustedVerdicts.set(key, posture, RESTORED_TTL_MS);
    } catch (error) {
      // Fail closed here: core only logs a listener that throws, and the step
      // would run with the flag missing. Not cached, so the next step reads again.
      console.warn('[Factory session hydration] Unable to read the session run bindings.', error);
      posture = { untrusted: true };
    }
  }
  if (!posture.untrusted) return;
  try {
    await session.state.set({ untrustedCheckout: true, ...(posture.baseRef ? { baseRef: posture.baseRef } : {}) });
  } catch (error) {
    // Same reason to fail closed as above. The flag matters more than the base
    // ref, so a write rejected for the base ref still leaves the checkout untrusted.
    console.warn('[Factory session hydration] Unable to restore the checkout base ref.', error);
    await session.state.set({ untrustedCheckout: true });
  }
}

/** A bounded in-process cache whose entries expire on their own schedule. */
interface ExpiringCache<T> {
  /** The entry for `key`, or `undefined` when there is none or it expired. */
  get(key: string): { value: T } | undefined;
  /** Store `value` for `ttlMs`, dropping the oldest entry when the cache is full. */
  set(key: string, value: T, ttlMs: number): void;
}

/** Create an {@link ExpiringCache} bounded to {@link RESTORED_CACHE_SIZE} entries. */
function createExpiringCache<T>(): ExpiringCache<T> {
  const entries = new Map<string, { value: T; expiresAt: number }>();
  return {
    get: key => {
      const entry = entries.get(key);
      if (entry && entry.expiresAt > Date.now()) return { value: entry.value };
      entries.delete(key);
      return undefined;
    },
    set: (key, value, ttlMs) => {
      entries.delete(key);
      // Map order is insertion order, so the first key is the oldest entry.
      if (entries.size >= RESTORED_CACHE_SIZE) entries.delete(entries.keys().next().value!);
      entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
  };
}

/**
 * Wrap the row lookup for rebuilt sessions only. Core rebuilds the session on
 * every step of a run, and each uncached read fans out across source-control
 * providers. The org, project and repository on a row are written once when
 * the row is created, so a short window cannot serve stale facts to a run in
 * flight. A miss is kept for a shorter window and an error is never kept. The
 * create path keeps reading storage directly.
 */
function createRestoredRowLookup(
  lookup: Pick<SourceControlSessionLookup, 'getBySessionId'>,
): Pick<SourceControlSessionLookup, 'getBySessionId'> {
  const rows = createExpiringCache<SourceControlSession | null>();
  return {
    getBySessionId: async sessionId => {
      const cached = rows.get(sessionId);
      if (cached) return cached.value;
      const row = await lookup.getBySessionId(sessionId);
      rows.set(sessionId, row, row ? RESTORED_TTL_MS : RESTORED_MISS_TTL_MS);
      return row;
    },
  };
}
