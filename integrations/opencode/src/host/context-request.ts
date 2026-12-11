import type { Plugin } from '@opencode/plugin';
import type { ContextEvent, HookMessage } from './session-hooks.js';

// What the turn driver assumes about the `context` hook and the request OpenCode builds from it,
// read at @opencode/plugin 2.5.1 (OpenCode at commit 3d9e6d9b8b). The driver names the rule it
// relies on, so a change in OpenCode shows which line to revisit.
//
// - The hook runs before every model call of the agent loop. A retry loads the history again and
//   runs the hook again with the same messages (packages/core/src/session/runner/llm.ts).
// - Every call carries the session's whole history since the last compaction, converted again
//   from the stored rows (packages/core/src/session/runner/llm.ts, `loadContext`;
//   packages/core/src/session/runner/to-llm-message.ts), so the set of rows in view changes only
//   when OpenCode compacts or reverts; between those it only grows at the end. Known cost: the
//   driver converts the whole view on every call, and keeps the previous view's unit ids
//   (`TurnMemo.lastViewIds`, a set the size of the view) to find the units new to a call.
// - A hook callback that throws fails the user's execution (packages/core/src/plugin/hooks.ts,
//   `trigger`), so the driver never throws.
// - The hook receives no abort signal (`SessionContext` in packages/plugin/src/promise/session.ts),
//   so the plugin aborts its own controller when an execution is interrupted.
// - The host reads `event.system` and `event.messages` after every hook ran, so replacing the
//   array works as well as editing it in place (packages/core/src/session/model-request.ts,
//   `prepare`; packages/core/src/plugin/hooks.ts, `trigger`).
// - Messages a hook adds go to the provider as given and are never stored, so they are absent
//   from the next call's list (packages/core/src/session/model-request.ts).
// - OpenCode writes one assistant row per model call (packages/core/src/session/runner/llm.ts):
//   an assistant row first seen in a call came from the previous call's model, and a row never
//   changes once the next step starts, because tool calls still running are failed when the next
//   drain begins.
// - A reply cut at the output limit is stored as a text-only row and followed by a synthetic user
//   row asking the model to continue (`CONTINUE_AFTER_OUTPUT_LIMIT`, published in
//   packages/core/src/session/runner/llm.ts after `Outcome.OutputLimit` in
//   packages/core/src/session/runner/step.ts), so the call that continues it is a new step 0 and
//   the model must still see the cut reply raw.
// - A hook message carries an assistant row's content and its `metadata` field only, never its
//   `finish` or `error` (packages/core/src/session/model-request.ts, `toLLMMessages` and the
//   metadata copy). How a reply ended shows in the content instead: a row that failed for any
//   reason but an interrupt is replayed only up to its last local tool call that ran, so a
//   text-only partial reply leaves no message at all; an interrupted row (`error.type` `aborted`)
//   is replayed with its text (packages/core/src/session/runner/to-llm-message.ts, `assistant`).
//   An interrupt is announced by `session.execution.interrupted`
//   (packages/schema/src/session-event.ts), and the idle hook does not run after an interrupt
//   or a failure (`SessionIdle` in packages/plugin/src/promise/session.ts).
// - After a compaction, the rows from `keepID` on come back only as text inside the checkpoint
//   message's `<recent-context>`; on a provider overflow the retry sees the checkpoint alone,
//   with the request that overflowed folded into that text (packages/core/src/session/compaction.ts;
//   probe S4 in test/contract/probes.test.ts).
// - The automatic cache policy hints the last tool, the first and last system part and the
//   message tail, four hints in all; a manual hint elsewhere takes one from the message tail
//   (packages/ai/src/cache-policy.ts). The driver therefore sets no hints of its own.
// - Subagent sessions, and the helper sessions the model path creates, carry a `parentID`
//   (packages/core/src/session/session.ts).

/**
 * How much one agent step can add to a request after OpenCode decided not to compact. OpenCode
 * checks the size before the `context` hook runs (packages/core/src/session/runner/llm.ts), on an
 * estimate that already holds the newest tool results, and keeps `RESERVE_SHARE` of the window
 * free because single steps grew by up to about 22k tokens at p99 in real sessions
 * (packages/core/src/session/compaction.ts).
 */
export const STEP_GROWTH_TOKENS = 22_000;

/**
 * Factor between OpenCode's token estimate and Observational Memory's. OpenCode estimates from
 * text length (`Token.estimate` in packages/core/src/session/compaction.ts); OM uses its own
 * tokenizer estimate, which can come out lower for the same text. The guard divides its budget
 * by this so OM blocks before OpenCode's estimate reaches the ceiling.
 */
export const ESTIMATE_SKEW = 1.15;

/** The model of a `context` call, as OpenCode names it. */
export type HostModel = ContextEvent['model'];

/** A system part with plain text and no cache hint (packages/ai/src/schema/messages.ts, `SystemPart`). */
export function systemText(text: string): ContextEvent['system'][number] {
  return { type: 'text', text };
}

/**
 * A user message the plugin adds to the request. It has no id because it is not an OpenCode row,
 * so the next call's unit conversion never mistakes it for one.
 */
export function userText(text: string): HookMessage {
  // HookMessage's user variant is a schema class type; the host accepts a plain object of the
  // same shape for messages a hook adds.
  return { role: 'user', content: [{ type: 'text', text }] } as unknown as HookMessage;
}

/** The parent of a session, or undefined for a top-level session. Throws when the host lookup fails. */
export async function parentOf(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  const session = await ctx.session.get({ sessionID });
  return session.parentID ?? undefined;
}

/** The token limits of `model` from the host's model list, or undefined when it is not listed. */
export async function modelLimit(
  ctx: Plugin.Context,
  model: HostModel,
): Promise<{ context?: number; input?: number } | undefined> {
  const models = (await ctx.model.list()).data;
  return models.find((entry) => entry.providerID === model.providerID && entry.id === model.id)?.limit;
}
