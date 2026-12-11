import { createHash } from 'node:crypto';
import { InMemoryServerCache } from '@mastra/core/cache';
import type { MastraServerCache } from '@mastra/core/cache';

const KEY_PREFIX = 'mastra:psychoscript:checkpoint:';

/** A checkpoint is malformed, or resume data arrives for a call that has none. */
export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointError';
  }
}

/** Used when the tool runs without a Mastra instance and no `checkpoints.cache` was passed. */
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
  /** See {@link LoadedCheckpoint.invocation}. */
  invocation?: number;
}

export interface LoadedCheckpoint {
  phase: CheckpointPhase;
  bytes: Uint8Array;
  /**
   * Which invocation of this tool call id and program wrote the checkpoint, counted in the
   * conversation (1 for the first). Ids repeat across loop iterations, so this tells the call that
   * parked from a later one with the same id and program. Absent when the conversation couldn't be
   * read.
   */
  invocation?: number;
}

export interface CheckpointTtls {
  runningTtlMs: number;
  suspendedTtlMs: number;
}

export function createCheckpointStore({
  cache,
  key,
  ttls,
  invocation,
}: {
  cache: MastraServerCache;
  key: string;
  ttls: CheckpointTtls;
  /**
   * Written with every checkpoint; see {@link LoadedCheckpoint.invocation}. A loaded checkpoint's is
   * kept when it is higher or this one isn't known: a run that reads only part of the conversation
   * counts fewer invocations, and saving that count would make the full conversation's later read
   * discard the checkpoint as stale and rerun finished calls.
   */
  invocation?: number;
}) {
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
        typeof record.savedAt !== 'number'
      ) {
        throw new CheckpointError(`Code Mode checkpoint ${key} is malformed; refusing to resume from it.`);
      }
      if (typeof record.invocation === 'number' && (invocation === undefined || record.invocation > invocation)) {
        invocation = record.invocation;
      }
      return {
        phase: record.phase as CheckpointPhase,
        bytes: new Uint8Array(Buffer.from(record.state, 'base64')),
        ...(typeof record.invocation === 'number' ? { invocation: record.invocation } : {}),
      };
    },

    /** Writes the checkpoint and returns its stored size in bytes (base64). */
    async save(phase: CheckpointPhase, bytes: Uint8Array): Promise<number> {
      const record: CheckpointRecord = {
        v: 1,
        phase,
        savedAt: Date.now(),
        state: Buffer.from(bytes).toString('base64'),
        ...(invocation !== undefined ? { invocation } : {}),
      };
      await cache.set(key, record, phase === 'running' ? ttls.runningTtlMs : ttls.suspendedTtlMs);
      return record.state.length;
    },

    async delete(): Promise<void> {
      await cache.delete(key);
    },
  };
}

export type CheckpointStore = ReturnType<typeof createCheckpointStore>;

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
