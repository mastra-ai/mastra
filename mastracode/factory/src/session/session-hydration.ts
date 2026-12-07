import type { MastraCodeState } from '@mastra/code-sdk/schema';
import type { AgentController } from '@mastra/core/agent-controller';

import { hydrateSessionDefaultModel } from './default-model-hydration.js';
import type { DefaultModelHydrationDependencies } from './default-model-hydration.js';
import type { SourceControlSessionLookup } from './factory-session.js';
import { hydrateSessionMemorySettings, restoreSessionFactoryProject } from './memory-settings-hydration.js';

export interface SessionHydrationDependencies extends Omit<DefaultModelHydrationDependencies, 'sourceControl'> {
  sourceControlSessions: Pick<SourceControlSessionLookup, 'getBySessionId'>;
}

/**
 * Register the blocking hooks that seed a newly created or rebuilt session
 * from its source-control row. `createSession` awaits them in this order.
 */
export function registerSessionHydration(
  controller: Pick<AgentController<MastraCodeState>, 'onSessionCreated'>,
  { sourceControlSessions, projects, workItems, modelDefaults }: SessionHydrationDependencies,
): void {
  // The organization first, so per-invocation memory settings and knowledge
  // capture use the correct tenant immediately.
  controller.onSessionCreated(
    session => hydrateSessionMemorySettings(session, { sourceControl: { sessions: sourceControlSessions } }),
    { blocking: true },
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
  // already names a project.
  controller.onSessionCreated(
    session => restoreSessionFactoryProject(session, { sourceControl: { sessions: sourceControlSessions } }),
    { blocking: true },
  );
}
