import { createHash } from 'node:crypto';
import type { KnowledgeIndexRecord, KnowledgeStorage, KnowledgeSequenceItemRecord } from '../storage/domains/knowledge';
import type { MastraVector } from '../vector';

export type Source =
  | { kind: 'page'; id: string }
  | { kind: 'note'; id: string; pageId?: string }
  | { kind: 'item'; sequenceId: string; id: string };
export type Revision = { source: Source; digest: string; splitter?: 1 };

/** Never append to an ambiguous old prefix. A full capped page cannot be partial. */
export function compatiblePrefix(batch: { ids: string[]; splitter?: 1 }, revision: { splitter?: 1 }) {
  return !revision.splitter || batch.splitter === revision.splitter || batch.ids.length >= 100;
}
type Batch = Revision & { ids: string[]; indexName: string; started: number };
type Reserved = {
  revision: Revision;
  live: () => Promise<boolean>;
  offset: number;
  key: string;
  row?: KnowledgeIndexRecord;
  before: string[];
  ids: string[];
  next: Batch;
  pending: string;
  reservation: KnowledgeIndexRecord;
  returned: string[];
};
type State = { indexName: string; dimension: number; ready: boolean; generation: string; previous?: string[] };
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sourceKey = (s: Source) => hash([s.kind, s.kind === 'item' ? s.sequenceId : null, s.id]);
// Allow rolling workers the same window as an in-flight vector reservation.
const GRACE_MS = 300_000;
const drop = (r: KnowledgeIndexRecord) => ({ key: r.key, expected: r.version, value: null });
const add = (key: string, value: unknown) => ({ key, expected: null, value: JSON.stringify(value) });
export const MIGRATE =
  'Semantic search not ready; keyword only. Run knowledge.reembed() from the start and follow nextCursor until complete.';

