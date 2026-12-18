import type { KnowledgeStorage } from './base';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from './base';

type Entity = { kind: 'page' | 'note'; id: string } | { kind: 'item'; id: string; externalId: string };
const entityKey = (entity: Entity) =>
  JSON.stringify([entity.kind, entity.id, entity.kind === 'item' ? entity.externalId : null]);
const sourceKey = (digest: string) => JSON.stringify(['source', digest]);

export class KnowledgeWithdrawnError extends Error {
  constructor() {
    super('This Knowledge entity or source has been withdrawn.');
    this.name = 'KnowledgeWithdrawnError';
  }
}

/** Append-only records. No foreign keys to transient importer bindings or nodes. */
export interface KnowledgeWithdrawalRows {
  init(): Promise<void>;
  ready(): Promise<boolean>;
  lock(): Promise<void>;
  values(kind: 'link' | 'marker' | 'group', key: string): Promise<string[]>;
  append(kind: 'link' | 'marker' | 'group', key: string, value: string): Promise<void>;
}

/** @internal Use only inside a storage transaction, after the structure and writer fences. */
export class KnowledgeWithdrawalLedger {
  constructor(private readonly rows: KnowledgeWithdrawalRows) {}
  init() {
    return this.rows.init();
  }
  async requireReady() {
    if (!(await this.rows.ready())) throw new KnowledgeUnsupportedCapabilityError('initialized withdrawals');
  }
  async lock() {
    await this.requireReady();
    await this.rows.lock();
  }
  async check(entities: Entity[], sources: string[] = []) {
    await this.lock();
    for (const key of [...entities.map(entityKey), ...sources.map(sourceKey)]) {
      if ((await this.rows.values('marker', key)).length) throw new KnowledgeWithdrawnError();
      for (const linked of await this.rows.values('link', key)) {
        if ((await this.rows.values('marker', linked)).length) throw new KnowledgeWithdrawnError();
      }
    }
  }
  async link(entity: Entity, source: string) {
    await this.check([entity], [source]);
    await this.rows.append('link', entityKey(entity), sourceKey(source));
  }
  async mark(input: { groupId: string; entities: Entity[]; sources: string[] }) {
    await this.lock();
    const keys = new Set([...input.entities.map(entityKey), ...input.sources.map(sourceKey)]);
    for (const entity of input.entities) {
      for (const linked of await this.rows.values('link', entityKey(entity))) keys.add(linked);
    }
    const bytes = new TextEncoder().encode(JSON.stringify([...keys].sort()));
    const digest = Array.from(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)), byte =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    const existing = await this.rows.values('group', input.groupId);
    if (existing.length && (existing.length !== 1 || existing[0] !== digest))
      throw new KnowledgeConflictError(input.groupId);
    await this.rows.append('group', input.groupId, digest);
    for (const key of keys) await this.rows.append('marker', key, input.groupId);
  }
}

export function requireLedger(store: KnowledgeStorage) {
  if (!store.withdrawals) throw new KnowledgeUnsupportedCapabilityError('withdrawals');
  return store.withdrawals;
}
