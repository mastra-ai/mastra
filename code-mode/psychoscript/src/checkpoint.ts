import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { InMemoryServerCache } from '@mastra/core/cache';
import type { MastraServerCache } from '@mastra/core/cache';

const KEY_PREFIX = 'mastra:psychoscript:checkpoint:';

/** A checkpoint is missing a valid signature, belongs to another scope, or is malformed. */
export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointError';
  }
}

/** The checkpoint configuration is invalid: thrown at construction, before any program runs. */
export class DurabilityConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DurabilityConfigError';
  }
}

/** Checks the checkpoint secret; throws when it is missing or empty. */
export function resolveSecret(secret: string | undefined): string {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new DurabilityConfigError(
      '@mastra/psychoscript signs its checkpoints: pass `checkpointSecret`, a random secret that is the same on ' +
        'every instance and across deploys.',
    );
  }
  return secret;
}

/** Used when the tool runs without a Mastra instance and no `cache` was passed. */
let localCache: MastraServerCache | undefined;

/** The cache checkpoints live in: the explicit one, the Mastra instance's server cache, or a local one. */
export function resolveCache(explicit: MastraServerCache | undefined, mastra: unknown): MastraServerCache {
  return (
    explicit ??
    (mastra as { getServerCache?: () => MastraServerCache } | undefined)?.getServerCache?.() ??
    (localCache ??= new InMemoryServerCache())
  );
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface CheckpointScope {
  resourceId?: string;
  runId?: string;
  toolCallId: string;
  code: string;
}

/**
 * One key per execution of one program in one run: tool call ids repeat across loop iterations and
 * runs, so the run, the resource and the code are part of it. Hashed, since resource ids can be
 * personal data and keys show up in cache tooling.
 */
export function checkpointKey(scope: CheckpointScope): string {
  const parts = [scope.resourceId ?? null, scope.runId ?? null, scope.toolCallId, sha256(scope.code)];
  return `${KEY_PREFIX}${sha256(JSON.stringify(parts))}`;
}

/**
 * - `running`: a periodic or shutdown checkpoint of a program that was still running.
 * - `pending-approval`: written before `execute` asks for approval. If it is still the phase when
 *   the call reruns, the approval request may never have been persisted, so it is asked again.
 * - `suspended`: the approval or suspension was handed to the agent run.
 */
export type CheckpointPhase = 'running' | 'pending-approval' | 'suspended';

const PHASES: ReadonlySet<unknown> = new Set(['running', 'pending-approval', 'suspended']);

interface CheckpointRecord {
  v: 1;
  phase: CheckpointPhase;
  savedAt: number;
  /** The psychoscript snapshot, base64. */
  state: string;
  /** HMAC-SHA256 over the key and every other field. */
  mac: string;
}

export interface LoadedCheckpoint {
  phase: CheckpointPhase;
  bytes: Uint8Array;
}

export interface CheckpointTtls {
  runningTtlMs: number;
  suspendedTtlMs: number;
}

export function createCheckpointStore({
  cache,
  key,
  secret,
  ttls,
}: {
  cache: MastraServerCache;
  key: string;
  secret: string;
  ttls: CheckpointTtls;
}) {
  // The key is signed with the record, so a snapshot copied to another run's key does not verify.
  const sign = (record: Omit<CheckpointRecord, 'mac'>) =>
    createHmac('sha256', secret)
      .update(JSON.stringify([key, record.v, record.phase, record.savedAt, record.state]))
      .digest('hex');

  const markerKey = `${key}:suspended`;

  return {
    key,

    async load(): Promise<LoadedCheckpoint | undefined> {
      const raw = await cache.get(key);
      if (raw === undefined || raw === null) return undefined;
      const record = (typeof raw === 'string' ? safeParse(raw) : raw) as Partial<CheckpointRecord> | undefined;
      if (
        !record ||
        record.v !== 1 ||
        !PHASES.has(record.phase) ||
        typeof record.state !== 'string' ||
        typeof record.mac !== 'string' ||
        typeof record.savedAt !== 'number'
      ) {
        throw new CheckpointError(`Code Mode checkpoint ${key} is malformed; refusing to resume from it.`);
      }
      const expected = Buffer.from(sign(record as CheckpointRecord), 'hex');
      const actual = Buffer.from(record.mac, 'hex');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new CheckpointError(
          `Code Mode checkpoint ${key} failed signature verification; refusing to resume from it. ` +
            'It was changed, or written with a different checkpoint secret.',
        );
      }
      return {
        phase: record.phase as CheckpointPhase,
        bytes: new Uint8Array(Buffer.from(record.state, 'base64')),
      };
    },

    /** Writes the checkpoint and returns its stored size in bytes (base64). */
    async save(phase: CheckpointPhase, bytes: Uint8Array): Promise<number> {
      const unsigned = {
        v: 1 as const,
        phase,
        savedAt: Date.now(),
        state: Buffer.from(bytes).toString('base64'),
      };
      const record: CheckpointRecord = { ...unsigned, mac: sign(unsigned) };
      await cache.set(key, record, phase === 'running' ? ttls.runningTtlMs : ttls.suspendedTtlMs);
      return unsigned.state.length;
    },

    /**
     * Records that this call is parked. Outlives the checkpoint, so a call resumed after its
     * checkpoint expired fails clearly instead of quietly running the program from the start.
     */
    async markSuspended(): Promise<void> {
      await cache.set(markerKey, { suspendedAt: Date.now() }, ttls.suspendedTtlMs + MARKER_GRACE_MS);
    },

    async wasSuspended(): Promise<boolean> {
      const marker = await cache.get(markerKey);
      return marker !== undefined && marker !== null;
    },

    async delete(): Promise<void> {
      await Promise.all([cache.delete(key), cache.delete(markerKey)]);
    },
  };
}

/** How much longer than a suspended checkpoint the "was suspended" marker is kept. */
const MARKER_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

export type CheckpointStore = ReturnType<typeof createCheckpointStore>;

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