/** Every vector has a reverse record, but only the current source row makes it searchable. */
export class SemanticManifest {
  readonly namespace: string;
  constructor(
    readonly store: KnowledgeStorage,
    readonly vector: MastraVector & { knowledgeIndexOptions?: (dimension: number) => object },
    private readonly identity: string,
    private readonly itemHasText: (item: KnowledgeSequenceItemRecord) => boolean,
    private readonly initiallyEmpty = true,
    private readonly backfill = false,
  ) {
    // A model switch and its retirement tickets must share one atomic storage batch.
    this.namespace = hash(['knowledge-models-v1', vector.id]);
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
  async state(identity = this.identity) {
    const [row] = await this.read(['state:' + identity]);
    return row ? { row, state: JSON.parse(row.value) as State } : undefined;
  }
  // Storage has no compare-only guard. Each writer refreshes the model row, so
  // a version change without a generation change can be unrelated contention.
  private async commitFor(
    indexName: string,
    changes: Parameters<SemanticManifest['commit']>[0],
    transition?: { from: KnowledgeIndexRecord; to: State },
    live?: () => Promise<boolean>,
  ) {
    let row = transition?.from ?? (await this.state())?.row;
    for (let attempt = 0; attempt < 64; attempt++) {
      if (!row || (JSON.parse(row.value) as State).indexName !== indexName) return false;
      // Transitions must not overwrite other transitions, even within a generation.
      if (transition && row.value !== transition.from.value) return false;
      const guard = {
        key: row.key,
        expected: row.version,
        value: transition ? JSON.stringify(transition.to) : row.value,
      };
      if (live && !(await live())) return false;
      if (await this.commit([...changes, guard])) return true;
      const previous = row.version;
      // Spread competing writers out and fetch the version after the wait.
      await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * Math.min(32, 2 ** attempt))));
      row = (await this.state())?.row;
      if (!row || row.version === previous) return false;
    }
    throw new Error('Concurrent Knowledge index publications. Retry indexing.');
  }
  // A full scan may select a new dimension only on its first publication.
  // After that, even a successful concurrent rebuild must invalidate the scan.
  private scan?: { generation?: string; first: boolean };
  beginScan(generation: string | undefined, first: boolean) {
    this.scan = { generation, first };
  }
  get awaitingFirstPublication() {
    return this.scan?.first === true;
  }
  checkScan(state?: State) {
    if (this.scan && this.scan.generation !== state?.generation) throw new Error(MIGRATE);
  }
  private async abandon(intent: KnowledgeIndexRecord, indexName: string, creator = false) {
    const key = 'garbage:' + indexName;
    if (!(await this.commit([drop(intent), add(key, [indexName])]))) {
      if (!creator) return;
      // Maintenance may have drained the intent before createIndex returned.
      // Only the creator knows this unique name can no longer be published.
      // A lost commit acknowledgement, however, can mean it is already live.
      const current = (await this.state())?.state;
      if (current?.indexName === indexName || current?.previous?.includes(indexName)) return;
      // Refresh existing debt too: an earlier drain may have seen no index.
      const [prior] = await this.read([key]);
      if (!(await this.commit([{ ...add(key, [indexName]), expected: prior?.version ?? null }]))) {
        await this.commit([add(key, [indexName])]);
      }
    }
    const [debt] = await this.read([key]);
    if (debt && (await this.drain(indexName))) await this.commit([drop(debt)]);
  }
  async open(dimension: number, rebuild = false) {
    const current = await this.state();
    this.checkScan(current?.state);
    if (current && current.state.dimension === dimension && !rebuild) return current.state;
    if (current && !rebuild && (!this.backfill || !this.scan?.first)) throw new Error(MIGRATE);
    const [active] = await this.read(['active']);
    if (!current && active && !this.backfill) throw new Error(MIGRATE);
    const indexes = await this.vector.listIndexes();
    const generation = crypto.randomUUID();
    const prefix = 'krev' + this.identity.slice(0, 16);
    const indexName = prefix + hash([dimension, generation]).slice(0, 20);
    const ready =
      !active &&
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
    const key = 'creating:' + indexName;
    if (!(await this.commit([add(key, Date.now() + GRACE_MS)]))) throw new Error(MIGRATE);
    const [intent] = await this.read([key]);
    if (!intent) throw new Error(MIGRATE);
    try {
      await this.vector.createIndex({ ...this.vector.knowledgeIndexOptions?.(dimension), indexName, dimension });
      if (
        await this.commit([
          drop(intent),
          { ...add('state:' + this.identity, state), expected: current?.row.version ?? null },
          ...(ready ? [add('active', this.identity)] : []),
        ])
      ) {
        if (this.scan) this.scan.generation = state.generation;
        return state;
      }
    } catch (error) {
      await this.abandon(intent, indexName, true).catch(() => {});
      throw error;
    }
    await this.abandon(intent, indexName, true);
    const winner = await this.state();
    this.checkScan(winner?.state);
    if (!winner || winner.state.dimension !== dimension) throw new Error(MIGRATE);
    return winner.state;
  }
  async activate(indexName: string) {
    const current = await this.state();
    if (!current || current.state.indexName !== indexName) throw new Error(MIGRATE);
    const { row, state } = current;
    const ticketKey = 'retire:' + this.identity;
    const records = await this.read(['active', ticketKey]);
    const active = records.find(r => r.key === 'active');
    const cancel = records.find(r => r.key === ticketKey);
    const previous = active && (JSON.parse(active.value) as string);
    if (!state.ready || previous !== this.identity) {
      if (!(await this.vector.listIndexes()).includes(indexName)) throw new Error(MIGRATE);
      // Switching back within the grace period cancels the ticket. A collector that
      // already read it can no longer detach this generation with its old version.
      const switched = await this.commitFor(
        indexName,
        [
          { ...add('active', this.identity), expected: active?.version ?? null },
          ...(cancel ? [drop(cancel)] : []),
          ...(previous && previous !== this.identity ? [add('retire:' + previous, Date.now() + GRACE_MS)] : []),
        ],
        { from: row, to: { ...state, ready: true } },
      );
      if (!switched) throw new Error(MIGRATE);
    }
    await this.maintain();
  }

  // Delete one bounded batch. The owner record remains until the index and all
  // record families are gone, even when a remote deletion fails halfway.
  private async drain(indexName: string) {
    // The generation has already been detached by CAS. No new reservation
    // can start, but a crashed writer may still have an upsert in flight.
    if (this.vector.disposeKnowledgeIndex) {
      await this.vector.disposeKnowledgeIndex({ indexName });
    } else {
      if (
        (await this.list('pending:' + indexName + ':', 1)).length ||
        (await this.list('watch:' + indexName + ':', 1)).length
      )
        return false;
      if ((await this.vector.listIndexes()).includes(indexName)) await this.vector.deleteIndex({ indexName });
    }
    if ((await this.vector.listIndexes()).includes(indexName)) return false;
    let remaining = 500;
    // Drop reservations before debt: a returning writer can still swap one for debt.
    for (const kind of ['pending', 'watch', 'source', 'debt', 'unverified', 'hit']) {
      const rows = await this.list(`${kind}:${indexName}:`, remaining);
      if (rows.length && !(await this.commit(rows.map(drop)))) return false;
      remaining -= rows.length;
      if (!remaining) return false;
    }
    return true;
  }

  async maintain() {
    // Cleanup is not a prerequisite for searching or publishing the new model.
    try {
      const current = await this.state();
      if (!current?.state.ready) return;
      const [creating] = await this.list('creating:', 1);
      if (creating && Number(creating.value) <= Date.now())
        await this.abandon(creating, creating.key.slice('creating:'.length));
      const previous = current.state.previous ?? [];
      for (const old of previous.slice(0, 2)) {
        if (!(await this.drain(old))) return;
      }
      if (previous.length) {
        const state = { ...current.state, previous: previous.slice(2) };
        await this.commitFor(state.indexName, [], { from: current.row, to: state });
        return;
      }
      const [active] = await this.read(['active']);
      if (!active || JSON.parse(active.value) !== this.identity) return;
      let [debt] = await this.list('garbage:', 1);
      if (!debt) {
        const [ticket] = (await this.list('retire:', 1000)).sort((a, b) => Number(a.value) - Number(b.value));
        if (!ticket || Number(ticket.value) > Date.now()) return;
        const identity = ticket.key.slice('retire:'.length);
        const old = await this.state(identity);
        if (!old) {
          await this.commit([drop(ticket)]);
          return;
        }
        // Give a writer that started just before the deadline time to publish.
        const pending = await this.list('pending:' + old.state.indexName + ':', 1000);
        if (pending.some(r => Date.now() - (JSON.parse(r.value) as Batch).started < GRACE_MS)) return;
        const key = 'garbage:' + old.state.indexName;
        // Detach before touching the vector store. Subsequent attempts to reuse
        // this model get fresh random names, never one owned by a collector.
        if (
          !(await this.commit([
            drop(ticket),
            drop(old.row),
            add(key, [old.state.indexName, ...(old.state.previous ?? [])]),
          ]))
        )
          return;
        [debt] = await this.read([key]);
      }
      if (!debt) return;
      const names = JSON.parse(debt.value) as string[];
      if (await this.drain(names[0]!))
        await this.commit([
          names.length === 1 ? drop(debt) : { ...add(debt.key, names.slice(1)), expected: debt.version },
        ]);
    } catch {
      // A subsequent search or write retries the durable ticket.
    }
  }
  async pagePrefixes(indexName: string, ids: string[]) {
    const keys = ids.map(id => `source:${indexName}:${sourceKey({ kind: 'page', id })}`);
    const batches = (await this.read(keys)).map(row => JSON.parse(row.value) as Batch);
    return new Map(batches.map(batch => [batch.source.id, batch]));
  }
  async active(source: Source, indexName: string) {
    const key = `source:${indexName}:${sourceKey(source)}`;
    const [row] = await this.read([key]);
    return { key, row, batch: row ? (JSON.parse(row.value) as Batch) : undefined };
  }
  // Delete only immutable batch IDs. A delayed cleanup cannot erase a later publication of the same text.
  // Only an exact negative read can discharge debt. A watch outlives an empty
  // read: an interrupted upsert can still arrive after that read.
  async clean(record: KnowledgeIndexRecord) {
    const { indexName, ids }: Batch = JSON.parse(record.value);
    const watch = record.key.startsWith('watch:');
    if (!this.vector.hasKnowledgeVectors && record.key.startsWith('debt:')) {
      if (
        !(await this.commit([drop(record), add(record.key.replace(/^debt:/, 'unverified:'), JSON.parse(record.value))]))
      )
        throw new Error('Cleanup work changed');
    }
    await this.vector.deleteVectors({ indexName, ids });
    if (
      watch ||
      !this.vector.hasKnowledgeVectors ||
      (!this.store.lockEmbeddingSource && record.key.startsWith('unverified:'))
    )
      return;
    if ((await this.vector.hasKnowledgeVectors({ indexName, ids })) !== false)
      throw new Error('Knowledge vectors still present');
    const hits = await this.read(ids.map(id => 'hit:' + indexName + ':' + id));
    if (!(await this.commit([drop(record), ...hits.map(drop)]))) throw new Error('Cleanup work changed');
  }

  private async expire(row: KnowledgeIndexRecord) {
    const batch: Batch = JSON.parse(row.value);
    if (Date.now() - batch.started < GRACE_MS) return false;
    return this.commitFor(batch.indexName, [drop(row), add(row.key.replace(/^pending:/, 'watch:'), batch)]);
  }

  private async detach(
    row: KnowledgeIndexRecord,
    inspected?: { indexName: string; isCurrent: () => Promise<boolean> },
  ) {
    const batch: Batch = JSON.parse(row.value);
    const { source, indexName } = batch;
    if (inspected && inspected.indexName !== indexName) return;
    // Without a transactional ownership check, preserve the immutable IDs
    // as unverified even after a successful best-effort physical deletion.
    const guarded = !!this.store.lockEmbeddingSource;
    const key = (guarded ? 'debt:' : 'unverified:') + indexName + ':' + batch.ids[0];
    const detach = async (tx: KnowledgeStorage) => {
      const noteId = source.kind === 'note' ? source.id : undefined;
      const pageId =
        source.kind === 'item'
          ? source.sequenceId
          : source.kind === 'page'
            ? source.id
            : (source.pageId ?? (await tx.getNote({ id: source.id, read: 'all', includeDeleted: true }))?.pageId);
      if (!pageId) throw new Error('Unknown embedding parent');
      await tx.lockEmbeddingSource?.(pageId, noteId, source.kind === 'item' ? source.id : undefined);
      const page = await tx.getPage({ id: pageId, read: 'all' });
      if (!page) throw new Error('Unknown embedding parent');
      if (!page.deletedAt) {
        if (source.kind === 'page') return;
        if (source.kind === 'note') {
          const note = await tx.getNote({ id: source.id, read: 'all', includeDeleted: true });
          if (!note || note.pageId !== pageId) throw new Error('Unknown embedding owner');
          if (!note.deletedAt) return;
        } else {
          const item = await tx.sequences?.getItem({ sequenceId: source.sequenceId, id: source.id, read: 'all' });
          if (!item) throw new Error('Unknown embedding item');
          if (!item.deletedAt && this.itemHasText(item)) return;
        }
      }
      const guards = await tx.readIndexRecords({
        namespace: this.namespace,
        keys: ['active', 'state:' + this.identity],
      });
      const active = guards.find(r => r.key === 'active');
      const model = guards.find(r => r.key === 'state:' + this.identity);
      const state: State | undefined = model && JSON.parse(model.value);
      // A targeted job owns its inspected index even before activation. Sweeps never do.
      const serving = state?.ready && active && JSON.parse(active.value) === this.identity;
      if (state?.indexName !== indexName || (!serving && !(inspected && state?.ready === false))) {
        if (inspected) return;
        throw new Error(MIGRATE);
      }
      if (inspected && !(await inspected.isCurrent())) return;
      const ok = await tx.commitIndexRecords({
        namespace: this.namespace,
        changes: [
          ...guards.map(r => ({ key: r.key, value: r.value, expected: r.version })),
          drop(row),
          add(key, batch),
        ],
      });
      if (!ok && inspected) return;
      if (!ok) throw new Error('Embedding changed during cleanup');
      return key;
    };
    return guarded ? this.store.transaction(detach) : detach(this.store);
  }

  // Restore signals contain no text. Reindexing the live note discharges the
  // signal on the next sweep, without spending embedding credits here.
  private async confirmRestore(row: KnowledgeIndexRecord, indexName: string) {
    const { id, version } = JSON.parse(row.value);
    const note = await this.store.getNote({ id, read: 'all', includeDeleted: true });
    if (!note || note.version < version) return false;
    if (!note.deletedAt) {
      const { batch } = await this.active({ kind: 'note', id }, indexName);
      if (batch?.digest !== hash(note.text)) return false;
    }
    return this.store.commitIndexRecords({ namespace: 'knowledgerestores', changes: [drop(row)] });
  }

  async sweep({ limit = 50, cursor }: { limit?: number; cursor?: string }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Invalid cleanup limit');
    if (cursor === undefined) await this.maintain();
    const current = await this.state();
    const [active] = await this.read(['active']);
    const result = {
      remaining: 0,
      pending: 0,
      unverified: 0,
      unresolved: 0,
      restores: 0,
      generationWork: false,
      complete: true,
      nextCursor: null as string | null,
    };
    if (!current?.state.ready || !active || JSON.parse(active.value) !== this.identity) {
      if (cursor !== undefined) throw new Error('Stale cleanup cursor');
      result.generationWork =
        !!current ||
        !!active ||
        (await this.list('garbage:', 1)).length > 0 ||
        (await this.list('creating:', 1)).length > 0;
      return result;
    }
    const { indexName, generation, previous } = current.state;
    result.generationWork =
      !!previous?.length ||
      !!(await this.list('creating:', 1)).length ||
      !!(await this.list('garbage:', 1)).length ||
      !!(await this.list('retire:', 1)).length;
    const phases = ['source', 'pending', 'watch', 'debt', 'unverified', 'restore'];
    let phase = 0;
    let after: string | undefined;
    const token = (p: number, key: string) =>
      Buffer.from(
        JSON.stringify([1, hash([this.namespace, this.identity, indexName, generation, p, key]), p, key]),
      ).toString('base64url');
    const prefix = (p: number) => (phases[p] === 'restore' ? 'restore:' : phases[p] + ':' + indexName + ':');
    if (cursor !== undefined) {
      try {
        const fields = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        phase = fields[2];
        after = fields[3];
        if (
          !Number.isInteger(phase) ||
          !phases[phase] ||
          typeof after !== 'string' ||
          !after.startsWith(prefix(phase)) ||
          token(phase, after) !== cursor
        )
          throw new Error();
      } catch {
        throw new Error('Invalid cleanup cursor');
      }
    }
    for (; phase < phases.length; phase++, after = undefined) {
      const kind = phases[phase];
      const rows = await this.store.listIndexRecords({
        namespace: kind === 'restore' ? 'knowledgerestores' : this.namespace,
        prefix: prefix(phase),
        after,
        limit,
      });
      for (const row of rows) {
        if (kind === 'restore') {
          if (!(await this.confirmRestore(row, indexName).catch(() => false))) result.restores++;
        } else {
          const batch: Batch = JSON.parse(row.value);
          try {
            if (kind === 'debt' && !this.vector.hasKnowledgeVectors) {
              // Defer the delete to the unverified phase to count a failed batch only once.
              if (!(await this.commit([drop(row), add(row.key.replace(/^debt:/, 'unverified:'), batch)])))
                result.unresolved++;
            } else if (kind === 'source') await this.detach(row);
            else if (kind === 'pending') {
              if (!(await this.expire(row))) result.pending += batch.ids.length;
            } else {
              await this.clean(row);
              if (kind === 'watch') result.pending += batch.ids.length;
              if (kind === 'unverified' && (!this.vector.hasKnowledgeVectors || !this.store.lockEmbeddingSource))
                result.unverified += batch.ids.length;
            }
          } catch {
            if (kind === 'watch') result.pending += batch.ids.length;
            else if (kind === 'debt' && this.vector.hasKnowledgeVectors) result.remaining += batch.ids.length;
            else if (kind === 'unverified') result.unverified += batch.ids.length;
            else result.unresolved++;
          }
        }
        if (--limit === 0) return { ...result, complete: false, nextCursor: token(phase, row.key) };
      }
    }
    if ((await this.state())?.state.generation !== generation) throw new Error(MIGRATE);
    return result;
  }
  async reconcile(indexName: string) {
    const pending = await this.list('pending:' + indexName + ':', 20);
    for (const row of pending) await this.expire(row);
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
  // Unlike retirement, the rejected revision is still live. Detach only its
  // exact row, leaving earlier generations and concurrent publications alone.
  async discardRejected(revision: Revision, live: () => Promise<boolean>) {
    const state = (await this.state())?.state;
    this.checkScan(state);
    if (!(await live())) throw new Error('Source changed during backfill');
    if (!state) return;
    const { indexName } = state;
    const { batch, row } = await this.active(revision.source, indexName);
    if (!row || batch?.digest !== revision.digest) return;
    const debt = `debt:${indexName}:${batch.ids[0]}`;
    if (!(await this.commitFor(indexName, [drop(row), add(debt, batch)], undefined, live))) throw new Error(MIGRATE);
    const [record] = await this.read([debt]);
    if (record) await this.clean(record);
  }
  async retire(source: Source, indexName: string, inspected?: { version: string; isCurrent: () => Promise<boolean> }) {
    const { row } = await this.active(source, indexName);
    if (!row || (inspected && row.version !== inspected.version)) return false;
    const key = await this.detach(row, inspected && { indexName, isCurrent: inspected.isCurrent });
    if (!key) return false;
    const [record] = await this.read([key]);
    if (record) await this.clean(record);
    return true;
  }
  async publish(
    revision: Revision,
    embeddings: number[][],
    live: () => Promise<boolean>,
    offset = 0,
    expectedGeneration?: string,
  ) {
    const dimension = embeddings[0]!.length;
    if (embeddings.some(e => e.length !== dimension)) throw new Error('Inconsistent embedding dimensions');
    // A reconciler's prefix belongs only to the generation it inspected. Never reopen it on a replacement.
    const state = expectedGeneration ? (await this.state())?.state : await this.open(dimension);
    if (!state || (expectedGeneration && state.generation !== expectedGeneration)) return;
    if (state.dimension !== dimension) throw new Error(MIGRATE);
    if (this.scan) this.scan.first = false;
    const { indexName } = state;
    if (state.ready) await this.maintain();
    if ((await this.reconcile(indexName)) >= 1000)
      throw new Error('Vector cleanup failed for 1000 or more chunks. Run knowledge.reembed() to rebuild the index.');
    const { key, row, batch } = await this.active(revision.source, indexName);
    if (
      batch?.digest === revision.digest &&
      compatiblePrefix(batch, revision) &&
      batch.ids.length >= offset + embeddings.length
    )
      return;
    if (!(await live())) return;
    const before =
      offset && batch?.digest === revision.digest && compatiblePrefix(batch, revision)
        ? batch.ids.slice(0, offset)
        : [];
    if (before.length !== offset) throw new Error('Page changed during backfill. Restart knowledge.reembed().');
    const nonce = crypto.randomUUID();
    const ids = embeddings.map((_, n) => hash([indexName, key, revision.digest, nonce, offset + n]));
    const next: Batch = { ...revision, ids, indexName, started: Date.now() };
    const pending = 'pending:' + indexName + ':' + nonce;
    if (
      !(await this.commitFor(indexName, [
        add(pending, next),
        ...ids.map(id => add('hit:' + indexName + ':' + id, revision)),
      ]))
    ) {
      if (expectedGeneration && (await this.state())?.state.generation !== expectedGeneration) return;
      throw new Error('Index reservation failed');
    }
    const [reservation] = await this.read([pending]);
    if (!reservation) throw new Error('Index reservation expired');
    const returned = await this.vector.upsert({
      indexName,
      ids,
      vectors: embeddings,
      metadata: ids.map((_, n) => ({ ...revision.source, chunk: offset + n })),
    });
    await this.finish(
      { revision, live, offset, key, row, before, ids, next, pending, reservation, returned },
      indexName,
      expectedGeneration,
    );
  }

  /**
   * Publishes one embedded batch of several sources with a fixed number of index writes. Returns the
   * positions it settled; the caller publishes the rest one at a time, so a source that changed or
   * was published elsewhere meanwhile never holds back the others.
   */
  async publishTogether(
    entries: { revision: Revision; embeddings: number[][]; offset: number }[],
    isLive: (revisions: Revision[]) => Promise<boolean[]>,
    expectedGeneration?: string,
  ): Promise<Set<number>> {
    const settled = new Set<number>();
    const dimension = entries[0]!.embeddings[0]!.length;
    const keys = new Set(entries.map(e => sourceKey(e.revision.source)));
    if (keys.size < entries.length || entries.some(e => e.embeddings.some(v => v.length !== dimension))) return settled;
    const state = expectedGeneration ? (await this.state())?.state : await this.open(dimension);
    if (!state || (expectedGeneration && state.generation !== expectedGeneration)) return settled;
    if (state.dimension !== dimension) throw new Error(MIGRATE);
    if (this.scan) this.scan.first = false;
    const { indexName } = state;
    if (state.ready) await this.maintain();
    if ((await this.reconcile(indexName)) >= 1000) return settled;
    const keyOf = (revision: Revision) => `source:${indexName}:${sourceKey(revision.source)}`;
    const rows = new Map((await this.read(entries.map(e => keyOf(e.revision)))).map(row => [row.key, row]));
    const live = await isLive(entries.map(e => e.revision));
    const reserved = entries.flatMap(({ revision, embeddings, offset }, at) => {
      const key = keyOf(revision);
      const row = rows.get(key);
      const batch: Batch | undefined = row && JSON.parse(row.value);
      const same = batch?.digest === revision.digest && compatiblePrefix(batch, revision);
      if (!live[at] || (same && batch.ids.length >= offset + embeddings.length)) {
        settled.add(at);
        return [];
      }
      const before = offset && same ? batch.ids.slice(0, offset) : [];
      if (before.length !== offset) return [];
      const nonce = crypto.randomUUID();
      const ids = embeddings.map((_, n) => hash([indexName, key, revision.digest, nonce, offset + n]));
      const next: Batch = { ...revision, ids, indexName, started: Date.now() };
      const pending = 'pending:' + indexName + ':' + nonce;
      return [{ at, revision, embeddings, offset, key, row, before, ids, next, pending }];
    });
    if (!reserved.length) return settled;
    const reservations = reserved.flatMap(({ pending, next, ids, revision }) => [
      add(pending, next),
      ...ids.map(id => add('hit:' + indexName + ':' + id, revision)),
    ]);
    if (!(await this.commitFor(indexName, reservations))) return settled;
    const tickets = async () => new Map((await this.read(reserved.map(e => e.pending))).map(row => [row.key, row]));
    const before = await tickets();
    const ids = reserved.flatMap(e => e.ids);
    const returned = await this.vector.upsert({
      indexName,
      ids,
      vectors: reserved.flatMap(e => e.embeddings),
      metadata: reserved.flatMap(e => e.ids.map((_, n) => ({ ...e.revision.source, chunk: e.offset + n }))),
    });
    const after = await tickets();
    const intact = returned.length === ids.length && ids.every((id, i) => returned[i] === id);
    const publishable = intact && reserved.every(e => before.has(e.pending) && after.has(e.pending));
    const current = async () => (await isLive(reserved.map(e => e.revision))).every(Boolean);
    const plans = reserved.map(e => this.publication(e, indexName));
    if (
      publishable &&
      (await this.commitFor(
        indexName,
        plans.flatMap((plan, i) => [drop(after.get(reserved[i]!.pending)!), ...plan.changes]),
        undefined,
        current,
      ))
    ) {
      await this.cleanupGroup(
        indexName,
        plans.flatMap(plan => (plan.debt ? [plan.debt] : [])),
      );
      for (const entry of reserved) settled.add(entry.at);
      return settled;
    }
    let start = 0;
    for (const entry of reserved) {
      const reservation = before.get(entry.pending);
      const own = returned.slice(start, (start += entry.ids.length));
      if (!reservation) continue;
      try {
        const live = async () => (await isLive([entry.revision]))[0]!;
        await this.finish({ ...entry, live, reservation, returned: own }, indexName, expectedGeneration);
        settled.add(entry.at);
      } catch {
        // The caller publishes this source again on its own, and reports what still fails.
      }
    }
    return settled;
  }

  /** The index changes that make stored vectors searchable and hand the ones they replace to cleanup. */
  private publication(
    { key, row, before, ids, next, pending }: Pick<Reserved, 'key' | 'row' | 'before' | 'ids' | 'next' | 'pending'>,
    indexName: string,
  ) {
    const batch: Batch | undefined = row && JSON.parse(row.value);
    const replaced = batch?.ids.slice(before.length) ?? [];
    const debt = replaced.length ? pending.replace(/^pending:/, 'debt:') : undefined;
    return {
      debt,
      changes: [
        { ...add(key, { ...next, ids: [...before, ...ids] }), expected: row?.version ?? null },
        ...(debt ? [add(debt, { ...batch, ids: replaced })] : []),
      ],
    };
  }

  /** Publishes one reserved and stored source, or releases its vectors when it changed meanwhile. */
  private async finish(entry: Reserved, indexName: string, expectedGeneration?: string) {
    const { revision, live, offset, ids, next, pending, reservation, returned } = entry;
    const verifyPublication = async () => {
      if (!(await live())) return;
      if ((await this.state())?.state.indexName !== indexName) {
        if (expectedGeneration) return;
        throw new Error(MIGRATE);
      }
      const winner = (await this.active(revision.source, indexName)).batch;
      if (
        winner?.digest !== revision.digest ||
        !compatiblePrefix(winner, revision) ||
        winner.ids.length < offset + ids.length
      )
        throw new Error('Failed to publish the live Knowledge revision. Retry indexing.');
    };
    // A sweeper may have replaced the pending row while the adapter was writing.
    // Only this terminal acknowledgement can turn that watch into ordinary debt.
    const release = async () => {
      const watch = pending.replace(/^pending:/, 'watch:');
      const debt = pending.replace(/^pending:/, 'debt:');
      for (const name of [pending, watch]) {
        const [ticket] = await this.read([name]);
        if (ticket && (await this.commit([drop(ticket), add(debt, next)]))) {
          await this.cleanup(debt);
          return;
        }
      }
      // Older cleanup workers can remove the reservation without leaving a watch.
      // Recreate debt only for unpublished IDs in the current generation.
      const winner = (await this.active(revision.source, indexName)).batch;
      if (winner?.ids.some(id => ids.includes(id))) return;
      if (await this.commitFor(indexName, [add(debt, next)])) await this.cleanup(debt);
    };
    if (!(await this.read([pending])).length) {
      await release();
      return verifyPublication();
    }
    if (returned.length !== ids.length || ids.some((id, i) => returned[i] !== id))
      throw new Error('Knowledge requires a vector adapter that preserves supplied IDs');
    const { debt, changes } = this.publication(entry, indexName);
    if (!(await this.commitFor(indexName, [drop(reservation), ...changes], undefined, live))) {
      await release();
      return verifyPublication();
    }
    if (debt) await this.cleanup(debt);
  }
  // Only publication debt: these immutable IDs were replaced atomically with the
  // source rows. Prefix IDs still in use never enter debt. Watches must stay separate.
  private async cleanupGroup(indexName: string, keys: string[]) {
    if (!keys.length) return;
    if (keys.length > 1 && this.vector.hasKnowledgeVectors) {
      try {
        const records = await this.read(keys);
        if (!records.length) return;
        const ids = records.flatMap(record => (JSON.parse(record.value) as Batch).ids);
        await this.vector.deleteVectors({ indexName, ids });
        if ((await this.vector.hasKnowledgeVectors({ indexName, ids })) === false) {
          const hits = await this.read(ids.map(id => 'hit:' + indexName + ':' + id));
          // A concurrent cleanup may have retired one record. Finish the others individually.
          if (await this.commit([...records, ...hits].map(drop))) return;
        }
      } catch {
        // A store may reject a large list or delete only some of it.
      }
    }
    for (const key of keys) await this.cleanup(key);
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
