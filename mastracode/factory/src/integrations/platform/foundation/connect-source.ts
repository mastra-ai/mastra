import type { IntegrationConnection } from '../../../capabilities/connection.js';
import type { Intake } from '../../../capabilities/intake.js';
import type { IntegrationContext } from '../../base.js';
import { IssueReconcileWorker } from '../../issue-reconcile-worker.js';
import type { IssueReconciler } from '../../issue-reconciler.js';
import type { PlatformConnectBinding, PlatformConnection } from './connect-binding.js';
import type { PlatformConnectEventDelivery, PlatformConnectEventRoute } from './events-worker.js';

/** An integration whose provider is reached through its Mastra Connect binding. */
export interface ConnectSource {
  readonly binding: PlatformConnectBinding;
}

/**
 * An intake whose items are read through Connect connections. The connection
 * token carries a Platform connection id through intake storage; resolving it
 * only ever yields an active connection of the integration.
 */
export interface ConnectIntake extends Intake {
  connectionCredential(connectionId: string): IntegrationConnection;
  connectionIdOf(connection: IntegrationConnection): string | null;
  activeConnectionById(connectionId: string): Promise<PlatformConnection>;
}

/** The intake connection that names a Platform connection. */
export function connectionCredential(tokenPrefix: string, connectionId: string): IntegrationConnection {
  return { type: 'oauth', accessToken: `${tokenPrefix}${connectionId}` };
}

/** The Platform connection id an intake connection names, if it was minted with this prefix. */
export function connectionIdOf(tokenPrefix: string, connection: IntegrationConnection): string | null {
  if (connection.type !== 'oauth' || !connection.accessToken.startsWith(tokenPrefix)) return null;
  return connection.accessToken.slice(tokenPrefix.length) || null;
}

/**
 * The binding's active connection with this id. A caller-supplied id is only a
 * claim, so anything else throws `notConnected` before a proxy request is made
 * with it — never another connection in its place.
 */
export async function activeConnectionById(
  binding: PlatformConnectBinding,
  connectionId: string,
  notConnected: (connectionId: string) => Error,
): Promise<PlatformConnection> {
  const connection = (await binding.listConnections()).find(
    candidate => candidate.id === connectionId && candidate.status === 'active',
  );
  if (!connection) throw notConnected(connectionId);
  return connection;
}

/**
 * Starts the binding's boot linking (non-blocking) and returns the reconcile
 * worker, or nothing when there is no reconcile. Linking that adds a
 * connection triggers one extra run.
 */
export function connectReconcileWorkers(args: {
  binding: PlatformConnectBinding;
  ctx: IntegrationContext;
  integrationId: string;
  reconcile: IssueReconciler | null;
  intervalMs: number;
}): IssueReconcileWorker[] {
  void args.binding.ensureBootLinked(args.ctx.storage.generic);
  if (!args.reconcile) return [];
  const worker = new IssueReconcileWorker({
    integrationId: args.integrationId,
    reconcile: args.reconcile,
    intervalMs: args.intervalMs,
  });
  args.binding.onConnectionsLinked(() => worker.requestRun());
  return [worker];
}

/**
 * The route the deployment's events worker uses to hand the binding's
 * connection events to `handle`. Delivery is at-least-once; with `recentKeys`
 * an event whose connection and `dedupeKey` were already handled is skipped.
 * A key is remembered only after `handle` resolves, so a failed event is
 * retried.
 */
export function connectEventRoute(args: {
  binding: PlatformConnectBinding;
  handle: (event: PlatformConnectEventDelivery) => Promise<void>;
  reconcile: () => void;
  recentKeys?: Set<string>;
  recentKeyLimit?: number;
}): PlatformConnectEventRoute {
  const { recentKeys } = args;
  if (!recentKeys) return { binding: args.binding, handle: args.handle, reconcile: args.reconcile };
  const limit = args.recentKeyLimit ?? DEFAULT_RECENT_EVENT_KEYS;
  return {
    binding: args.binding,
    reconcile: args.reconcile,
    handle: async event => {
      // Stream entry ids repeat across connections' logs, so the key names the connection too.
      const key = `${event.connectionId}:${event.dedupeKey}`;
      if (recentKeys.has(key)) return;
      await args.handle(event);
      recentKeys.add(key);
      while (recentKeys.size > limit) {
        const oldest = recentKeys.values().next().value;
        if (oldest === undefined) break;
        recentKeys.delete(oldest);
      }
    },
  };
}

const DEFAULT_RECENT_EVENT_KEYS = 1000;
