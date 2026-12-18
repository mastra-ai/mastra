import type { KeyObject } from 'node:crypto';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { collect } from './collect';
import { check, frame, sameIdentity, sha } from './v1';
import type { KnowledgeArchiveIdentity, KnowledgeArchiveReceipt, Row } from './v1';

export type Entity = ({ kind: 'page' | 'note'; id: string } | { kind: 'item'; id: string; externalId: string }) & {
  version: number;
};
type State = 'live' | 'withdrawn' | 'deleted';
export interface KnowledgeArchiveAuthority {
  /** Trusted host only. Authorize the entire store. Drain and fence ALL writers (including config and direct writes) until read resolves. Throw on lease loss. */
  withFence<T>(store: KnowledgeStorage, read: (identity: KnowledgeArchiveIdentity) => Promise<T>): Promise<T>;
  /** From the independent lifecycle authority. Reject pending intents and revoked access. */
  current(): Promise<KnowledgeArchiveIdentity>;
  /** Ordered transaction-local projection of direct markers AND all linked source markers. No ledger is not an empty ledger. */
  ledger?(tx: KnowledgeStorage, entities: readonly Entity[]): Promise<State[]>;
  /** Affirmative receipts at the requested version, including all material dependencies, key rotations and purge state. */
  lineage(
    tx: KnowledgeStorage,
    entities: readonly Entity[],
  ): Promise<Array<{ origin: 'local' | 'imported' | 'mixed'; complete: boolean; state: State }>>;
  /** Required content review, separate from lifecycle eligibility. Never replace suspect bytes. */
  inspect(record: Row): Promise<'clear' | 'suspect'>;
}
export interface KnowledgeArchiveOptions {
  keyId: string;
  privateKey: KeyObject;
  authority: KnowledgeArchiveAuthority;
  sink: {
    /** Private conditional create, acknowledging only durable identical bytes; reject conflicting replays. */
    put(archiveId: string, ordinal: number, bytes: Uint8Array): Promise<void>;
    checkpoint(checkpoint: {
      archiveId: string;
      manifestDigest: string;
      ordinal: number;
      sha256: string;
    }): Promise<void>;
    /** Atomically compare current authorization and identity with expected before making the signed manifest visible. */
    publish(expected: KnowledgeArchiveIdentity, receipt: KnowledgeArchiveReceipt): Promise<void>;
  };
}
export interface KnowledgeArchiveSnapshot {
  /** Retry from the last acknowledged complete record. Losing this handle requires a new capture and archive ID. */
  resume(): Promise<KnowledgeArchiveReceipt>;
}
export async function captureArchive(
  store: KnowledgeStorage,
  config: { scopes: Record<string, unknown>; schemas: Record<string, unknown> },
  options: KnowledgeArchiveOptions,
): Promise<KnowledgeArchiveSnapshot> {
  const { authority, sink, privateKey, keyId } = options;
  check(
    privateKey &&
      [
        authority?.ledger,
        authority?.lineage,
        authority?.inspect,
        authority?.current,
        authority?.withFence,
        sink?.publish,
        sink?.checkpoint,
        sink?.put,
      ].every(fn => typeof fn === 'function'),
  );
  const { parsed, payloads, receipt } = await authority.withFence(store, async binding => {
    const identity = structuredClone(binding);
    sameIdentity(identity, await authority.current());
    const capturedAt = new Date().toISOString();
    const deadlineAt = Date.now() + 60_000;
    const { rows, omissions } = await store.transaction(tx => collect(tx, authority, config, deadlineAt), {
      deadlineAt,
    });
    check(Date.now() < deadlineAt);
    sameIdentity(identity, await authority.current());
    return frame(rows, { capturedAt, identity, keyId, omissions }, privateKey);
  });
  const manifestDigest = sha(receipt.manifest);
  let next = 0,
    busy = false,
    done = false;
  return {
    async resume() {
      check(!busy && !done);
      busy = true;
      try {
        const current = async () => sameIdentity(parsed.identity, await authority.current());
        await current();
        for (let i = next; i < payloads.length; i++) {
          const part = parsed.parts[i]!;
          await current();
          await sink.put(parsed.archiveId, i, Buffer.from(payloads[i]!));
          if (part.encoding === 'ndjson' || part.last) {
            await sink.checkpoint({ archiveId: parsed.archiveId, manifestDigest, ordinal: i, sha256: part.sha256 });
            next = i + 1;
          }
        }
        await current();
        await sink.publish(structuredClone(parsed.identity), structuredClone(receipt));
        done = true;
        return receipt;
      } finally {
        busy = false;
      }
    },
  };
}
