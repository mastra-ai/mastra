import { KnowledgeConflictError } from './base';
import type { KnowledgeStorage } from './base';
import { KnowledgeWithdrawnError, requireLedger } from './withdrawal-ledger';
import type { KnowledgeWithdrawalLedger } from './withdrawal-ledger';

type Stamp = Awaited<ReturnType<KnowledgeWithdrawalLedger['readStamp']>>;
type Member = Omit<Parameters<KnowledgeWithdrawalLedger['readReceipts']>[0]['refs'][number], 'namespaceId'> & {
  deletedAt: number | null;
};
type Group = {
  id: string;
  category: 'trash' | 'evidence';
  eventAt: number | null;
  notBefore: number | null;
  held: boolean;
  pinned: boolean;
  handled: boolean;
  manifest: string;
  members: readonly Member[];
};

/** @internal A bounded inventory from the trusted host, never a request body. The host
 * must verify genesis, history continuity and witness freshness under its release fence.
 * Times are UTC milliseconds. Only deleted payloads can enter a purge preview. */
export type RetentionSnapshot = {
  stamp: Stamp;
  policyRevision: string;
  holdRevision: string;
  historyHead: string;
  witnessHead: string;
  incarnation: string;
  verified: boolean;
  now: number;
  effectiveAt: number;
  days: number | null;
  groups: readonly Group[];
};

function conflict(): never {
  throw new KnowledgeConflictError('retention preview');
}
function timestamp(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
}

async function reason(tx: KnowledgeStorage, policy: RetentionSnapshot, group: Group, cutoff: number) {
  if (group.category !== 'trash') return 'protected';
  if (group.handled) return 'handled';
  if (group.held) return 'held';
  if (group.pinned) return 'pinned';
  if (policy.days === null) return 'disabled';
  const { eventAt, notBefore } = group;
  if (
    group.handled !== false ||
    group.held !== false ||
    group.pinned !== false ||
    !group.manifest ||
    !timestamp(eventAt) ||
    !timestamp(notBefore) ||
    !group.members.length
  )
    return 'unknown';
  if (eventAt < policy.effectiveAt) return 'legacy';
  const deadline = Math.max(notBefore, eventAt + policy.days * 86400000);
  if (!timestamp(deadline)) return 'unknown';
  if (cutoff < deadline) return 'waiting';
  // A current stamp may already include withdrawals. Raw transactions do not filter those rows.
  try {
    await requireLedger(tx).check(group.members.map(member => member.entity));
  } catch (error) {
    if (error instanceof KnowledgeWithdrawnError) return 'protected';
    throw error;
  }
  // A ledger 'deleted' result also covers absent rows. Require a positive match on
  // every stored tombstone, never infer eligibility from absence or a group timestamp alone.
  const seen = new Set<string>();
  for (const { entity, version, deletedAt } of group.members) {
    if (!timestamp(deletedAt)) return 'unknown';
    if (deletedAt > eventAt) return 'stale';
    const { id } = entity;
    const identity = JSON.stringify([entity.kind, id, entity.kind === 'item' ? entity.externalId : null]);
    if (!id || seen.has(identity)) return 'unknown';
    seen.add(identity);
    const row =
      entity.kind === 'page'
        ? await tx.getPage({ id, read: 'all' })
        : entity.kind === 'note'
          ? await tx.getNote({ id, read: 'all', includeDeleted: true })
          : entity.kind === 'item'
            ? (await tx.sequences?.getItemsByExternalId({ sequenceId: id, externalIds: [entity.externalId] }))?.get(
                entity.externalId,
              )
            : undefined;
    if (!row) return 'unknown';
    if (!row.deletedAt || row.version !== version || row.deletedAt.getTime() !== deletedAt) return 'stale';
  }
  return 'candidate';
}

/** @internal Read-only. The binding prevents accidental reuse across snapshots; it is not an authorization token. */
export async function previewRetention(
  tx: KnowledgeStorage,
  input: RetentionSnapshot,
  cutoff: number,
  options: { limit?: number; cursor?: string } = {},
) {
  const snapshot = structuredClone(input);
  const { now, groups, ...policy } = snapshot;
  const { cursor, limit = 100 } = options;
  if (
    !timestamp(now) ||
    !timestamp(cutoff) ||
    cutoff > now ||
    !timestamp(policy.effectiveAt) ||
    policy.verified !== true ||
    !policy.historyHead ||
    policy.historyHead !== policy.witnessHead ||
    !policy.incarnation ||
    !policy.policyRevision ||
    !policy.holdRevision ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    (policy.days !== null && (!Number.isSafeInteger(policy.days) || policy.days <= 0))
  )
    conflict();
  const ledger = requireLedger(tx);
  await ledger.assertCurrent(policy.stamp);
  const ids = new Set<string>();
  const ordered = [...groups].sort(
    (a, b) => (a.eventAt ?? -1) - (b.eventAt ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const group of ordered) {
    if (!group.id || ids.has(group.id)) conflict();
    ids.add(group.id);
  }
  const encoded = new TextEncoder().encode(JSON.stringify([policy, cutoff, limit, ordered]));
  const hash = await crypto.subtle.digest('SHA-256', encoded);
  const binding = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  const offset = cursor === undefined ? 0 : Number(cursor.split(':')[1]);
  if (
    cursor !== undefined &&
    (!Number.isSafeInteger(offset) ||
      offset <= 0 ||
      offset >= ordered.length ||
      offset % limit !== 0 ||
      cursor !== `${binding}:${offset}`)
  )
    conflict();
  const results = [];
  for (const group of ordered.slice(offset, offset + limit))
    results.push({ id: group.id, reason: await reason(tx, snapshot, group, cutoff) });
  const end = offset + results.length;
  return {
    binding,
    cutoff,
    limit,
    cursor,
    groups: results,
    nextCursor: end < ordered.length ? `${binding}:${end}` : undefined,
  };
}

/** @internal Compare a fresh fenced inventory with a prior preview. This never authorizes deletion. */
export async function recheckRetention(
  tx: KnowledgeStorage,
  current: RetentionSnapshot,
  prior: Awaited<ReturnType<typeof previewRetention>>,
) {
  const next = await previewRetention(tx, current, prior.cutoff, { limit: prior.limit, cursor: prior.cursor });
  if (JSON.stringify(next) !== JSON.stringify(prior)) conflict();
}
