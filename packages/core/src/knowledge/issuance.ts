import { createHash } from 'node:crypto';
import type { KnowledgeStorage } from '../storage/domains/knowledge';
import { CoordinationConflict, coordinatedWrite, encodeCoordination } from './coordination';
import type { KnowledgeCommand } from './coordination';

export interface KnowledgeIntent extends Omit<KnowledgeCommand, 'claim'> {
  approval: string;
  generation: number;
}
export type KnowledgeIssuance =
  | { phase: 'queue' | 'issue' | 'uncertain' }
  | { phase: 'reconcile'; providerReceipt: string };
export interface KnowledgeIssuancePolicy {
  policyRevision: string;
  /** Read the grant, cancellation, approval binding and current lease from the transaction. */
  current(
    tx: KnowledgeStorage,
    intent: KnowledgeIntent,
    phase: KnowledgeIssuance['phase'],
  ): Promise<{ allowed: boolean; generation: number; expiresAt: number }>;
  /** Trusted service time in milliseconds. */
  now?: () => number;
}

/** Only a newly committed issuance permits a send. Recovery never redispatches. */
export async function advanceKnowledgeIntent(
  store: KnowledgeStorage,
  command: KnowledgeIntent,
  transition: KnowledgeIssuance,
  policy: KnowledgeIssuancePolicy,
) {
  const encoded = encodeCoordination(command);
  const input: KnowledgeIntent = JSON.parse(encoded);
  const step = structuredClone(transition);
  const { phase } = step;
  if (
    !['queue', 'issue', 'uncertain', 'reconcile'].includes(phase) ||
    ![input.key, input.approval, input.operation, input.caller, input.target].every(
      v => typeof v === 'string' && v.trim(),
    ) ||
    ![input.version, input.generation].every(n => Number.isSafeInteger(n) && n > 0) ||
    (phase === 'reconcile' && (typeof step.providerReceipt !== 'string' || !step.providerReceipt.trim()))
  )
    throw new TypeError('Invalid issuance');
  // The lease fences the attempt, while approval follows the unchanged operation across takeovers.
  const digest = (value: unknown) => createHash('sha256').update(encodeCoordination(value)).digest('hex');
  const hash = digest({ ...input, generation: null });
  const recovery = phase === 'uncertain' || phase === 'reconcile';
  return coordinatedWrite(store, hash, input, policy.policyRevision, phase, async (tx, ledger, id) => {
    const check = async () => {
      const authority = await policy.current(tx, structuredClone(input), phase);
      const now = policy.now?.() ?? Date.now();
      if (
        !authority.allowed ||
        (!recovery &&
          (authority.generation !== input.generation ||
            !Number.isFinite(authority.expiresAt) ||
            !Number.isFinite(now) ||
            now >= authority.expiresAt))
      )
        throw new CoordinationConflict('authority');
    };
    await check();
    const key = `intent:${input.key}`;
    const raw = await ledger.read(key);
    const saved = raw ? JSON.parse(raw) : null;
    if (!saved && phase !== 'queue') throw new CoordinationConflict('intent');
    if (saved && saved.hash !== hash) {
      // Older rows included the original generation in their fingerprint.
      const original = saved.command?.generation;
      if (!Number.isSafeInteger(original) || saved.hash !== digest({ ...input, generation: original }))
        throw new CoordinationConflict('intent');
    }
    const receiptId: string = saved?.id ?? id;
    const issued = await ledger.read(`issued:${receiptId}`);
    const uncertain = await ledger.read(`uncertain:${receiptId}`);
    const settled = await ledger.read(`reconciled:${receiptId}`);
    const previous = settled ? 'reconciled' : uncertain ? 'uncertain' : issued ? 'issued' : saved ? 'queued' : null;
    if (recovery && !issued) throw new CoordinationConflict('not issued');
    if (phase === 'reconcile' && settled && settled !== step.providerReceipt)
      throw new CoordinationConflict('provider receipt');
    if (
      previous &&
      (phase === 'queue' || (phase === 'issue' && issued) || (phase === 'uncertain' && uncertain) || settled)
    )
      return { id: receiptId, status: previous, send: false };
    const put = async (k: string, v: string) => {
      if (!(await ledger.insert(k, v))) throw new CoordinationConflict('intent conflict');
    };
    if (!recovery) {
      const page = await tx.getPage({ id: input.target, read: 'all' });
      if (!page || page.deletedAt || page.version !== input.version) throw new CoordinationConflict('target');
    }
    const status =
      phase === 'queue' ? 'queued' : phase === 'issue' ? 'issued' : phase === 'uncertain' ? 'uncertain' : 'reconciled';
    if (phase === 'queue') {
      await put(`approval:${input.approval}`, receiptId);
      await put(key, encodeCoordination({ id: receiptId, hash, command: input }));
    } else await put(`${status}:${receiptId}`, step.phase === 'reconcile' ? step.providerReceipt : id);
    await put(
      `event:${id}`,
      encodeCoordination({ id, receiptId, status, target: input.target, generation: input.generation }),
    );
    await check();
    return { id: receiptId, status, send: phase === 'issue' };
  });
}
