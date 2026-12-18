import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { knowledgeLimits } from '../../storage/domains/knowledge/pages';
import { KnowledgeWithdrawnError } from '../../storage/domains/knowledge/withdrawal-ledger';
import { collect } from './collect';
import { receiptReader } from './evidence';
import type { Config, Stamp } from './evidence';
import type { KnowledgeArchiveAuthority, KnowledgeArchiveSidecar } from './export';
import { definitions, digest, plan } from './import-plan';
import type { Limits, Mismatch } from './import-plan';
import { manifestLimit, check, compare, readVerifiedArchive, sha } from './v1';
import type { KnowledgeArchiveManifest, KnowledgeArchiveReceipt, KnowledgeArchiveTrust, Row } from './v1';

type Fence = { epoch: string; assertHeld(): Promise<void> };
type Denial =
  | 'deleted'
  | 'withdrawn'
  | 'history_unavailable'
  | 'identity_conflict'
  | 'target_changed'
  | 'eligibility_unavailable'
  | 'invalid_archive'
  | 'schema_mismatch'
  | 'limits_mismatch'
  | 'stale_preview'
  | 'stage_conflict';
type Grant = {
  state: 'never_present';
  binding: string;
  incarnation: string;
  revision: string;
  history: string;
  mapping: string;
  associations: string[][];
};
/** Trusted host only. Lock both registered namespaces and their dependencies through commit.
 * Refuse missing genesis, incomplete or rewound history, unmapped aliases, purges and prior occupants.
 * The catalog is independent of the input; never obtain its evidence from the caller's archive. */
export interface KnowledgeImportOptions {
  receipt: KnowledgeArchiveReceipt;
  trust: KnowledgeArchiveTrust;
  source: KnowledgeStorage;
  target: KnowledgeStorage;
  targetId: string;
  partCount: number;
  authority: KnowledgeArchiveAuthority;
  config: Config;
  limits: Limits;
  approval?: string;
  batchSize?: number;
  coordinator: {
    withFence<T>(run: (f: Fence) => Promise<T>): Promise<T>;
    lookup(manifestDigest: string): Promise<KnowledgeArchiveSidecar | undefined>;
    current(
      fence: Fence,
      manifestDigest: string,
      stamp: Stamp,
    ): Promise<'clear' | 'withdrawn' | 'deleted' | 'history_unavailable'>;
    checkIncoming(input: {
      tx: KnowledgeStorage;
      fence: Fence;
      binding: string;
      stamp: Stamp;
      prior: { length: number; digest: string };
      projections: KnowledgeArchiveSidecar['projections'];
      refs: KnowledgeArchiveSidecar['proofs'];
      rows: Row[];
    }): Promise<Grant | { state: 'withdrawn' | 'deleted' | 'identity_conflict' | 'history_unavailable' } | undefined>;
  };
}
export type KnowledgeImportResult = {
  status: 'refused' | 'preview' | 'pending' | 'staged';
  digest?: string;
  code?: Denial;
  imported: 0;
  refused: number | null;
  skipped: number;
  staged: number;
  reusedStage: number;
  pending: number | null;
  projections: number;
  mismatches: Mismatch[];
  omissions?: KnowledgeArchiveManifest['omissions'];
};

