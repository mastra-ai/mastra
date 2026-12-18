import { createHash } from 'node:crypto';
import { UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorage } from '@mastra/core/storage';
import { intakeEvent, IntakeAcceptanceError } from '../../../integrations/intake-event.js';
import type { IntakeEvent } from '../../../integrations/intake-event.js';
import type { FactorySecretEncryption } from '../../../secret-encryption.js';

const table = 'factory_intake_deliveries';
export const deliveries: CollectionSchema = {
  name: table,
  columns: {
    id: { type: 'uuid-pk' },
    item: { type: 'text' },
    delivery: { type: 'text' },
    position: { type: 'bigint' },
    launches: { type: 'bigint', nullable: true },
    available: { type: 'bigint' },
    payload: { type: 'text', nullable: true },
    revision: { type: 'bigint', nullable: true },
    status: { type: 'text' },
  },
  uniqueIndexes: [
    { name: 'factory_intake_delivery', columns: ['item', 'delivery'] },
    { name: 'factory_intake_position', columns: ['item', 'position'] },
  ],
  indexes: [{ name: 'factory_intake_ready', columns: ['status', 'available'] }],
};

type Receipt = {
  id: string;
  delivery: string;
  item: string;
  position: number;
  launches?: number | null;
  available: number;
  payload: string | null;
  revision: number | null;
  status: string;
};

function digest(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Only the first outstanding observation of an item is runnable. A claim
// covers the launch gap, not workflow progress: a crashed launcher can be
// replaced using the same opaque run id.
export class IntakeDeliveries {
  constructor(
    private readonly storage: FactoryStorage,
    private readonly encryption: FactorySecretEncryption,
  ) {}

  async accept(input: IntakeEvent) {
    const event = intakeEvent.parse(input);
    const { integrationId, installationId, sourceId, kind, externalId, deliveryId, targets } = event;
    // A Linear issue UUID survives a move between projects and can arrive via
    // both team/project listings and Connect. Fence all three together.
    const item =
      integrationId === 'linear'
        ? digest([targets[0]?.orgId, integrationId, kind, externalId])
        : digest([targets[0]?.orgId, integrationId, installationId, sourceId, kind, externalId]);
    const delivery = digest([
      deliveryId,
      targets.map(t => JSON.stringify([t.orgId, t.projectId, t.connectionId, t.linkId])).sort(),
    ]);
    const payload = await this.encryption.encrypt(event);
    for (;;) {
      try {
        return await this.storage.withTransaction(
          async ops => {
            const prior = await ops.findOne<Receipt>(table, { item, delivery });
            if (prior && prior.status !== 'failed') return prior.id;
            const [last] = await ops.findMany<Receipt>(table, { item }, { orderBy: [['position', 'desc']], limit: 1 });
            // A provider redelivery can recover a quarantined receipt. Append it
            // behind newer work so it must pass the latest revision fence.
            if (prior) await ops.deleteMany(table, { id: prior.id, status: 'failed' });
            const row = await ops.insertOne<Receipt>(table, {
              item,
              delivery,
              position: (last?.position ?? 0) + 1,
              available: Date.now(),
              payload,
              // Pending rows carry the preceding watermark independently of receipt retention.
              revision: last?.status === 'done' || last?.status === 'failed' ? last.revision : null,
              status: !last || last.status === 'done' || last.status === 'failed' ? 'ready' : 'queued',
            });
            return row.id;
          },
          { isolationLevel: 'serializable' },
        );
      } catch (error) {
        if (!(error instanceof UniqueViolationError) || error.collection !== table) throw new IntakeAcceptanceError();
      }
    }
  }

  async claim(limit: number, now = Date.now()) {
    const rows = await this.storage.ops.findMany<Receipt>(
      table,
      { status: 'ready' },
      { orderBy: [['available', 'asc']], limit },
    );
    const ids: string[] = [];
    for (const { id, available } of rows) {
      if (available > now) break;
      if (await this.storage.ops.updateMany(table, { id, status: 'ready', available }, { available: now + 60_000 }))
        ids.push(id);
    }
    return ids;
  }

  async resolve(id: string) {
    const row = await this.storage.ops.findOne<Receipt>(table, { id, status: 'ready' });
    if (!row?.payload) return;
    const event = intakeEvent.parse((await this.encryption.decrypt(row.payload)).value);
    return { event, previousRevision: row.revision };
  }

  async prune(now = Date.now()) {
    for (const status of ['failed', 'done']) {
      const expired = await this.storage.ops.findMany<Receipt>(
        table,
        { status },
        { orderBy: [['available', 'asc']], limit: 64 },
      );
      for (const row of expired) {
        if (row.available > now - 7 * 86400_000) break;
        await this.storage.ops.deleteMany(table, { id: row.id, status });
      }
    }
  }

  async reserveLaunch(id: string) {
    const row = await this.storage.ops.findOne<Receipt>(table, { id, status: 'ready' });
    if (!row) return false;
    if ((row.launches ?? 0) >= 3) {
      await this.finish(id, row.revision, false, true);
      return 'exhausted' as const;
    }
    return !!(await this.storage.ops.updateMany(
      table,
      { id, status: 'ready', available: row.available, launches: row.launches ?? null },
      { launches: (row.launches ?? 0) + 1 },
    ));
  }

  async finish(id: string, revision: number | null, rediscover = false, failed = false) {
    return this.storage.withTransaction(
      async ops => {
        const row = await ops.findOne<Receipt>(table, { id, status: 'ready' });
        if (!row) return false;
        const changed = await ops.updateMany(
          table,
          { id, status: 'ready' },
          {
            status: failed ? 'failed' : 'done',
            payload: failed ? row.payload : null,
            revision,
            available: Date.now(),
            ...(rediscover && { delivery: id }),
          },
        );
        if (!changed) return false;
        await ops.updateMany(
          table,
          { item: row.item, position: row.position + 1, status: 'queued' },
          { status: 'ready', revision },
        );
        return true;
      },
      { isolationLevel: 'serializable' },
    );
  }
}
