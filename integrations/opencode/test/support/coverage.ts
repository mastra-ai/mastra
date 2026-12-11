import type { MastraDBMessage, ObservationalMemory } from '../../src/server/contracts.js';

// The context invariant of the turn driver, checked against what was stored and observed at the
// time of one call: every stored unit reaches the model, raw in the request or as observations,
// and none reaches it both ways unless the engine keeps it on purpose.

/** One call as the test saw it. */
export interface CoverageInput {
  engine: Pick<ObservationalMemory, 'getUnobservedMessages'>;
  /** Every stored unit of the session at the time of the call. */
  rows: MastraDBMessage[];
  /** The session's record at the time of the call, or null before the first one. */
  record: Parameters<ObservationalMemory['getUnobservedMessages']>[1] | null;
  /** Ids of the messages the model received. */
  sent: ReadonlySet<string>;
  /** Ids of the units in the hook's view before the driver ran. */
  view: ReadonlySet<string>;
  /** Whether a checkpoint was sent, which carries the units OpenCode compacted as text. */
  checkpointSent: boolean;
  /**
   * Units the engine may send although observed: the current turn's in-flight units and the
   * retention floor.
   */
  exempt: ReadonlySet<string>;
}

/**
 * The invariant's violations for one call, empty when it holds:
 * - a unit in the hook's view that is neither sent nor observed was lost;
 * - a unit outside the hook's view (compacted by OpenCode) that is not observed is lost unless
 *   the checkpoint holding its text was sent;
 * - a unit sent and observed, and not exempt, reaches the model twice.
 */
export function coverageProblems(input: CoverageInput): string[] {
  const { engine, rows, record, sent, view, checkpointSent, exempt } = input;
  const unobserved =
    record === null ? new Set(rows.map((row) => row.id)) : new Set(engine.getUnobservedMessages(rows, record).map((row) => row.id));
  /** Whether a stored row is a checkpoint the plugin wrote (numeric `mastra-om.cursor`). */
  const standIn = (row: MastraDBMessage) =>
    typeof (row.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.['mastra-om']?.cursor === 'number';
  const time = (row: MastraDBMessage) => new Date(row.createdAt).getTime();
  const problems: string[] = [];
  for (const row of rows) {
    // A checkpoint the plugin wrote is never observed: it stands in for the stored units before
    // it, so it is covered once all of them are observed.
    const observed = standIn(row)
      ? rows.every((other) => standIn(other) || time(other) >= time(row) || !unobserved.has(other.id))
      : !unobserved.has(row.id);
    if (sent.has(row.id)) {
      if (observed && !exempt.has(row.id)) problems.push(`unit ${row.id} is sent raw and as observations`);
    } else if (!observed) {
      if (view.has(row.id)) problems.push(`unit ${row.id} is neither sent nor observed`);
      else if (!checkpointSent) problems.push(`unit ${row.id} was compacted and its checkpoint is gone`);
    }
  }
  return problems;
}