/** Verify and preview, or append one approved private batch. There is deliberately no activation operation. */
export async function importKnowledgeArchive(options: KnowledgeImportOptions): Promise<KnowledgeImportResult> {
  let code: Denial = 'invalid_archive';
  let count: number | null = null;
  const deadlineAt = Date.now() + 60000;
  const refuse = (reason: Denial, mismatches: Mismatch[] = []): KnowledgeImportResult => ({
    status: 'refused',
    code: reason,
    imported: 0,
    refused: count,
    skipped: 0,
    staged: 0,
    reusedStage: 0,
    pending: null,
    projections: 0,
    mismatches,
  });
  try {
    const { source, target, targetId, authority, coordinator, approval, batchSize = 100, partCount } = options;
    const config = structuredClone(options.config),
      limits = structuredClone(options.limits);
    check(options.receipt.manifest.byteLength <= manifestLimit);
    const receipt = structuredClone(options.receipt);
    const manifestDigest = sha(receipt.manifest);
    const { manifest, rows } = await readVerifiedArchive(receipt, options.trust);
    check(manifest.parts.length === partCount);
    count = rows.length;
    code = 'schema_mismatch';
    check(digest(definitions(rows)) === digest(config));
    code = 'eligibility_unavailable';
    check(
      source !== target &&
        targetId !== manifest.identity.sourceNamespace &&
        Number.isSafeInteger(batchSize) &&
        batchSize > 0 &&
        batchSize <= 1000,
    );
    return await coordinator.withFence(async (fence): Promise<KnowledgeImportResult> => {
      await fence.assertHeld();
      check(fence.epoch);
      const catalog = structuredClone(await coordinator.lookup(manifestDigest));
      check(catalog && catalog.manifestDigest === manifestDigest);
      const current = await authority.current();
      check(
        current.sourceNamespace === manifest.identity.sourceNamespace &&
          BigInt(current.generation) >= BigInt(manifest.identity.generation) &&
          BigInt(current.withdrawalWatermark) >= BigInt(manifest.identity.withdrawalWatermark),
      );
      check((await authority.authorize(source, structuredClone(current), structuredClone(config))) === true);
      const stamp = {
        namespaceId: current.sourceNamespace,
        generation: current.generation,
        withdrawalWatermark: current.withdrawalWatermark,
      };
      const decision = await coordinator.current(fence, manifestDigest, { ...stamp });
      if (decision !== 'clear')
        return refuse(decision === 'deleted' || decision === 'withdrawn' ? decision : 'history_unavailable');
      // Re-run the exporter under a live source fence. Even a signed malformed row or a deleted
      // projection cannot be accepted. For now any unrelated graph drift also requires a new export.
      await source.archiveSnapshot(
        async tx => {
          await tx.lockStructure();
          const ledger = receiptReader(tx);
          await ledger.assertCurrent(stamp);
          for (let i = 0; i < catalog.proofs.length; i += 1000) {
            const refs = catalog.proofs
              .slice(i, i + 1000)
              .map(({ entity, version, namespaceId }) => ({ entity, version, namespaceId }));
            const states = await ledger.readReceipts({ refs, stamp });
            check(states.length === refs.length);
            for (const s of states) {
              if (s.state === 'withdrawn' || s.state === 'deleted') code = s.state;
              check(s.state === 'live');
            }
          }
          const graph = await collect(tx, ledger, authority, stamp, structuredClone(config), deadlineAt);
          check(
            graph.receiptDigest === catalog.receiptDigest &&
              digest(graph.proofs) === digest(catalog.proofs) &&
              JSON.stringify(graph.projections) === JSON.stringify(catalog.projections),
          );
          check(
            graph.rows.length === rows.length &&
              graph.rows.sort(compare).every((r, i) => r.bytes.equals(Buffer.from(JSON.stringify(rows[i]) + '\n'))),
          );
          await ledger.assertCurrent(stamp);
        },
        { deadlineAt },
      );
      const { records, measure, mismatches } = plan(rows, catalog, limits, knowledgeLimits(target));
      return target.transaction(
        async (tx): Promise<KnowledgeImportResult> => {
          await tx.lockStructure();
          const reader = receiptReader(tx);
          const dest = await reader.readStamp();
          check(dest.namespaceId === targetId);
          const stage = tx.archiveStage;
          check(stage);
          const read = { read: 'all' as const, limit: 1 };
          if (
            (await tx.listChildScopes({ ...read, parentId: null })).pages.length ||
            (await tx.listPages(read)).pages.length ||
            (await tx.getArchiveMetadata()).deleted
          )
            return refuse('target_changed');
          for (const [k, v] of Object.entries(await tx.getScopeDeclarations()))
            if (!Object.hasOwn(config.scopes, k) || digest(config.scopes[k]) !== digest(v))
              return refuse('schema_mismatch');
          for (const [k, v] of Object.entries(await tx.getSchemas()))
            if (!Object.hasOwn(config.schemas, k) || digest(config.schemas[k]) !== digest(v))
              return refuse('schema_mismatch');
          const checkpoint = digest({
            manifestDigest,
            current,
            dest,
            limits,
            config,
            catalog: digest(JSON.stringify(catalog)),
          });
          const binding = digest({ checkpoint, epoch: fence.epoch });
          const existing = await stage.read(targetId);
          const proof = structuredClone(
            await coordinator.checkIncoming({
              tx,
              fence,
              binding,
              stamp: { ...dest },
              prior: { length: existing.length, digest: digest(existing) },
              projections: structuredClone(catalog.projections),
              refs: structuredClone(catalog.proofs),
              rows: structuredClone(rows),
            }),
          );
          if (!proof) return refuse('history_unavailable');
          if (proof.state !== 'never_present') return refuse(proof.state);
          check(
            proof.binding === binding &&
              proof.history &&
              proof.incarnation &&
              proof.mapping &&
              proof.revision &&
              proof.associations.length === catalog.proofs.length,
          );
          for (const [i, p] of catalog.proofs.entries()) {
            const keys = proof.associations[i];
            check(keys && keys.length && keys.every(k => typeof k === 'string' && k.length > 0));
            await reader.check([p.entity], keys);
          }
          // The grant and approval expire with the fence. Journal identity retains all other proof fields.
          const hash = digest({ ...proof, binding: checkpoint });
          const approvalDigest = digest({ binding, hash });
          const projections = catalog.projections.length;
          const payloads = [
            ...catalog.projections.map(data => ({ kind: 'projection', data })),
            ...catalog.proofs.map((data, i) => ({ kind: 'receipt', data, associations: proof.associations[i] })),
            ...records,
          ];
          // Keep the journal and record inseparable. Each row is one checkpoint, never a partial chunk.
          const entries = payloads.map((record, ordinal) =>
            JSON.stringify({ hash, ordinal, record, checksum: sha(Buffer.from(JSON.stringify(record))) }),
          );
          measure('archive', 0, 'rows', entries.length + proof.associations.flat().length, 'rows');
          measure(
            'archive',
            0,
            'bytes',
            entries.reduce((n, s) => n + Buffer.byteLength(s), 0),
            'bytes',
          );
          if (mismatches.length) return refuse('limits_mismatch', mismatches);

          const matches = (stored: string[]) => stored.every((s, i) => s === entries[i]);
          if (!matches(existing)) return refuse('stage_conflict');
          let end = existing.length;
          if (approval !== undefined) {
            if (approval !== approvalDigest) return refuse('stale_preview');
            end = Math.min(entries.length, end + batchSize);
            code = 'stage_conflict';
            for (let i = existing.length; i < end; i++) {
              check(Date.now() < deadlineAt);
              await stage.append(targetId, i, entries[i]!);
            }
            const stored = await stage.read(targetId);
            check(stored.length === end && matches(stored));
          }
          code = 'eligibility_unavailable';
          await reader.assertCurrent(dest);
          await fence.assertHeld();
          check(Date.now() < deadlineAt);
          return {
            status: approval === undefined ? 'preview' : end === entries.length ? 'staged' : 'pending',
            digest: approvalDigest,
            imported: 0,
            refused: 0,
            skipped: rows.length - records.length,
            staged: end - existing.length,
            reusedStage: existing.length,
            pending: entries.length - end,
            projections,
            mismatches,
            omissions: manifest.omissions,
          };
        },
        { deadlineAt },
      );
    });
  } catch (e) {
    return refuse(e instanceof KnowledgeWithdrawnError ? 'withdrawn' : code);
  }
}
