import { UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorageOps } from '@mastra/core/storage';

const table = 'factory_intake_discovery';
export const discoveryRequests: CollectionSchema = {
  name: table,
  columns: {
    id: { type: 'uuid-pk' },
    integration: { type: 'text' },
    org: { type: 'text' },
    link: { type: 'text' },
    generation: { type: 'text' },
    connection: { type: 'text' },
    repository: { type: 'text' },
    available: { type: 'bigint' },
  },
  indexes: [{ name: 'factory_discovery_due', columns: ['integration', 'available'] }],
};

export type DiscoveryRequest = {
  id: string;
  integration: string;
  org: string;
  link: string;
  generation: string;
  connection: string;
  repository: string;
  available: number;
};

export async function requestImport(
  ops: FactoryStorageOps,
  integration: string,
  org: string,
  link: { id: string; connectionId: string; repositoryId: string },
) {
  const scope = { integration, org, link: link.id, connection: link.connectionId, repository: link.repositoryId };
  // Coalesce only unclaimed requests. A selection made during an import must survive its completion.
  const pending = await ops.findOne<DiscoveryRequest>(table, { ...scope, available: 0 });
  if (pending) return pending;
  // A concurrent selection needs its own listing, but shared revisions belong to the same import.
  const active = await ops.findOne<DiscoveryRequest>(table, scope);
  return ops.insertOne<DiscoveryRequest>(table, {
    ...scope,
    generation: active?.generation ?? crypto.randomUUID(),
    available: 0,
  });
}

const clocks = 'factory_discovery_clocks';
export const discoveryClocks: CollectionSchema = {
  name: clocks,
  columns: {
    id: { type: 'uuid-pk' },
    integration: { type: 'text' },
    owner: { type: 'text' },
    expires: { type: 'bigint' },
    next: { type: 'json' },
    requested: { type: 'boolean', nullable: true },
  },
  uniqueIndexes: [{ name: 'factory_discovery_integration', columns: ['integration'] }],
};
type Clock = {
  requested?: boolean;
  id: string;
  integration: string;
  owner: string;
  expires: number;
  next: Record<string, number>;
};

export class DiscoveryRequests {
  constructor(private readonly ops: FactoryStorageOps) {}

  async requestScan(integration: string) {
    // A request arriving mid-scan must survive the owner's clock update.
    await this.ops.updateMany(clocks, { integration }, { requested: true });
  }

  clock(integration: string) {
    return this.ops.findOne<Clock>(clocks, { integration });
  }

  async acquire(integration: string, owner: string, now = Date.now()) {
    const prior = await this.clock(integration);
    const patch = { owner, expires: now + 60_000 };
    if (!prior) {
      try {
        return await this.ops.insertOne<Clock>(clocks, { integration, ...patch, next: {} });
      } catch (e) {
        if (e instanceof UniqueViolationError && e.collection === clocks) return;
        throw e;
      }
    }
    if (prior.expires > now) return;
    if (await this.ops.updateMany(clocks, { integration, owner: prior.owner, expires: prior.expires }, patch))
      return { ...prior, ...patch };
  }

  async consumeRequest(integration: string, owner: string) {
    return this.ops.updateMany(clocks, { integration, owner, requested: true }, { requested: false, next: {} });
  }

  async renew(integration: string, owner: string, now = Date.now()) {
    const clock = await this.clock(integration);
    if (
      !clock ||
      clock.owner !== owner ||
      clock.expires <= now ||
      !(await this.ops.updateMany(clocks, { integration, owner }, { expires: now + 60_000 }))
    )
      throw Error('Discovery ownership lost');
  }

  release(integration: string, owner: string, next?: Record<string, number>) {
    return this.ops.updateMany(clocks, { integration, owner }, { expires: 0, owner: '', ...(next ? { next } : {}) });
  }

  async due(integration: string, now = Date.now()) {
    const rows = await this.ops.findMany<DiscoveryRequest>(
      table,
      { integration },
      {
        limit: 32,
        orderBy: [
          ['available', 'asc'],
          ['id', 'asc'],
        ],
      },
    );
    return rows.filter(row => row.available <= now);
  }

  async claim(row: DiscoveryRequest, now = Date.now()) {
    if (row.available > now) return;
    const available = now + 60_000;
    if (await this.ops.updateMany(table, { id: row.id, available: row.available }, { available }))
      return { id: row.id, available };
  }

  resolve(ref: Pick<DiscoveryRequest, 'id' | 'available'>) {
    return this.ops.findOne<DiscoveryRequest>(table, { id: ref.id, available: ref.available });
  }

  finish(ref: Pick<DiscoveryRequest, 'id' | 'available'>) {
    return this.ops.deleteMany(table, { id: ref.id, available: ref.available });
  }
}
