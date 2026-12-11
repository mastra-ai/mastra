import type { Plugin } from '@opencode/plugin';
import type { ContextEvent, HookMessage } from './session-hooks.js';

// What the turn driver assumes about the `context` hook and the request OpenCode builds from it,
// read at @opencode/plugin 2.5.1:
//
// - The hook runs before every model call of the agent loop. A retry loads the history again and
//   runs the hook again with the same messages (packages/core/src/session/runner/llm.ts).
// - The host reads `event.system` and `event.messages` after every hook ran, so replacing the
//   array works as well as editing it in place (packages/core/src/session/model-request.ts,
//   `prepare`; packages/core/src/plugin/hooks.ts, `trigger`).
// - Messages a hook adds go to the provider as given and are never stored, so they are absent
//   from the next call's list (packages/core/src/session/model-request.ts).
// - The automatic cache policy hints the last tool, the first and last system part and the
//   message tail, four hints in all; a manual hint elsewhere takes one from the message tail
//   (packages/ai/src/cache-policy.ts). The driver therefore sets no hints of its own.
// - Subagent sessions, and the helper sessions the model path creates, carry a `parentID`
//   (packages/core/src/session/session.ts).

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
