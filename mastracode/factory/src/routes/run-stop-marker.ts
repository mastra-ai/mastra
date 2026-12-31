import type { MiddlewareHandler } from 'hono';

import type { FactoryBoardEngine, FactoryStoppedBy } from '../board-engine/engine.js';
import { auditRequestOrigin } from '../storage/domains/audit/domain.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { RouteAuth } from './route.js';
import { SESSION_PATH } from './session-access.js';

/**
 * Records a session abort request on the session's Factory run bindings before the abort runs, so
 * the dispatcher settles the run as stopped instead of retrying it. Only explicit client requests
 * pass through here; a process going away aborts without one, and that run still retries.
 *
 * Once the abort succeeded, a board engine that keeps what a card is doing hears that a person
 * stopped the run of each card the session was bound to, and who did for the card's audit trail,
 * when a run was going on the session. A Stop with none going (a run waiting out its retry, or
 * queued) stops nothing: the next attempt clears the stop request and runs.
 */
export function createRunStopMarker({
  auth,
  workItems,
  boardEngine = () => undefined,
  runInFlight = async () => false,
}: {
  auth: Pick<RouteAuth, 'enabled' | 'ensureUser' | 'tenant'>;
  workItems: () =>
    | Pick<WorkItemsStorage, 'requestRunBindingStop' | 'listRunBindingsForSession' | 'listDeferredDecisions'>
    | undefined;
  boardEngine?: () => Pick<FactoryBoardEngine, 'runStopped'> | undefined;
  /** Whether a run is going on the session, read before the abort ends it. */
  runInFlight?: (sessionId: string) => Promise<boolean>;
}): MiddlewareHandler {
  const callerOrgId = async (c: Parameters<MiddlewareHandler>[0]): Promise<string | undefined> => {
    if (!auth.enabled()) return 'local';
    await auth.ensureUser(c);
    return auth.tenant(c)?.orgId;
  };
  return async (c, next) => {
    // The session the access guard authorized, and only when the rest of the path is the abort route.
    const match = c.req.method === 'POST' ? SESSION_PATH.exec(c.req.path) : null;
    const aborts = match !== null && c.req.path.slice(match.index + match[0].length) === '/abort';
    const storage = aborts ? workItems() : undefined;
    if (!match || !storage) return next();
    const sessionId = decodeURIComponent(match[1]!);
    const engine = boardEngine();
    let stopped: Parameters<NonNullable<FactoryBoardEngine['runStopped']>>[0][] = [];
    let by: FactoryStoppedBy | undefined;
    try {
      const orgId = await callerOrgId(c);
      const userId = auth.enabled() ? auth.tenant(c)?.userId : undefined;
      if (userId) by = { userId, ...auditRequestOrigin(c) };
      if (orgId) {
        await storage.requestRunBindingStop({ orgId, sessionId, at: new Date() });
        // The seats the stop is for, read before the abort can end them.
        if (engine?.runStopped && (await runInFlight(sessionId))) {
          const bindings = (await storage.listRunBindingsForSession({ orgId, sessionId })).filter(
            binding => binding.status === 'active',
          );
          stopped = await Promise.all(
            bindings.map(async ({ orgId, factoryProjectId, workItemId, role }) => {
              // The phase run going is the card's leased run decision of this role: naming it lets
              // the card's run tell this Stop from one of a run a person started after it. A seat with
              // no leased run decision has no phase run to stop, and is not told.
              const leased = await storage.listDeferredDecisions(orgId, factoryProjectId, {
                statuses: ['leased'],
                workItemId,
              });
              const run = leased.find(
                ({ decision }) => decision.type === 'invokeSkill' && decision.role === role,
              )?.decision;
              return run
                ? { orgId, factoryProjectId, workItemId, role, runKey: String(run.idempotencyKey) }
                : undefined;
            }),
          ).then(seats => seats.filter(seat => seat !== undefined));
        }
      }
    } catch (error) {
      // Stop still stops; only the retry decision loses its signal.
      console.warn('[Factory] Could not record a stop request', {
        path: c.req.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await next();
    if (c.res.status >= 300) return;
    for (const seat of stopped) {
      // The abort is answered without waiting on the card's run.
      void engine?.runStopped?.(seat, by).catch((error: unknown) =>
        console.warn("[Factory] Could not tell a card's board run that its run was stopped", {
          workItemId: seat.workItemId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };
}
