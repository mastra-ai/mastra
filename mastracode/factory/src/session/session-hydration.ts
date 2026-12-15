import type { MastraCodeState } from '@mastra/code-sdk/schema';
import type { AgentController, AgentControllerSessionCreatedInfo } from '@mastra/core/agent-controller';

import { readSessionCheckoutPosture } from '../rules/binding-context.js';
import type { SessionCheckoutPosture } from '../rules/binding-context.js';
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
  // A rebuilt session reads its row once: the organization, project and
  // checkout hooks all need the same row, and each lookup fans out across the
  // source-control providers. The create path is left as it was and reads
  // storage in each hook.
  const restoredRows = new WeakMap<object, ReturnType<SourceControlSessionLookup['getBySessionId']>>();
  /** The row lookup a hook uses for `session`: shared for a rebuilt session, storage itself otherwise. */
  const rowsFor = (
    session: object,
    info?: AgentControllerSessionCreatedInfo,
  ): Pick<SourceControlSessionLookup, 'getBySessionId'> => {
    if (!info?.restored) return sourceControlSessions;
    return {
      getBySessionId: sessionId => {
        let row = restoredRows.get(session);
        if (!row) {
          row = sourceControlSessions.getBySessionId(sessionId);
          restoredRows.set(session, row);
        }
        return row;
      },
    };
  };

  // The organization first, so per-invocation memory settings and knowledge
  // capture use the correct tenant immediately.
  controller.onSessionCreated(
    (session, info) => hydrateSessionMemorySettings(session, { sourceControl: { sessions: rowsFor(session, info) } }),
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
      const sessions = rowsFor(session, info);
      await restoreSessionFactoryProject(session, { sourceControl: { sessions } });
      if (info?.restored) await restoreCheckoutPosture(session, { workItems, sessions });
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
  },
): Promise<void> {
  const orgId = session.state.get()?.factoryOrgId;
  if (!orgId || !hasResolvedOrg(orgId)) return;
  let posture: SessionCheckoutPosture;
  try {
    posture = await readSessionCheckoutPosture({
      orgId,
      sessionId: session.identity.getId(),
      storage: options.workItems,
      sessions: options.sessions,
    });
  } catch (error) {
    // Fail closed here: core only logs a listener that throws, and the step
    // would run with the flag missing.
    console.warn('[Factory session hydration] Unable to read the session run bindings.', error);
    posture = { untrusted: true };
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
