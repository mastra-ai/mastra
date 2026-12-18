import type { KeyObject } from 'node:crypto';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { collect } from './collect';
import type { Ref, Stamp, Entity, Config } from './evidence';
import { receiptReader } from './evidence';

import { check, frame, sameIdentity, sha } from './v1';
import type { KnowledgeArchiveIdentity, KnowledgeArchiveReceipt, Row } from './v1';
export interface KnowledgeArchiveAuthority {
  /** Trusted host. Drain all writers and bind config, policy and tenant/store registration until release or automatic expiry. */
  acquire(
    store: KnowledgeStorage,
    expiresAt: number,
  ): Promise<{ identity: KnowledgeArchiveIdentity; assertHeld(): Promise<void>; release(): Promise<void> }>;
  authorize(store: KnowledgeStorage, identity: KnowledgeArchiveIdentity, config: Config): Promise<boolean>;
  current(): Promise<KnowledgeArchiveIdentity>;
  /** Additional purge and lineage coverage, never a substitute for store receipts. */
  lineage(
    tx: KnowledgeStorage,
    entities: readonly Entity[],
    stamp: Stamp,
  ): Promise<
    Array<Ref & { complete: boolean; keyCoverage: boolean; dependenciesComplete: boolean; purge: 'clear' | 'unknown' }>
  >;
  inspect(record: Row): Promise<'clear' | 'suspect'>;
}
/** Private catalog material, not part of the portable v1 envelope. */
export type KnowledgeArchiveSidecar = {
  manifestDigest: string;
  projections: Awaited<ReturnType<typeof collect>>['projections'];
  proofs: Awaited<ReturnType<typeof collect>>['proofs'];
  receiptDigest: string;
};
export interface KnowledgeArchiveOptions {
  keyId: string;
  privateKey: KeyObject;
  authority: KnowledgeArchiveAuthority;
  sink: {
    /** Conditional private write. Enforce the stamp and schedule orphan sweeping at expiry even if the host crashes. */
    put(archiveId: string, ordinal: number, bytes: Uint8Array, stamp: Stamp, expiresAt: number): Promise<void>;
    checkpoint(checkpoint: {
      identity: KnowledgeArchiveIdentity;
      archiveId: string;
      snapshotId: string;
      format: string;
      major: number;
      minor: number;
      last: Pick<Row, 'kind' | 'key'>;
      manifestDigest: string;
      ordinal: number;
      sha256: string;
    }): Promise<void>;
    /** Revoke visibility immediately and enqueue deletion of the entire staging prefix. */
    invalidate(archiveId: string): Promise<void>;
    /** Atomically check authorization, active lease and stamp with the visibility change. Recheck under a release fence on every retrieval. */
    publish(
      expected: KnowledgeArchiveIdentity,
      receipt: KnowledgeArchiveReceipt,
      sidecar: KnowledgeArchiveSidecar,
    ): Promise<void>;
  };
}
export interface KnowledgeArchiveSnapshot {
  resume(): Promise<KnowledgeArchiveReceipt>;
  abort(): Promise<void>;
}
export async function captureArchive(
  store: KnowledgeStorage,
  readConfig: () => Config,
  options: KnowledgeArchiveOptions,
): Promise<KnowledgeArchiveSnapshot> {
  const { authority, sink, privateKey, keyId } = options;
  check(
    privateKey &&
      [
        authority?.authorize,
        authority?.acquire,
        authority?.current,
        authority?.inspect,
        authority?.lineage,
        sink?.invalidate,
        sink?.publish,
        sink?.put,
        sink?.checkpoint,
        store.archiveSnapshot,
      ].every(fn => typeof fn === 'function'),
  );
  const deadlineAt = Date.now() + 60000;
  const lease = await authority.acquire(store, deadlineAt);
  try {
    const identity = structuredClone(lease.identity);
    const stamp = {
      namespaceId: identity.sourceNamespace,
      generation: identity.generation,
      withdrawalWatermark: identity.withdrawalWatermark,
    };
    async function current() {
      check(Date.now() < deadlineAt);
      await lease.assertHeld();
      sameIdentity(identity, await authority.current());
      check((await authority.authorize(store, structuredClone(identity), structuredClone(readConfig()))) === true);
    }
    async function checkStamp(tx: KnowledgeStorage) {
      await tx.lockStructure();
      const reader = receiptReader(tx);
      const actual = await reader.readStamp();
      check(
        actual.namespaceId === stamp.namespaceId &&
          actual.generation === stamp.generation &&
          actual.withdrawalWatermark === stamp.withdrawalWatermark,
      );
      await reader.assertCurrent({ ...stamp });
    }
    await current();
    const capturedAt = new Date().toISOString();
    const { rows, omissions, projections, proofs, receiptDigest } = await store.archiveSnapshot(
      async tx => {
        await checkStamp(tx);
        return collect(tx, authority, stamp, structuredClone(readConfig()), deadlineAt);
      },
      { deadlineAt },
    );
    await current();
    const { parsed, payloads, receipt, ends } = frame(rows, { capturedAt, identity, keyId, omissions }, privateKey);
    const manifestDigest = sha(receipt.manifest);
    let next = 0,
      busy = false,
      done = false;
    async function invalidate() {
      done = true;
      try {
        await sink.invalidate(parsed.archiveId);
      } finally {
        await lease.release();
      }
    }
    return {
      async abort() {
        check(!busy);
        if (!done) await invalidate();
      },
      async resume() {
        check(!busy && !done);
        busy = true;
        try {
          for (let i = next; i < payloads.length; i++) {
            await current();
            const part = parsed.parts[i]!;
            try {
              await sink.put(parsed.archiveId, i, Buffer.from(payloads[i]!), { ...stamp }, deadlineAt);
              if (part.encoding === 'ndjson' || part.last) {
                await sink.checkpoint(
                  structuredClone({
                    identity,
                    archiveId: parsed.archiveId,
                    snapshotId: parsed.snapshotId,
                    format: parsed.format,
                    major: parsed.major,
                    minor: parsed.minor,
                    last: ends[i]!,
                    manifestDigest,
                    ordinal: i,
                    sha256: part.sha256,
                  }),
                );
                next = i + 1;
              }
            } catch (error) {
              await current();
              throw new RetryUpload(error);
            }
          }
          await store.archiveSnapshot(checkStamp, { deadlineAt });
          await current();
          await sink.publish(structuredClone(identity), structuredClone(receipt), {
            manifestDigest,
            projections,
            proofs,
            receiptDigest,
          });
          done = true;
        } catch (error) {
          if (error instanceof RetryUpload) throw error.cause;
          await invalidate();
          throw error;
        } finally {
          busy = false;
        }
        await lease.release();
        return receipt;
      },
    };
  } catch (error) {
    await lease.release();
    throw error;
  }
}
class RetryUpload {
  constructor(readonly cause: unknown) {}
}
