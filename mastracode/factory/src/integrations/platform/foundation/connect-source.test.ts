import type { WorkerDeps } from '@mastra/core/worker';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { IntegrationContext } from '../../base.js';
import type { IssueReconcileSummary } from '../../issue-reconciler.js';
import { PlatformConnectBinding } from './connect-binding.js';
import type { PlatformConnectEventDelivery } from './connect-events.js';
import {
  activeConnectionById,
  connectEventRoute,
  connectReconcileWorkers,
  connectionCredential,
  connectionIdOf,
} from './connect-source.js';
import { startFakePlatform } from './test-utils.js';
import type { FakePlatform } from './test-utils.js';

const SUMMARY: IssueReconcileSummary = {
  projects: 0,
  checked: 0,
  updated: 0,
  closed: 0,
  missing: 0,
  failed: 0,
  errors: [],
};
const CTX = { storage: {} } as IntegrationContext;

function bindingFor(platform: FakePlatform, options: { linkOrgConnectionsAtBoot?: boolean } = {}) {
  return new PlatformConnectBinding({
    integrationId: 'test',
    providerKeys: ['test-provider'],
    connect: platform.connect(),
    ...options,
  });
}

function delivery(connectionId: string, dedupeKey: string): PlatformConnectEventDelivery {
  return {
    id: `${dedupeKey}-entry`,
    connectionId,
    provider: 'test-provider',
    eventType: 'issues.opened',
    sourceEventId: dedupeKey,
    dedupeKey,
    payload: {},
    unverified: false,
    timestamp: 1,
  };
}

function workerDeps(): WorkerDeps {
  return {
    pubsub: {
      acquireLease: vi.fn(async () => ({ acquired: true })),
      releaseLease: vi.fn(async () => undefined),
      renewLease: vi.fn(async () => true),
      getLeaseOwner: vi.fn(async () => undefined),
      transferLease: vi.fn(async () => true),
    } as unknown as WorkerDeps['pubsub'],
    storage: {} as WorkerDeps['storage'],
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as WorkerDeps['logger'],
  };
}

describe('connectEventRoute', () => {
  it('hands a delivery to the handler once per connection and dedupe key', async () => {
    const platform = await startFakePlatform();
    const handled: string[] = [];
    const route = connectEventRoute({
      binding: bindingFor(platform),
      handle: async event => {
        handled.push(`${event.connectionId}/${event.dedupeKey}`);
      },
      reconcile: () => undefined,
      recentKeys: new Set(),
    });

    await route.handle(delivery('conn-1', 'd-1'));
    await route.handle(delivery('conn-1', 'd-1'));
    await route.handle(delivery('conn-2', 'd-1'));

    expect(handled).toEqual(['conn-1/d-1', 'conn-2/d-1']);
  });

  it('retries a delivery whose handler failed', async () => {
    const platform = await startFakePlatform();
    let calls = 0;
    const route = connectEventRoute({
      binding: bindingFor(platform),
      handle: async () => {
        calls += 1;
        if (calls === 1) throw new Error('storage unavailable');
      },
      reconcile: () => undefined,
      recentKeys: new Set(),
    });

    await expect(route.handle(delivery('conn-1', 'd-1'))).rejects.toThrow('storage unavailable');
    await route.handle(delivery('conn-1', 'd-1'));
    await route.handle(delivery('conn-1', 'd-1'));

    expect(calls).toBe(2);
  });

  it('forgets the oldest keys past its limit', async () => {
    const platform = await startFakePlatform();
    const recentKeys = new Set<string>();
    const route = connectEventRoute({
      binding: bindingFor(platform),
      handle: async () => undefined,
      reconcile: () => undefined,
      recentKeys,
      recentKeyLimit: 2,
    });

    for (const key of ['a', 'b', 'c']) await route.handle(delivery('conn-1', key));

    expect([...recentKeys]).toEqual(['conn-1:b', 'conn-1:c']);
  });

  it('leaves dedupe to the handler without recent keys', async () => {
    const platform = await startFakePlatform();
    const handle = vi.fn(async () => undefined);
    const route = connectEventRoute({ binding: bindingFor(platform), handle, reconcile: () => undefined });

    await route.handle(delivery('conn-1', 'd-1'));
    await route.handle(delivery('conn-1', 'd-1'));

    expect(handle).toHaveBeenCalledTimes(2);
  });
});

describe('connectReconcileWorkers', () => {
  it('has no worker without a reconcile', async () => {
    const platform = await startFakePlatform();
    expect(
      connectReconcileWorkers({
        binding: bindingFor(platform),
        ctx: CTX,
        integrationId: 'test',
        reconcile: null,
        intervalMs: 1000,
      }),
    ).toEqual([]);
  });

  it('runs once more when linking adds a connection to the binding', async () => {
    const platform = await startFakePlatform();
    platform.orgConnections = [{ id: 'conn-1', integrationId: 'test-provider', status: 'active' }];
    platform.linked.add('conn-1');
    const binding = bindingFor(platform, { linkOrgConnectionsAtBoot: true });
    const reconcile = vi.fn(async () => SUMMARY);
    const [worker] = connectReconcileWorkers({
      binding,
      ctx: CTX,
      integrationId: 'test',
      reconcile,
      intervalMs: 60 * 60_000,
    });
    if (!worker) throw new Error('expected a reconcile worker');
    await worker.init(workerDeps());
    await worker.start();
    onTestFinished(() => worker.stop());
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));

    platform.orgConnections.push({ id: 'conn-2', integrationId: 'test-provider', status: 'active' });
    await binding.linkOrgConnections();

    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2));
  });
});

describe('Connect intake connection helpers', () => {
  it('round-trips a connection id through its credential', () => {
    const credential = connectionCredential('gh-connect:', 'conn/1');
    expect(connectionIdOf('gh-connect:', credential)).toBe('conn/1');
    expect(connectionIdOf('other:', credential)).toBeNull();
    expect(connectionIdOf('gh-connect:', { type: 'app-installation', installationId: 1 })).toBeNull();
  });

  it('resolves only an active connection of the binding', async () => {
    const platform = await startFakePlatform();
    platform.orgConnections = [
      { id: 'conn-active', integrationId: 'test-provider', status: 'active' },
      { id: 'conn-reauth', integrationId: 'test-provider', status: 'needs_reauth' },
      { id: 'conn-foreign', integrationId: 'other-provider', status: 'active' },
      { id: 'conn-unlinked', integrationId: 'test-provider', status: 'active' },
    ];
    for (const id of ['conn-active', 'conn-reauth', 'conn-foreign']) platform.linked.add(id);
    const binding = bindingFor(platform);
    const notConnected = (id: string) => new Error(`not connected: ${id}`);

    await expect(activeConnectionById(binding, 'conn-active', notConnected)).resolves.toMatchObject({
      id: 'conn-active',
    });
    for (const id of ['conn-reauth', 'conn-foreign', 'conn-unlinked', 'conn-missing']) {
      await expect(activeConnectionById(binding, id, notConnected)).rejects.toThrow(`not connected: ${id}`);
    }
  });
});
