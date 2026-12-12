import type { Plugin } from '@opencode/plugin';
import { modelLimit } from '../host/context-request.js';
import type { HostModel } from '../host/context-request.js';
import { rowsToHookMessages, rowTimes } from '../host/history.js';
import type { SessionRow } from '../host/history.js';
import type { MastraDBMessage, ObservationalMemory, Runtime, Thresholds, UnitDraft } from './contracts.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestedThresholds } from './settings.js';
import { guardThresholds } from './turn-engine.js';
import { readFlags, turnMemo } from './turn-state.js';
import { reportProgress } from './turn.js';
import { toUnits } from './units.js';

/** The driver's decision when it made one in this process, else the stored flags. */
export async function isManaged(runtime: Runtime, ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  if (!runtime.options.enabled) return false;
  const state = runtime.session(sessionID);
  const memo = turnMemo(runtime, sessionID, state);
  if (memo.decided) return state.managed.value;
  return (await readFlags(ctx.storage, sessionID))?.managed === true;
}

/**
 * Sets the session's thresholds as the driver computes them, so `runtime.engine` picks its engine.
 * Undefined when the window is too small for memory. Call it before taking the session mutex.
 */
export async function ensureThresholds(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  model?: HostModel,
): Promise<Thresholds | undefined> {
  const state = runtime.session(sessionID);
  const requested = await requestedThresholds(runtime, ctx.storage);
  let limit: Awaited<ReturnType<typeof modelLimit>>;
  if (model !== undefined) {
    try {
      limit = await modelLimit(ctx, model);
    } catch (error) {
      warn(`Reading the limits of ${model.providerID}/${model.id} failed; the thresholds are not guarded`, error);
    }
  }
  const thresholds = guardThresholds(requested, limit);
  if (thresholds !== undefined) {
    state.thresholds = thresholds;
    state.recall = runtime.options.recall;
  }
  return thresholds;
}

function rowUnits(rows: SessionRow[]): UnitDraft[] {
  const models = new Map<string, { provider: string; modelId: string }>();
  for (const row of rows) {
    if (row.type === 'assistant') models.set(row.id, { provider: row.model.providerID, modelId: row.model.id });
  }
  const { units } = toUnits(rowsToHookMessages(rows));
  for (const unit of units) {
    const model = models.get(unit.hostId);
    if (unit.role === 'assistant' && model !== undefined) unit.model = model;
  }
  return units;
}

/**
 * New units are stamped after the newest stored unit, so after the cursor: the driver treats a
 * unit stamped at or before it as observed (`buildMessageList`).
 */
export async function mirrorRows(
  runtime: Runtime,
  sessionID: string,
  rows: SessionRow[],
): Promise<{ units: UnitDraft[]; stored: MastraDBMessage[]; added: MastraDBMessage[] }> {
  const units = rowUnits(rows);
  const times = rowTimes(rows);
  const { stored, added } = await runtime.mirror.sync(sessionID, units, id => times.get(id));
  return { units, stored, added };
}

/** Call it under the session mutex after every direct engine call: it closes an open phase. */
export async function reportStatus(
  runtime: Runtime,
  om: ObservationalMemory,
  sessionID: string,
  messages: MastraDBMessage[],
  stepNumber = 0,
): Promise<void> {
  const status = await om.getStatus({ threadId: sessionID, resourceId: resourceIdOf(sessionID), messages });
  await reportProgress(runtime, om, sessionID, status.record, status, stepNumber);
}

export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
