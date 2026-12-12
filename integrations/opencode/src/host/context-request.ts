import type { Plugin } from '@opencode/plugin';
import type { ContextEvent, HookMessage } from './session-hooks.js';

// OpenCode facts the turn driver relies on (@opencode/plugin 2.5.1, OpenCode 3d9e6d9b8b):
// - The hook runs before every model call; a retry runs it again with the same messages (core/src/session/runner/llm.ts).
// - Each call carries the whole history since the last compaction; between compactions and reverts the view only grows at the end (runner/llm.ts `loadContext`).
// - A throwing hook fails the user's execution (core/src/plugin/hooks.ts `trigger`).
// - The hook gets no abort signal (`SessionContext` in plugin/src/promise/session.ts).
// - Replacing `event.messages` works like editing it; added messages are never stored (core/src/session/model-request.ts).
// - One assistant row per model call, and a row never changes once the next step starts (runner/llm.ts).
// - A reply cut at the output limit is followed by a synthetic user row asking to continue it (runner/llm.ts `CONTINUE_AFTER_OUTPUT_LIMIT`, runner/step.ts `OutputLimit`).
// - Hook messages carry no `finish` or `error` (model-request.ts `toLLMMessages`).
// - A failed reply is replayed only up to its last local tool call; an interrupted one keeps its text (runner/to-llm-message.ts `assistant`).
// - The idle hook does not run after an interrupt or a failure (`SessionIdle` in plugin/src/promise/session.ts).
// - After a compaction the rows from `keepID` on exist only as checkpoint text; an overflow retry sees the checkpoint alone (core/src/session/compaction.ts; test/contract/compaction.test.ts).
// - The cache policy hints the last tool, first and last system part and the message tail, so the driver sets no hints (ai/src/cache-policy.ts).
// - Subagent and helper sessions carry a `parentID` (core/src/session/session.ts).
// Known cost: the whole view is converted on every call, and `TurnMemo.lastViewIds` holds its ids.

/** Growth of one step past OpenCode's compaction check: p99 about 22k (core/src/session/compaction.ts `RESERVE_SHARE`). */
export const STEP_GROWTH_TOKENS = 22_000;

/** OpenCode estimates tokens from text length (`Token.estimate`), which can exceed OM's estimate. */
export const ESTIMATE_SKEW = 1.15;

export type HostModel = ContextEvent['model'];

export function systemText(text: string): ContextEvent['system'][number] {
  return { type: 'text', text };
}

/** A user message the plugin adds; it has no id, so the next call never takes it for a row. */
export function userText(text: string): HookMessage {
  return { role: 'user', content: [{ type: 'text', text }] } as unknown as HookMessage;
}

export async function parentOf(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  const session = await ctx.session.get({ sessionID });
  return session.parentID ?? undefined;
}

export async function modelLimit(
  ctx: Plugin.Context,
  model: HostModel,
): Promise<{ context?: number; input?: number } | undefined> {
  const models = (await ctx.model.list()).data;
  return models.find(entry => entry.providerID === model.providerID && entry.id === model.id)?.limit;
}
