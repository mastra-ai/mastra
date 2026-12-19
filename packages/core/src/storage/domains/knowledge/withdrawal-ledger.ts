import type { KnowledgeStorage } from './base';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from './base';

export type Resolver = (sourceId: string, externalId?: string) => string | Promise<string>;
/** Resolve stable source identities with a non-extractable HMAC-SHA-256 key scoped to one provider and namespace. */
export function withdrawalResolver(
  key: CryptoKey,
  config: {
    tenant: string;
    provider: string;
    namespace: string;
    keyVersion: string;
    /** Trusted importer name and stable provider account, never the connection or destination. */
    binding?: { importer: string; account: string };
  },
): Resolver {
  const { tenant, provider, namespace, keyVersion } = config;
  if (
    key.extractable ||
    key.algorithm.name !== 'HMAC' ||
    !('hash' in key.algorithm) ||
    (key.algorithm.hash as Algorithm).name !== 'SHA-256'
  )
    throw new KnowledgeUnsupportedCapabilityError('withdrawal key');
  const binding = config.binding && { ...config.binding };
  if (binding && [provider, binding.importer, binding.account].some(field => !field || /[\uD800-\uDFFF]/u.test(field)))
    throw new KnowledgeUnsupportedCapabilityError('withdrawal binding');
  const sign = async (kind: string, id: string, externalId?: string) => {
    const fields = [
      binding ? 'withdrawal-bound-v1' : 'withdrawal-v1',
      keyVersion,
      tenant,
      ...(binding ? (kind === 'pin' ? [] : [binding.importer, provider, binding.account]) : [provider]),
      namespace,
      kind,
      id,
      ...(externalId === undefined ? [] : [externalId]),
    ];
    if (fields.some(value => !value || /[\uD800-\uDFFF]/u.test(value)))
      throw new KnowledgeUnsupportedCapabilityError('withdrawal source identity');
    const data = fields.map(value => new TextEncoder().encode(value));
    const bytes = new Uint8Array(data.reduce((n, b) => n + 4 + b.length, 0));
    let offset = 0;
    for (const value of data) {
      new DataView(bytes.buffer).setUint32(offset, value.length);
      bytes.set(value, offset + 4);
      offset += 4 + value.length;
    }
    const signature = await crypto.subtle.sign('HMAC', key, bytes);
    return Array.from(new Uint8Array(signature), b => b.toString(16).padStart(2, '0')).join('');
  };
  const pin = sign('pin', 'identity');
  const identity = binding ? sign('binding', 'identity') : undefined;
  const prefix = identity ? Promise.all([pin, identity]).then(parts => parts.join(':')) : pin;
  const resolve: Resolver = async (id, externalId) =>
    `${await prefix}:${await sign(externalId === undefined ? 'page' : 'item', id, externalId)}`;
  profiles.set(resolve, {
    tenant,
    provider,
    namespace,
    keyVersion,
    pin,
    prefix,
    identity,
    importer: binding?.importer,
    account: binding?.account,
  });
  return resolve;
}
const profiles = new WeakMap<
  Resolver,
  {
    tenant: string;
    provider: string;
    namespace: string;
    keyVersion: string;
    pin: Promise<string>;
    prefix: Promise<string>;
    identity?: Promise<string>;
    importer?: string;
    account?: string;
  }
>();

export function boundImporter(resolve: Resolver) {
  return profiles.get(resolve)?.importer;
}

type RotationSource = { sourceId: string; externalId?: string };
type Entity = { kind: 'page' | 'note'; id: string } | { kind: 'item'; id: string; externalId: string };
type Ref = { namespaceId: string; entity: Entity; version: number };
type Stamp = { namespaceId: string; generation: string; withdrawalWatermark: string };
type Receipt = Ref & {
  origin: 'native' | 'imported' | 'derived';
  sources: { sourceRef: string; sourceVersion: string | null }[];
  derivedFrom: Ref[];
};
// Hosts and adapters may load different builds of the storage entry point.
export const compareTombstone = Symbol.for('mastra.knowledge.compareTombstone');
const withdrawn = Symbol.for('mastra.knowledge.withdrawn');
type Eligibility = { state: 'live'; receipt: Receipt } | { state: 'withdrawn' | 'deleted' | 'stale' | 'unknown' };
type Row =
  | 'link'
  | 'marker'
  | 'group'
  | 'namespace'
  | 'generation'
  | 'withdrawal'
  | 'source'
  | 'alias'
  | 'sources'
  | 'version'
  | 'parent'
  | 'dependency'
  | 'resolver'
  | 'bindings'
  | 'binding';
