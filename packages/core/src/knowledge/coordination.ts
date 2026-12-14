import { createHash, randomUUID } from 'node:crypto';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge';
import type { KnowledgeStorage } from '../storage/domains/knowledge';
import { isJsonValue } from '../storage/domains/knowledge/json';

export interface KnowledgeCommand {
  key: string;
  caller: string;
  operation: string;
  target: string;
  version: number;
  args: Record<string, unknown>;
  claim?: string;
}
export interface KnowledgeReceipt {
  id: string;
  result: unknown;
}

function encode(value: unknown) {
  if (isJsonValue(value, 64) !== true) throw new TypeError('Expected JSON data');
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map(k => [k, item[k]]),
        )
      : item,
  );
}

/** Trusted host only. Callbacks must use the supplied transaction and perform no external effects. */
export async function coordinateKnowledge(
  store: KnowledgeStorage,
  command: KnowledgeCommand,
  handlers: {
    authorize: (tx: KnowledgeStorage, command: KnowledgeCommand) => Promise<boolean>;
    apply: (tx: KnowledgeStorage, command: KnowledgeCommand) => Promise<unknown>;
  },
): Promise<KnowledgeReceipt> {
  const capabilities = store.getCapabilities();
  if (!capabilities.supportsTransactions || !capabilities.coordinationV1 || store.coordination)
    throw new KnowledgeUnsupportedCapabilityError('top-level coordination');
  const encoded = encode(command);
  const input: KnowledgeCommand = JSON.parse(encoded);
  if (
    ![input.key, input.caller, input.operation, input.target, input.claim ?? 'unused'].every(
      s => typeof s === 'string' && s.trim(),
    ) ||
    !Number.isSafeInteger(input.version) ||
    input.version < 1
  )
    throw new TypeError('Invalid command');
  const hash = createHash('sha256').update(encoded).digest('hex');
  const id = randomUUID();
  const key = `receipt:${input.key}`;
  try {
    return await store.transaction(async tx => {
      const ledger = tx.coordination;
      if (!ledger) throw new KnowledgeUnsupportedCapabilityError('coordination ledger');
      if (!(await handlers.authorize(tx, structuredClone(input)))) throw new KnowledgeConflictError('authority');
      const previous = await ledger.read(key);
      if (previous) {
        const saved = JSON.parse(previous);
        if (saved.hash !== hash) throw new KnowledgeConflictError('operation key');
        return saved.receipt;
      }
      const page = await tx.getPage({ id: input.target, read: 'all' });
      if (!page || page.deletedAt || page.version !== input.version) throw new KnowledgeConflictError('target');
      if (input.claim && !(await ledger.insert(`claim:${input.claim}`, id))) throw new KnowledgeConflictError('claim');
      const result = await handlers.apply(tx, structuredClone(input));
      const receipt = { id, result };
      if (
        !(await ledger.insert(key, encode({ hash, receipt }))) ||
        !(await ledger.insert(`event:${id}`, encode({ id, target: input.target, operation: input.operation })))
      )
        throw new KnowledgeConflictError('receipt');
      return receipt;
    });
  } catch (error) {
    // Only known refusals are safe to classify. An ambiguous commit must be retried by key.
    if (error instanceof KnowledgeConflictError)
      await store.transaction(async tx => {
        if (!tx.coordination) throw new KnowledgeUnsupportedCapabilityError('coordination ledger');
        await tx.coordination.insert(`refusal:${id}`, encode({ id, hash, status: 'refused' }));
      });
    throw error;
  }
}
