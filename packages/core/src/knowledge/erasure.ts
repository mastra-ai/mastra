import { createHmac, randomUUID, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { KnowledgeStorage } from '../storage/domains/knowledge';
import { KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge/base';
import type { Inventory } from '../storage/domains/knowledge/erasure-rows';
import { requireLedger, tenantRows } from '../storage/domains/knowledge/withdrawal-ledger';
import type { MastraVector } from '../vector';
import { SemanticManifest } from './semantic-manifest';

type Ledger = ReturnType<typeof requireLedger>;
type Stamp = Awaited<ReturnType<Ledger['readStamp']>>;
type Entity = Parameters<Ledger['check']>[0][number];
type Group = {
  id: string;
  root: string;
  complete: boolean;
  revision: string;
  pages: { id: string; version: number }[];
  aliases: Entity[];
};
type Decision = {
  job: string;
  groupId: string;
  stamp: Stamp;
  plan: string;
  inventory: string;
  actorCommitment: string;
  identities: string[];
  pages: string[];
  notes: string[];
  parts: string[];
  counts: Record<string, number>;
  vectors: string[];
};
type Preview = { groupId: string; expires: number; nonce: string; approval: string };
export type PurgeEvent = Decision & {
  state: 'accepted' | 'acknowledged' | 'active_erased';
  sequence: number;
  previous: string;
  keyId: string;
  audience: string;
  time: number;
  signature: string;
};

/** Trusted host boundary, not a tool. Control storage is independent of tenant restores.
 * history must return the complete witnessed chain or throw; append is its atomic CAS/outbox.
 * capture supplies the protected deletion group and all source/projection aliases, never caller input.
 * Parts are immutable opaque handles. Inventory and writers remain fenced through the final append.
 */
export interface PurgeHost {
  store: KnowledgeStorage;
  namespaceId: string;
  org: string;
  instance: string;
  keyId: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  identityKey: Buffer;
  /** Required on recovery-enabled instances. Same independent lock for every host process, held through commit. */
  withRecoveryFence?<T>(run: () => Promise<T>): Promise<T>;
  history(): Promise<PurgeEvent[]>;
  append(previous: string, event: PurgeEvent): Promise<void>;
  authorize(actor: string): Promise<boolean>;
  held(): Promise<boolean>;
  capture(tx: KnowledgeStorage, id: string): Promise<Group>;
  invalidate(tx: KnowledgeStorage, id: string, decision: string): Promise<void>;
  parts(group: string): Promise<string[]>;
  erasePart(part: string, job: string): Promise<void>;
  manifests: PurgeManifest[];
  resolve?: Parameters<Ledger['inTransaction']>[1];
}

interface PurgeManifest {
  readonly store: KnowledgeStorage;
  readonly namespace: string;
  queueErasure(tx: KnowledgeStorage, inventory: Inventory): Promise<void>;
  verifyErasure(pages: string[], notes: string[]): Promise<void>;
}

/** Trusted hosted-erasure entry for one vector store. Erasure remains disabled by default. */
export function createPurgeManifest(store: KnowledgeStorage, vector: MastraVector): PurgeManifest {
  // Purge scans every model generation by vector ID. It never embeds or selects a model.
  const manifest = new SemanticManifest(store, vector, 'purge', () => false);
  return {
    store,
    namespace: manifest.namespace,
    queueErasure: (tx, inventory) => manifest.queueErasure(tx, inventory),
    verifyErasure: (pages, notes) => manifest.verifyErasure(pages, notes),
  };
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Erasure fence closed');
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value instanceof Date) return JSON.stringify(value);
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
const bytes = (value: unknown) => Buffer.from('knowledge/purge/v1\0' + canonical(value));
const next = (stamp: Stamp) => ({ ...stamp, generation: String(BigInt(stamp.generation) + 1n) });
function validate(group: Group, inventory: Inventory) {
  const { pages, items, notes, counts } = inventory;
  check(
    group.complete && group.revision && pages.length === group.pages.length && pages.length > 0 && pages.length <= 1000,
  );
  check(
    Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0) &&
      Object.values(counts).reduce((a, b) => a + b, 0) <= 10000,
  );
  const members = new Map(group.pages.map(p => [p.id, p.version]));
  check(members.size === pages.length && members.has(group.root));
  const parents = new Map(pages.map(p => [p.id, p.parentId]));
  for (const page of pages) {
    check(!page.isScope && !page.mergedInto && page.deletedAt && members.get(page.id) === page.version);
    let id: string | null | undefined = page.id;
    for (let i = 0; i < pages.length && id && id !== group.root; i++) id = parents.get(id);
    check(id === group.root && !members.has(parents.get(group.root) ?? ''));
  }
  check(items.every(i => members.has(i.sequenceId) && (!i.pageId || members.has(i.pageId))));
  const entities: Entity[] = [
    ...pages.map(p => ({ kind: 'page' as const, id: p.id })),
    ...notes.map(n => ({ kind: 'note' as const, id: n.id })),
    ...items.map(i => ({ kind: 'item' as const, id: i.sequenceId, externalId: i.externalId })),
    ...group.aliases,
  ];
  return entities;
}

/** Disabled unless a trusted host explicitly constructs the coordinator. No activation in Knowledge. */
/** Coordinates audited removal for a trusted host. Not an agent tool. */
export class Erasure {
  constructor(private readonly host: PurgeHost) {
    check(
      host.privateKey.asymmetricKeyType === 'ed25519' &&
        host.publicKey.asymmetricKeyType === 'ed25519' &&
        host.identityKey.length >= 32,
    );
  }
  private mac(domain: string, value: unknown) {
    const h = this.host;
    return createHmac('sha256', h.identityKey)
      .update(bytes([domain, h.org, h.instance, h.namespaceId, value]))
      .digest('hex');
  }
  private identity(e: Entity) {
    return this.mac('member', [e.kind, e.id, e.kind === 'item' ? e.externalId : null]);
  }
  private async history() {
    const events = await this.host.history();
    let previous = '';
    for (const [index, event] of events.entries()) {
      const { signature, ...body } = event;
      check(
        event.sequence === index + 1 &&
          event.previous === previous &&
          event.keyId === this.host.keyId &&
          event.audience === this.mac('authority', this.host.keyId) &&
          event.stamp.namespaceId === this.host.namespaceId,
      );
      check(verify(null, bytes(body), this.host.publicKey, Buffer.from(signature, 'base64url')));
      previous = signature;
    }
    return events;
  }
  private async append(last: PurgeEvent | undefined, decision: Decision, state: PurgeEvent['state']) {
    const { job, groupId, stamp, plan, inventory, actorCommitment, identities, pages, notes, parts, counts, vectors } =
      decision;
    const body = {
      job,
      groupId,
      stamp,
      plan,
      inventory,
      actorCommitment,
      identities,
      pages,
      notes,
      parts,
      counts,
      vectors,
      state,
      sequence: (last?.sequence ?? 0) + 1,
      previous: last?.signature ?? '',
      keyId: this.host.keyId,
      time: Date.now(),
      audience: this.mac('authority', this.host.keyId),
    };
    const event = { ...body, signature: sign(null, bytes(body), this.host.privateKey).toString('base64url') };
    check(verify(null, bytes(body), this.host.publicKey, Buffer.from(event.signature, 'base64url')));
    await this.host.append(body.previous, event);
    return event;
  }
  private async transaction<T>(fn: (tx: KnowledgeStorage, ledger: Ledger, stamp: Stamp) => Promise<T>) {
    return this.host.store.transaction(async tx => {
      await tx.lockStructure();
      const ledger = requireLedger(tx).inTransaction(tx, this.host.resolve);
      if (!tenantRows.get(ledger)?.erasure) throw new KnowledgeUnsupportedCapabilityError('erasure');
      const stamp = await ledger.readStamp();
      check(stamp.namespaceId === this.host.namespaceId);
      return fn(tx, ledger, stamp);
    });
  }
  private async checkpoint(ledger: Ledger, event: PurgeEvent, kind: 'purge-applied' | 'purge-removed') {
    const rows = tenantRows.get(ledger);
    check(rows);
    const values = await rows.values(kind, event.job);
    if (!values.length) return false;
    check(values.length === 1 && values[0] === event.plan);
    return true;
  }
  private async assertSettled(ledger: Ledger, stamp: Stamp, last?: PurgeEvent) {
    if (last) {
      check(last.state === 'active_erased' && (await this.checkpoint(ledger, last, 'purge-removed')));
    }
    const settled = last?.stamp.generation ?? '0';
    if (stamp.generation === settled) {
      check(stamp.withdrawalWatermark === (last?.stamp.withdrawalWatermark ?? '0'));
      return;
    }
    // Both withdrawals and pinned resolver rotations advance the shared generation.
    // Only withdrawals advance the watermark. Require exactly one cause for each step.
    const rows = tenantRows.get(ledger);
    check(rows);
    const withdrawals = new Set(await rows.values('withdrawal', 'log'));
    const rotations = new Set(await rows.values('resolver', 'log'));
    const start = BigInt(settled);
    const end = BigInt(stamp.generation);
    check(end > start && end - start <= BigInt(withdrawals.size + rotations.size));
    let watermark = last?.stamp.withdrawalWatermark ?? '0';
    for (let generation = start + 1n; generation <= end; generation++) {
      const step = String(generation);
      check(withdrawals.has(step) !== rotations.has(step));
      if (withdrawals.has(step)) watermark = step;
      else {
        const pins = await rows.values('resolver', step);
        check(pins.length === 1 && /^[a-f0-9]{64}$/.test(pins[0]!));
      }
    }
    check(stamp.withdrawalWatermark === watermark);
  }
  private async inspect(tx: KnowledgeStorage, ledger: Ledger, groupId: string) {
    const group = await this.host.capture(tx, groupId);
    check(group.id === groupId);
    const pages = group.pages.map(p => p.id).sort();
    check(pages.length > 0 && pages.length <= 1000);
    const rows = tenantRows.get(ledger);
    check(rows?.erasure);
    const data = await rows.erasure(pages, false);
    const entities = validate(group, data);
    const identities = entities.map(e => this.identity(e)).sort();
    check(this.host.manifests.every(manifest => manifest.store === this.host.store));
    const vectors = this.host.manifests.map(m => m.namespace).sort();
    const plan = this.mac('plan', [group, data, vectors]);
    return {
      entities,
      decision: {
        plan,
        inventory: this.mac('inventory', data),
        identities,
        pages,
        notes: data.notes.map(note => note.id),
        vectors,
        counts: data.counts,
        groupId,
      },
    };
  }
  private async prepare(actor: string, groupId: string) {
    check(actor && (await this.host.authorize(actor)) && !(await this.host.held()));
    const last = (await this.history()).at(-1);
    const parts = (await this.host.parts(groupId)).sort();
    const decision = await this.transaction(async (tx, ledger, stamp) => {
      if (!this.host.withRecoveryFence && (await tenantRows.get(ledger)?.recoveryEnabled?.()))
        throw new KnowledgeUnsupportedCapabilityError('recovery fence');
      await this.assertSettled(ledger, stamp, last);
      return {
        ...(await this.inspect(tx, ledger, groupId)).decision,
        actorCommitment: this.mac('actor', actor),
        parts,
        stamp: next(stamp),
      };
    });
    return { last, decision };
  }
  async preview(actor: string, groupId: string): Promise<Preview> {
    const { last, decision } = await this.prepare(actor, groupId);
    const expires = Date.now() + 300000,
      nonce = randomUUID();
    return {
      groupId,
      expires,
      nonce,
      approval: this.mac('preview', [actor, last?.signature ?? '', decision, expires, nonce]),
    };
  }
  async accept(actor: string, preview: Preview) {
    const accept = () => this.acceptFenced(actor, preview);
    return this.host.withRecoveryFence ? this.host.withRecoveryFence(accept) : accept();
  }
  private async acceptFenced(actor: string, { groupId, expires, nonce, approval }: Preview) {
    const { last, decision } = await this.prepare(actor, groupId);
    check(
      expires > Date.now() &&
        approval === this.mac('preview', [actor, last?.signature ?? '', decision, expires, nonce]),
    );
    return (await this.append(last, { ...decision, job: randomUUID() }, 'accepted')).job;
  }
  private async current(job: string) {
    const event = (await this.history()).at(-1);
    check(event && event.job === job && !(await this.host.held()));
    return event;
  }
  async apply(job: string) {
    const event = await this.current(job);
    await this.transaction(async (tx, ledger, stamp) => {
      if (await this.checkpoint(ledger, event, 'purge-applied')) {
        check(canonical(stamp) === canonical(event.stamp));
        return;
      }
      check(event.state === 'accepted' && canonical(next(stamp)) === canonical(event.stamp));
      const { decision, entities } = await this.inspect(tx, ledger, event.groupId);
      check(decision.plan === event.plan);
      await this.host.invalidate(tx, event.groupId, job);
      await ledger.suppressPurged(entities, job);
      const rows = tenantRows.get(ledger)!;
      await rows.append('generation', 'log', event.stamp.generation);
      await rows.append('purge-applied', job, event.plan);
    });
  }
  private async remove(event: PurgeEvent) {
    await this.transaction(async (tx, ledger, stamp) => {
      check(canonical(stamp) === canonical(event.stamp) && (await this.checkpoint(ledger, event, 'purge-applied')));
      const rows = tenantRows.get(ledger)!;
      check(rows.erasure);
      if (!(await this.checkpoint(ledger, event, 'purge-removed'))) {
        const data = await rows.erasure(event.pages, false);
        check(this.mac('inventory', data) === event.inventory);
        for (const manifest of this.host.manifests) await manifest.queueErasure(tx, data);
        await rows.erasure(event.pages, true);
        await rows.append('purge-removed', event.job, event.plan);
      }
      const after = await rows.erasure(event.pages, false);
      check(Object.values(after.counts).every(n => n === 0) && !after.pages.length);
    });
  }
  async resume(job: string) {
    let event = await this.current(job);
    if (event.state === 'active_erased') {
      await this.transaction((_, ledger, stamp) => this.assertSettled(ledger, stamp, event));
      return this.receipt(event);
    }
    await this.apply(job);
    if (event.state === 'accepted') event = await this.append(event, event, 'acknowledged');
    check(this.host.manifests.every(manifest => manifest.store === this.host.store));
    check(
      event.state === 'acknowledged' &&
        canonical(this.host.manifests.map(m => m.namespace).sort()) === canonical(event.vectors),
    );
    await this.remove(event);
    for (const manifest of this.host.manifests) await manifest.verifyErasure(event.pages, event.notes);
    for (const part of event.parts) await this.host.erasePart(part, job);
    check(!(await this.host.parts(event.groupId)).length && !(await this.host.held()));
    await this.remove(event);
    return this.receipt(await this.append(event, event, 'active_erased'));
  }
  // The control log is protected. Only the signed projection may leave it.
  private receipt(event: PurgeEvent) {
    const { job, state, stamp, sequence, time, counts, keyId, audience, plan } = event;
    const body = {
      job,
      state,
      stamp,
      sequence,
      time,
      counts,
      keyId,
      audience,
      plan,
      backup: 'unverified',
      historyHead: event.signature,
    };
    return { ...body, signature: sign(null, bytes(['receipt', body]), this.host.privateKey).toString('base64url') };
  }
  async verifyReceipt(receipt: ReturnType<Erasure['receipt']>) {
    const { signature, ...body } = receipt;
    check(verify(null, bytes(['receipt', body]), this.host.publicKey, Buffer.from(signature, 'base64url')));
    const events = await this.history();
    const event = events[body.sequence - 1];
    check(event?.state === 'active_erased' && canonical(receipt) === canonical(this.receipt(event)));
    await this.transaction((_, ledger, stamp) => this.assertSettled(ledger, stamp, events.at(-1)));
  }
  /** Evaluate the purge dimension only, inside the archive caller's existing fenced transaction. */
  async archiveGate(tx: KnowledgeStorage, stamp: Stamp, refs: readonly Entity[]) {
    check(tx.getStorageIsolationKey() === this.host.store.getStorageIsolationKey());
    const ledger = requireLedger(tx).inTransaction(tx, this.host.resolve);
    await ledger.assertCurrent(stamp);
    const events = await this.history();
    await this.assertSettled(ledger, stamp, events.at(-1));
    const denied = new Set(events.flatMap(e => e.identities));
    return refs.map(ref => (denied.has(this.identity(ref)) ? ('unknown' as const) : ('clear' as const)));
  }
  async checkIncoming(tx: KnowledgeStorage, stamp: Stamp, refs: readonly Entity[]) {
    check(refs.length && (await this.archiveGate(tx, stamp, refs)).every(status => status === 'clear'));
  }
  async readEvidence(refs: Entity[]) {
    const history = await this.history();
    const last = history.at(-1);
    await this.transaction((_, ledger, stamp) => this.assertSettled(ledger, stamp, last));
    const denied = new Set(history.flatMap(e => e.identities));
    return refs.map(ref => (denied.has(this.identity(ref)) ? ('purged' as const) : ('clear' as const)));
  }
  async archiveEvidence(refs: Entity[]) {
    try {
      return (await this.readEvidence(refs)).map(s => (s === 'clear' ? ('clear' as const) : ('unknown' as const)));
    } catch {
      return refs.map(() => 'unknown' as const);
    }
  }
  async assertRestorable(refs: Entity[]) {
    check(refs.length && (await this.readEvidence(refs)).every(s => s === 'clear'));
  }
}