const entityKey = (entity: Entity) =>
  JSON.stringify([entity.kind, entity.id, entity.kind === 'item' ? entity.externalId : null]);
const sourceKey = (digest: string) => JSON.stringify(['source', digest]);
const versionKey = (ref: Ref) => JSON.stringify([ref.namespaceId, entityKey(ref.entity), ref.version]);
const unknown = (): never => {
  throw new KnowledgeUnsupportedCapabilityError('verified withdrawal lineage');
};
export function isWithdrawn(error: unknown): boolean {
  return error instanceof Error && withdrawn in error && error[withdrawn] === true;
}
export class KnowledgeWithdrawalReadError extends Error {
  readonly code = 'KNOWLEDGE_WITHDRAWAL_UNVERIFIED';
  constructor() {
    super('Knowledge read evidence could not be verified.');
    this.name = 'KnowledgeWithdrawalReadError';
  }
}
export class KnowledgeWithdrawnError extends Error {
  readonly code = 'KNOWLEDGE_WITHDRAWN';
  readonly [withdrawn] = true;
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
  values(kind: Row, key: string): Promise<string[]>;
  append(kind: Row, key: string, value: string): Promise<void>;
}

/** @internal Only use under the transaction's structure and writer fences. */
export class KnowledgeWithdrawalLedger {
  constructor(
    private readonly rows: KnowledgeWithdrawalRows,
    private readonly store?: KnowledgeStorage,
    private readonly resolve?: Resolver,
  ) {}
  inTransaction(store: KnowledgeStorage, resolve?: Resolver) {
    return new KnowledgeWithdrawalLedger(this.rows, store, resolve);
  }
  init() {
    return this.rows.init();
  }
  async requireReady() {
    if (!(await this.rows.ready())) throw new KnowledgeUnsupportedCapabilityError('initialized withdrawals');
  }
  async lock() {
    await this.requireReady();
    await this.rows.lock();
    const pinned = await this.#single('resolver', await this.#latest('resolver'));
    const profile = this.resolve && profiles.get(this.resolve);
    if (pinned && (!profile || pinned !== (await profile.pin))) return unknown();
    if (!pinned && profile && (await this.#single('namespace', 'id'))) return unknown();
  }
  async #single(kind: Row, key: string) {
    const values = await this.rows.values(kind, key);
    if (values.length > 1) return unknown();
    return values[0];
  }
  async provision(namespaceId: string) {
    await this.lock();
    const current = await this.#single('namespace', 'id');
    if (!namespaceId || (current && current !== namespaceId)) return unknown();
    const profile = this.resolve && profiles.get(this.resolve);
    if (profile && profile.tenant !== namespaceId) return unknown();
    if (!current && profile) await this.rows.append('resolver', '0', await profile.pin);
    await this.rows.append('namespace', 'id', namespaceId);
  }
  async #latest(kind: 'generation' | 'withdrawal' | 'resolver') {
    const events = await this.rows.values(kind, 'log');
    return events.reduce((n, v) => (BigInt(v) > n ? BigInt(v) : n), 0n).toString();
  }
  async readStamp(): Promise<Stamp> {
    await this.lock();
    const namespaceId = await this.#single('namespace', 'id');
    if (!namespaceId) return unknown();
    return {
      namespaceId,
      generation: await this.#latest('generation'),
      withdrawalWatermark: await this.#latest('withdrawal'),
    };
  }
  async assertCurrent(stamp: Stamp) {
    const current = await this.readStamp();
    if (
      current.namespaceId !== stamp.namespaceId ||
      current.generation !== stamp.generation ||
      current.withdrawalWatermark !== stamp.withdrawalWatermark
    )
      throw new KnowledgeConflictError('withdrawal stamp');
  }
  async revision() {
    await this.lock();
    return this.#latest('generation');
  }
  async hasWithdrawals() {
    await this.lock();
    return (await this.#latest('withdrawal')) !== '0';
  }
  async #verifySources(sources: string[]) {
    const profile = this.resolve && profiles.get(this.resolve);
    if (!profile) return;
    const pin = await profile.pin;
    const prefix = await profile.prefix;
    if (
      (await this.#single('resolver', await this.#latest('resolver'))) !== pin ||
      sources.some(key => !key.startsWith(prefix + ':'))
    )
      return unknown();
  }
  async #bindingIdentity(importer: string) {
    const profile = this.resolve && profiles.get(this.resolve);
    if (profile && (profile.importer ?? profile.provider) !== importer) return unknown();
    return profile?.identity ? this.#canonical(await profile.identity) : importer;
  }
  async requireBinding(id: string, importer: string) {
    await this.lock();
    const identity = await this.#bindingIdentity(importer);
    if (!identity || (await this.#single('binding', id)) !== identity) return unknown();
  }
  async bind(id: string, importer: string) {
    await this.lock();
    const identity = await this.#bindingIdentity(importer);
    await this.#verifySources([]);
    const previous = await this.#single('binding', id);
    if (!identity || (previous && identity !== previous)) return unknown();
    await this.rows.append('binding', id, identity);
    if (this.resolve && profiles.get(this.resolve)?.identity) await this.rows.append('bindings', 'all', identity);
  }
  async #canonical(key: string) {
    return (await this.#single('alias', key)) ?? key;
  }
  async check(entities: Entity[], sources: string[] = []) {
    await this.lock();
    await this.#verifySources(sources);
    const pending = [...entities.map(entityKey), ...sources.map(sourceKey)];
    const seen = new Set<string>();
    while (pending.length) {
      const key = await this.#canonical(pending.pop()!);
      if (seen.has(key)) continue;
      if (seen.size >= 4096) return unknown();
      seen.add(key);
      if ((await this.rows.values('marker', key)).length) throw new KnowledgeWithdrawnError();
      pending.push(...(await this.rows.values('link', key)), ...(await this.rows.values('dependency', key)));
    }
  }
  async verifyNode(bindingId: string, pageId: string, sourceId: string) {
    const binding = await this.store?.importers?.getBinding(bindingId);
    if (!binding || !this.resolve) return unknown();
    await this.requireBinding(bindingId, binding.importer);
    await this.assertOwner({ kind: 'page', id: pageId }, await this.resolve(sourceId), true);
  }
  async assertOwner(entity: Entity, source: string, existing = false) {
    await this.check([entity], [source]);
    const key = await this.#canonical(sourceKey(source));
    const links = await this.rows.values('link', entityKey(entity));
    if ((existing && !links.length) || links.some(link => link !== key)) throw new KnowledgeConflictError(entity.id);
  }
  async link(entity: Entity, source: string) {
    if (!source) return unknown();
    await this.assertOwner(entity, source);
    const key = await this.#canonical(sourceKey(source));
    if (!(await this.#single('source', key))) await this.rows.append('source', key, globalThis.crypto.randomUUID());
    await this.rows.append('sources', 'all', key);
    await this.rows.append('link', entityKey(entity), key);
  }
  /** Include every other bound profile, even bindings with no sources. Validate the entire set before writing aliases. */
  async rotateResolver(
    stamp: Stamp,
    next: Resolver,
    sources: RotationSource[],
    additionalBindings: { current: Resolver; next: Resolver; sources: RotationSource[] }[] = [],
  ) {
    await this.assertCurrent(stamp);
    const current = this.resolve && profiles.get(this.resolve);
    const replacement = profiles.get(next);
    if (
      !this.resolve ||
      !current ||
      !replacement ||
      (!current.identity && additionalBindings.length) ||
      replacement.keyVersion === current.keyVersion
    )
      return unknown();
    const pin = await replacement.pin;
    const uncovered = new Set(await this.rows.values('bindings', 'all'));
    const aliases = new Map<string, string>();
    const pairs = [];
    for (const rotation of [{ current: this.resolve, next, sources }, ...additionalBindings]) {
      const from = profiles.get(rotation.current);
      const to = profiles.get(rotation.next);
      if (
        !from ||
        !to ||
        (await from.pin) !== (await current.pin) ||
        (await to.pin) !== pin ||
        from.tenant !== to.tenant ||
        from.namespace !== to.namespace ||
        from.provider !== to.provider ||
        from.importer !== to.importer ||
        from.account !== to.account
      )
        return unknown();
      if (from.identity && to.identity) {
        const original = await this.#canonical(await from.identity);
        const target = await to.identity;
        if (aliases.has(target) || (await this.#canonical(target)) !== target) return unknown();
        uncovered.delete(original);
        aliases.set(target, original);
      }
      for (const { sourceId, externalId } of rotation.sources)
        pairs.push({
          from: await rotation.current(sourceId, externalId),
          to: await rotation.next(sourceId, externalId),
        });
    }
    if (uncovered.size) return unknown();
    await this.#rotate(stamp, pairs);
    for (const [key, value] of aliases) await this.rows.append('alias', key, value);
    const generation = await this.#latest('generation');
    await this.rows.append('resolver', generation, pin);
    await this.rows.append('resolver', 'log', generation);
  }
  /** Synthetic resolver fixtures have no host key. */
  async rotate(stamp: Stamp, pairs: { from: string; to: string }[]) {
    if (!this.resolve || profiles.has(this.resolve)) return unknown();
    await this.#rotate(stamp, pairs);
  }
  async #rotate(stamp: Stamp, pairs: { from: string; to: string }[]) {
    await this.assertCurrent(stamp);
    const uncovered = new Set(await this.rows.values('sources', 'all'));
    const aliases = new Map<string, string>();
    for (const { from, to } of pairs) {
      const old = await this.#canonical(sourceKey(from));
      const next = sourceKey(to);
      if (
        !from ||
        !to ||
        !uncovered.delete(old) ||
        aliases.has(next) ||
        (await this.#canonical(next)) !== next ||
        (await this.rows.values('sources', 'all')).includes(next)
      )
        return unknown();
      aliases.set(next, old);
    }
    if (uncovered.size) return unknown();
    for (const [key, value] of aliases) await this.rows.append('alias', key, value);
    await this.rows.append('generation', 'log', String(BigInt(stamp.generation) + 1n));
  }
  async #current(entity: Entity) {
    if (!this.store) return unknown();
    if (entity.kind === 'item')
      return (
        await this.store.sequences?.getItemsByExternalId({ sequenceId: entity.id, externalIds: [entity.externalId] })
      )?.get(entity.externalId);
    if (entity.kind === 'note') return this.store.getNote({ id: entity.id, read: 'all', includeDeleted: true });
    return this.store.getPage({ id: entity.id, read: 'all' });
  }
  // Checked content reads require a live receipt. Retention needs only a comparison
  // against the tombstone in the same transaction, never a row or a live receipt.
  async [compareTombstone](
    tx: KnowledgeStorage,
    member: { entity: Entity; version: number; deletedAt: number },
  ): Promise<'match' | 'stale' | 'unknown'> {
    const ledger = this.store ? this : this.inTransaction(tx);
    const row = await ledger.#current(member.entity);
    if (!row) return 'unknown';
    return row.deletedAt?.getTime() === member.deletedAt && row.version === member.version ? 'match' : 'stale';
  }
  async capture(entity: Entity) {
    await this.lock();
    const namespaceId = await this.#single('namespace', 'id');
    if (!namespaceId) return;
    const current = await this.#current(entity);
    if (!current || current.deletedAt) return;
    await this.rows.append('version', entityKey(entity), String(current.version));
  }
  async record(ref: Ref, parents: Ref[]) {
    const stamp = await this.readStamp();
    const current = await this.#current(ref.entity);
    if (ref.namespaceId !== stamp.namespaceId || !current || current.deletedAt || current.version !== ref.version)
      return unknown();
    await this.check([ref.entity]);
    for (const parent of parents) {
      if ((await this.#eligible(parent, stamp, new Set([entityKey(ref.entity)]))).state !== 'live') return unknown();
    }
    for (const parent of parents) {
      await this.rows.append('dependency', entityKey(ref.entity), entityKey(parent.entity));
      await this.rows.append('parent', entityKey(ref.entity), JSON.stringify(parent));
    }
    await this.capture(ref.entity);
  }
  async #eligible(ref: Ref, stamp: Stamp, path: Set<string>): Promise<Eligibility> {
    const key = entityKey(ref.entity);
    if (ref.namespaceId !== stamp.namespaceId || path.has(key) || path.size >= 64) return { state: 'unknown' };
    try {
      await this.check([ref.entity]);
    } catch (error) {
      if (error instanceof KnowledgeWithdrawnError) return { state: 'withdrawn' };
      throw error;
    }
    const current = await this.#current(ref.entity);
    if (!current || current.deletedAt) return { state: 'deleted' };
    if (current.version !== ref.version) return { state: 'stale' };
    if (!(await this.rows.values('version', key)).includes(String(ref.version))) return { state: 'unknown' };
    if ((await this.rows.values('link', key)).length > 1) return { state: 'unknown' };
    const derivedFrom: Ref[] = [];
    const sources: Receipt['sources'] = [];
    for (const value of await this.rows.values('parent', key)) {
      const parent: Ref = JSON.parse(value);
      const result = await this.#eligible(parent, stamp, new Set([...path, key]));
      if (result.state !== 'live') return { state: 'unknown' };
      derivedFrom.push(parent);
    }
    for (const linked of await this.rows.values('link', key)) {
      const sourceRef = await this.#single('source', linked);
      if (!sourceRef) return { state: 'unknown' };
      sources.push({ sourceRef, sourceVersion: null });
    }
    return {
      state: 'live',
      receipt: {
        ...ref,
        derivedFrom,
        sources,
        origin: derivedFrom.length ? 'derived' : sources.length ? 'imported' : 'native',
      },
    };
  }
  async readReceipts(input: { stamp: Stamp; refs: readonly Ref[] }) {
    await this.assertCurrent(input.stamp);
    if (input.refs.length > 1000) return unknown();
    const result: Eligibility[] = [];
    for (const ref of input.refs) result.push(await this.#eligible(ref, input.stamp, new Set()));
    return result;
  }
  async withdrawTree(input: { groupId: string; rootId: string; expected: Ref[] }) {
    await this.mark({ ...input, entities: input.expected.map(ref => ref.entity), sources: [] });
  }
  async mark(input: { groupId: string; entities: Entity[]; sources: string[]; expected?: Ref[]; rootId?: string }) {
    await this.lock();
    await this.#verifySources(input.sources);
    if (!input.groupId || !(input.entities.length + input.sources.length) || input.sources.some(s => !s))
      return unknown();
    const keys = new Set([...input.entities.map(entityKey), ...input.sources.map(sourceKey)]);
    const bytes = new TextEncoder().encode(
      JSON.stringify([input.rootId, [...keys].sort(), input.expected?.map(versionKey).sort()]),
    );
    const digest = Array.from(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)), byte =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    const existing = await this.#single('group', input.groupId);
    if (existing) {
      if (existing !== digest) throw new KnowledgeConflictError(input.groupId);
      return;
    }
    const conflict = (): never => {
      throw new KnowledgeConflictError(input.groupId);
    };
    if (input.expected) {
      const { namespaceId } = await this.readStamp();
      const members = new Set(input.entities.map(entityKey));
      for (const ref of input.expected) {
        if (namespaceId !== ref.namespaceId || !members.delete(entityKey(ref.entity))) return conflict();
        const row = await this.#current(ref.entity);
        if (!row || row.deletedAt || row.version !== ref.version) return conflict();
      }
      if (members.size) return conflict();
    }
    if (input.rootId) {
      if (!this.store || !input.expected) return unknown();
      const ids = new Set(input.expected.map(ref => ref.entity.id));
      const pending = [input.rootId];
      while (pending.length) {
        const parentId = pending.pop()!;
        if (!ids.delete(parentId)) return conflict();
        let cursor: string | undefined;
        do {
          const children = await this.store.listChildPages({ parentId, read: 'all', cursor });
          for (const child of children.pages) pending.push(child.id);
          cursor = children.nextCursor ?? undefined;
        } while (cursor);
      }
      if (ids.size) return conflict();
    }
    const bindings = this.store?.importers ? await this.store.importers.listBindings() : [];
    for (const entity of input.entities) {
      const linked = await this.rows.values('link', entityKey(entity));
      if (linked.length > 1) return conflict();
      if (entity.kind === 'page') {
        const node = await this.store?.importers?.getNodeByPage(entity.id);
        const anchors = bindings.filter(binding => binding.anchorPageId === entity.id);
        if (node?.adopted || anchors.length > 1 || anchors.some(b => node && b.id !== node.bindingId))
          return conflict();
      }
      for (const source of linked) keys.add(source);
    }
    for (const source of input.sources)
      await this.rows.append('sources', 'all', await this.#canonical(sourceKey(source)));
    for (const key of keys) await this.rows.append('marker', await this.#canonical(key), input.groupId);
    const generation = String(BigInt(await this.#latest('generation')) + 1n);
    await this.rows.append('generation', 'log', generation);
    await this.rows.append('withdrawal', 'log', generation);
    await this.rows.append('group', input.groupId, digest);
  }
}
export function requireLedger(store: KnowledgeStorage) {
  if (!store.withdrawals) throw new KnowledgeUnsupportedCapabilityError('withdrawals');
  return store.withdrawals;
}
