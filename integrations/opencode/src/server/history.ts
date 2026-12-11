import type { Plugin } from '@opencode/plugin';
import { modelLimit } from '../host/context-request.js';
import type { HostModel } from '../host/context-request.js';
import { rowsToHookMessages, rowTimes } from '../host/history.js';
import type { SessionRow } from '../host/history.js';
import type { MastraDBMessage, ObservationalMemory, ObservationTurn, Runtime, Thresholds, UnitDraft } from './contracts.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestedThresholds } from './settings.js';
import { guardThresholds } from './turn-engine.js';
import { readFlags, turnMemo } from './turn-state.js';
import { toUnits } from './units.js';

// Helpers shared by the modules that act on host history outside the `context` hook: compaction,
// idle, revert, fork and attach.

/**
 * Whether the plugin manages the session's context. The turn driver's decision when it made one
 * in this process, else the stored flags; a session the driver never decided on and with no flags
 * is left alone.
 */
export async function isManaged(runtime: Runtime, ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  if (!runtime.options.enabled) return false;
  const state = runtime.session(sessionID);
  const memo = turnMemo(runtime, sessionID, state);
  if (memo.decided) return state.managed.value;
  return (await readFlags(ctx.storage, sessionID))?.managed === true;
}

/**
 * The session's effective thresholds, as the turn driver computes them: the requested ones,
 * guarded by the model's window when the model is known (an unknown model or a failed lookup
 * applies no guard). Undefined when the window is too small for memory, which callers treat like
 * the driver does: no memory work. Stored on the session so `runtime.engine` picks the engine the
 * driver would. Reads the host's model list, so call it before taking the session mutex.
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
  if (thresholds !== undefined) state.thresholds = thresholds;
  return thresholds;
}

/**
 * Units for stored rows, with the model each assistant row names, which hook messages lack.
 */
export function rowUnits(rows: SessionRow[]): UnitDraft[] {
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
 * Mirrors stored rows with their own creation times. Rows already stored keep their copies.
 */
export async function mirrorRows(
  runtime: Runtime,
  sessionID: string,
  rows: SessionRow[],
): Promise<{ units: UnitDraft[]; stored: MastraDBMessage[]; added: MastraDBMessage[] }> {
  const units = rowUnits(rows);
  const times = rowTimes(rows);
  const { stored, added } = await runtime.mirror.sync(sessionID, units, (id) => times.get(id));
  return { units, stored, added };
}

/**
 * Saves the pending token count and emits the engine's progress part for `messages`, as the
 * processor does after a step. The status store closes an open observing or reflecting phase on
 * this part, so it is sent after every direct engine call, under the session mutex.
 * SWAP for the turn driver's `progress` once src/server/turn.ts exports it.
 */
export async function reportProgress(input: {
  om: ObservationalMemory;
  sessionID: string;
  writer: ObservationTurn['writer'];
  messages: MastraDBMessage[];
  stepNumber: number;
}): Promise<void> {
  const { om, sessionID, writer, messages, stepNumber } = input;
  const resourceId = resourceIdOf(sessionID);
  const status = await om.getStatus({ threadId: sessionID, resourceId, messages });
  const record = status.record;
  await om
    .getStorage()
    .setPendingMessageTokens(record.id, status.pendingTokens)
    .catch((error: unknown) => warn('Saving the pending token count failed', error));
  await om.emitProgress({
    record,
    stepNumber,
    pendingTokens: status.pendingTokens,
    threshold: status.threshold,
    effectiveObservationTokensThreshold: status.effectiveObservationTokensThreshold,
    currentObservationTokens: record.observationTokenCount ?? 0,
    writer,
    threadId: sessionID,
    resourceId,
  });
}

/** Whether `error` is a cancellation rather than a failure. */
export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}

/** The message of an unknown thrown value. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
