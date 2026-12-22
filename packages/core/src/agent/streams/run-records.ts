/**
 * Shared ownership records for runs published on the agent stream layer.
 *
 * A plain agent run executes in one process, but a reader may reach any
 * replica. The server needs to know who owns a run before it lets a caller
 * observe or abort it, so the executing process writes a record to the shared
 * server cache before it publishes anything, and keeps its status current.
 * Any replica sharing that cache can then authorize the caller.
 *
 * Records are bounded: they carry the same TTL as the run's stream log, they
 * are deleted when the run's topic is cleared, and an evicted or expired
 * record simply makes the run unknown, so callers are refused.
 */
import type { MastraServerCache } from '../../cache/base';

/**
 * - `running`: a process is executing the run and listens for abort requests.
 * - `suspended`: the run paused (tool approval or suspension); nothing executes
 *   it until it is resumed, which marks it `running` again.
 * - `finished`: the run ended (finished, failed, or aborted). Its replay
 *   history stays readable until its topic is cleared.
 */
export type AgentRunStatus = 'running' | 'suspended' | 'finished';

export interface AgentRunRecord {
  agentId: string;
  runId: string;
  resourceId?: string;
  threadId?: string;
  status: AgentRunStatus;
  updatedAt: number;
  /**
   * The publisher that last wrote this record. A finished run's cleanup compares
   * it with the record it finds, so it can tell its own run from a later one that
   * reused the id. Not used for authorization.
   */
  publisherId?: string;
}

/** Where a publisher keeps the record of its run, and whose run it is. */
export interface AgentRunRecordTarget {
  cache: MastraServerCache;
  /** Override the storage location without changing the record's lifecycle contract. */
  key?: string;
  agentId: string;
  resourceId?: string;
  threadId?: string;
  /** Other records of the run that authorize replay, deleted with this one. */
  replayKeys?: string[];
}

/**
 * Lifetime of a running or suspended run's record. Deliberately much longer
 * than the stream log's retention: the record is a single small key, and it is
 * what lets any replica authorize `observe()`/abort/resume on a run parked
 * overnight on a tool approval — long after its replay log expired (the log
 * is recreated with later indices and observers resync; see
 * `MastraServerCache.listPushIndexed`). A finished run's record is deleted by
 * run cleanup; this lifetime bounds it when cleanup never runs.
 */
export const AGENT_RUN_RECORD_TTL_MS = 24 * 60 * 60 * 1000;

export const agentRunRecordKey = (agentId: string, runId: string): string => `agent.run.${agentId}.${runId}`;

export async function writeAgentRunRecord(
  cache: MastraServerCache,
  record: AgentRunRecord,
  key = agentRunRecordKey(record.agentId, record.runId),
): Promise<void> {
  await cache.set(key, record, AGENT_RUN_RECORD_TTL_MS);
}

/**
 * Read the record of `runId` for `agentId`. Returns undefined when there is
 * none or it does not belong to that agent and run. Rejects when the cache
 * cannot be read, so callers can refuse rather than guess.
 */
export async function readAgentRunRecord(
  cache: MastraServerCache,
  agentId: string,
  runId: string,
  key = agentRunRecordKey(agentId, runId),
): Promise<AgentRunRecord | undefined> {
  const value = await cache.get(key);
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Partial<AgentRunRecord>;
  if (record.agentId !== agentId || record.runId !== runId) return undefined;
  if (record.status !== 'running' && record.status !== 'suspended' && record.status !== 'finished') return undefined;
  return record as AgentRunRecord;
}

export async function deleteAgentRunRecord(
  cache: MastraServerCache,
  agentId: string,
  runId: string,
  key = agentRunRecordKey(agentId, runId),
): Promise<void> {
  await cache.delete(key);
}

export interface DurableReplayOwner {
  agentId: string;
  runId: string;
  resourceId?: string;
  threadId?: string;
}

export const durableReplayOwnerKey = (agentId: string, runId: string): string =>
  `agent.durable.replay-owner.${agentId}.${runId}`;

/**
 * Replay owner written by a process that produces a run's output, next to the frames it caches. A process that runs
 * a durable run's steps keeps those frames in its own cache, which the starting process's record never reaches when
 * caches are per process. Kept apart from the owner record so it never stands in for its status or publisher.
 */
export const durableReplayProducerKey = (agentId: string, runId: string): string =>
  `agent.durable.replay-producer.${agentId}.${runId}`;

export async function writeDurableReplayProducer(cache: MastraServerCache, owner: DurableReplayOwner): Promise<void> {
  await cache.set(durableReplayProducerKey(owner.agentId, owner.runId), owner, AGENT_RUN_RECORD_TTL_MS);
}

/** Legacy records grant replay access only, never execution status, abort, or cleanup authority. */
export async function readDurableReplayOwner(
  cache: MastraServerCache,
  agentId: string,
  runId: string,
): Promise<DurableReplayOwner | undefined> {
  for (const key of [durableReplayOwnerKey(agentId, runId), durableReplayProducerKey(agentId, runId)]) {
    const value = await cache.get(key);
    if (!value || typeof value !== 'object') continue;
    const owner = value as Partial<DurableReplayOwner>;
    if (owner.agentId !== agentId || owner.runId !== runId) continue;
    return { agentId, runId, resourceId: owner.resourceId, threadId: owner.threadId };
  }
  return undefined;
}
