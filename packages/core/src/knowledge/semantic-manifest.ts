import { createHash } from 'node:crypto';
import type { KnowledgeIndexRecord, KnowledgeStorage } from '../storage/domains/knowledge';
import type { MastraVector } from '../vector';

export type Source = { kind: 'page' | 'note'; id: string } | { kind: 'item'; sequenceId: string; id: string };
export type Revision = { source: Source; digest: string };
type Batch = Revision & { ids: string[]; indexName: string; started: number };
type State = { indexName: string; dimension: number; ready: boolean; generation: string; previous?: string[] };
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sourceKey = (s: Source) => hash([s.kind, s.kind === 'item' ? s.sequenceId : null, s.id]);
const drop = (r: KnowledgeIndexRecord) => ({ key: r.key, expected: r.version, value: null });
const add = (key: string, value: unknown) => ({ key, expected: null, value: JSON.stringify(value) });
export const MIGRATE =
  'Semantic search not ready; keyword only. Run knowledge.reembed() from the start and follow nextCursor until complete.';

/** Every vector has a reverse record, but only the current source row makes it searchable. */
export class SemanticManifest {
  readonly namespace: string;
  constructor(
    readonly store: KnowledgeStorage,
    readonly vector: MastraVector,
    identity: string,
    private readonly initiallyEmpty = true,
  ) {
    this.namespace = identity;
    if (store.getCapabilities().supportsIndexRecords !== true)
      throw new Error('Knowledge semantic search requires atomic index records. Upgrade the storage adapter.');
  }
  read(keys: string[]) {
    return this.store.readIndexRecords({ namespace: this.namespace, keys });
  }
  list(prefix: string, limit: number) {
    return this.store.listIndexRecords({ namespace: this.namespace, prefix, limit });
  }
  commit(changes: Parameters<KnowledgeStorage['commitIndexRecords']>[0]['changes']) {
    return this.store.commitIndexRecords({ namespace: this.namespace, changes });
  }
  async state() {
    const [row] = await this.read(['state']);
    return row ? { row, state: JSON.parse(row.value) as State } : undefined;
  }
  async open(dimension: number, rebuild = false) {
    const current = await this.state();
    if (current && current.state.dimension === dimension && !rebuild) return current.state;
    const indexes = await this.vector.listIndexes();
    const generation = crypto.randomUUID();
    const prefix = 'krev' + this.namespace.slice(0, 16);
    const indexName = prefix + hash([dimension, generation]).slice(0, 20);
    const ready =
      !current &&
      this.initiallyEmpty &&
      !indexes.some(
        name =>
          /^knowledge[_-]pages[_-]dimension[_-]/.test(name) || (name.startsWith('krev') && !name.startsWith(prefix)),
      );
    const state: State = {
      indexName,
      dimension,
      generation,
      ready,
      previous: current ? [...(current.state.previous ?? []), current.state.indexName] : [],
    };
    await this.vector.createIndex({ indexName, dimension });
    if (await this.commit([{ ...add('state', state), expected: current?.row.version ?? null }])) return state;
    await this.vector.deleteIndex({ indexName });
    const winner = await this.state();
    if (!winner || winner.state.dimension !== dimension) throw new Error(MIGRATE);
    return winner.state;
  }
  async activate(indexName: string) {
    const current = await this.state();
    if (!current || current.state.indexName !== indexName) throw new Error(MIGRATE);
    const { row, state } = current;
    if (!state.ready && !(await this.commit([{ ...add('state', { ...state, ready: true }), expected: row.version }])))
      throw new Error(MIGRATE);
    while (await this.drainPrevious()) {
      /* each transaction deletes at most 500 rows */
    }
  }
  // The old name stays in state until both the index and all four record families are gone.
  async drainPrevious() {
    const current = await this.state();
    const old = current?.state.previous?.[0];
    if (!current || !current.state.ready || !old) return false;
    if ((await this.vector.listIndexes()).includes(old)) await this.vector.deleteIndex({ indexName: old });
    for (const kind of ['source', 'pending', 'debt', 'hit']) {
      const rows = await this.list(`${kind}:${old}:`, 500);
      if (rows.length) {
        if (!(await this.commit(rows.map(drop)))) throw new Error(MIGRATE);
        return true;
      }
    }
    const state = { ...current.state, previous: current.state.previous!.slice(1) };
    return this.commit([{ ...add('state', state), expected: current.row.version }]);
  }
  async active(source: Source, indexName: string) {
    const key = `source:${indexName}:${sourceKey(source)}`;
    const [row] = await this.read([key]);
    return { key, row, batch: row ? (JSON.parse(row.value) as Batch) : undefined };
  }
  // Delete only immutable batch IDs. A delayed cleanup cannot erase a later publication of the same text.
  async clean(record: KnowledgeIndexRecord) {
    const batch: Batch = JSON.parse(record.value);
    await this.vector.deleteVectors({ indexName: batch.indexName, ids: batch.ids });
    const hits = await this.read(batch.ids.map(id => 'hit:' + batch.indexName + ':' + id));
    await this.commit([drop(record), ...hits.map(drop)]);
  }
  async reconcile(indexName: string) {
    const pending = await this.list('pending:' + indexName + ':', 20);
    for (const row of pending) {
      const batch: Batch = JSON.parse(row.value);
      if (Date.now() - batch.started < 300_000) continue;
      await this.commit([drop(row), add('debt:' + indexName + ':' + batch.ids[0], batch)]);
    }
    const debt = await this.list('debt:' + indexName + ':', 1000);
    let remaining = debt.reduce((n, row) => n + JSON.parse(row.value).ids.length, 0);
    for (const row of debt.slice(0, 4)) {
      try {
        await this.clean(row);
        remaining -= JSON.parse(row.value).ids.length;
      } catch {
        continue;
      }
    }
    return remaining;
  }
  async retire(source: Source, indexName: string) {
    const { row, batch } = await this.active(source, indexName);
    if (!row || !batch) return;
    const key = 'debt:' + indexName + ':' + batch.ids[0];
    if (await this.commit([drop(row), add(key, batch)])) {
      const [record] = await this.read([key]);
      if (record) await this.clean(record);
    }
  }
  async publish(revision: Revision, embeddings: number[][], live: () => Promise<boolean>, offset = 0) {
    const dimension = embeddings[0]!.length;
    if (embeddings.some(e => e.length !== dimension)) throw new Error('Inconsistent embedding dimensions');
    const state = await this.open(dimension);
    const { indexName } = state;
    if (state.ready && state.previous?.length) await this.drainPrevious();
    if ((await this.reconcile(indexName)) >= 1000)
      throw new Error('Vector cleanup failed for 1000 or more chunks. Run knowledge.reembed() to rebuild the index.');
    const { key, row, batch } = await this.active(revision.source, indexName);
    if (batch?.digest === revision.digest && batch.ids.length >= offset + embeddings.length) return;
    if (!(await live())) return;
    const before = offset && batch?.digest === revision.digest ? batch.ids.slice(0, offset) : [];
    if (before.length !== offset) throw new Error('Page changed during backfill. Restart knowledge.reembed().');
    const nonce = crypto.randomUUID();
    const ids = embeddings.map((_, n) => hash([indexName, key, revision.digest, nonce, offset + n]));
    const next: Batch = { ...revision, ids, indexName, started: Date.now() };
    const pending = 'pending:' + indexName + ':' + nonce;
    if (!(await this.commit([add(pending, next), ...ids.map(id => add('hit:' + indexName + ':' + id, revision))])))
      throw new Error('Index reservation failed');
    const [reservation] = await this.read([pending]);
    if (!reservation) throw new Error('Index reservation expired');
    const returned = await this.vector.upsert({
      indexName,
      ids,
      vectors: embeddings,
      metadata: ids.map((_, n) => ({ ...revision.source, chunk: offset + n })),
    });
    if (!(await this.read([pending])).length) {
      // Recovery may have deleted these IDs before the vector adapter finished the upsert.
      await this.vector.deleteVectors({ indexName, ids }).catch(async () => {
        await this.commit([add('debt:' + indexName + ':' + nonce, next)]);
      });
      return;
    }
    if (returned.length !== ids.length || ids.some((id, i) => returned[i] !== id))
      throw new Error('Knowledge requires a vector adapter that preserves supplied IDs');
    const debt = 'debt:' + indexName + ':' + nonce;
    const replaced = batch?.ids.slice(before.length) ?? [];
    const changes = [
      drop(reservation),
      { ...add(key, { ...next, ids: [...before, ...ids] }), expected: row?.version ?? null },
    ];
    if (replaced.length) changes.push(add(debt, { ...batch, ids: replaced }));
    if (!(await live()) || !(await this.commit(changes))) {
      if (await this.commit([drop(reservation), add(debt, next)])) await this.cleanup(debt);
      return;
    }
    if (replaced.length) await this.cleanup(debt);
  }
  private async cleanup(key: string) {
    const [record] = await this.read([key]);
    if (record) await this.clean(record).catch(() => {});
  }
  async candidates(indexName: string, ids: string[]) {
    const hits = await this.read(ids.filter(id => /^[a-f0-9]{64}$/.test(id)).map(id => 'hit:' + indexName + ':' + id));
    const byId = new Map(hits.map(row => [row.key.slice(-64), JSON.parse(row.value) as Revision]));
    const keys = [...new Set([...byId.values()].map(r => `source:${indexName}:${sourceKey(r.source)}`))];
    const active = new Set((await this.read(keys)).flatMap(row => (JSON.parse(row.value) as Batch).ids));
    return ids.flatMap(id => (active.has(id) && byId.has(id) ? [byId.get(id)!] : []));
  }
}
