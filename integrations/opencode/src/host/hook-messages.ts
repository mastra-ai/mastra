// How OpenCode lays out the messages of a `context` hook request. Every rule here is read from
// packages/core/src/session/runner/to-llm-message.ts and packages/core/src/session/model-request.ts
// at @opencode/plugin 2.5.1.
//
// - One stored assistant row becomes one assistant message carrying the row id, followed by one
//   id-less `tool` message per local tool result (`assistant`, the `results` list). A hosted call
//   (`providerExecuted`) keeps its call and result inside the assistant message.
// - System updates (`Message.system`) and reasoning effort changes (`Message.effort`) are `system`
//   messages without an id.
// - User, synthetic, skill, shell and location rows become `user` messages with the row id.
// - The max-steps notice is an id-less assistant message appended after the history
//   (packages/core/src/session/runner/llm.ts, `MAX_STEPS_PROMPT`).
// - A completed compaction becomes a `user` message with the compaction row id whose text opens
//   with `<conversation-checkpoint>`. A provider-native compaction replays its window instead and
//   only adds a `user` message with the row id when it lists subagents or background tasks.
// - `metadata` is copied from the stored row onto the message that carries the row id only.

/** Opening tag of the text OpenCode renders for a completed summary compaction. */
const CHECKPOINT_OPEN = '<conversation-checkpoint>';

/** Key of the plugin's own entry in a compaction row's metadata. */
export const CHECKPOINT_METADATA_KEY = 'mastra-om';

/**
 * Whether a `user` hook message is a compaction checkpoint. The text check covers every summary
 * compaction, whoever wrote it; the metadata check covers a checkpoint the plugin wrote through
 * the `compaction` hook, including a provider-native one that carries no checkpoint text.
 */
export function isCheckpoint(text: string, metadata: Record<string, unknown> | undefined): boolean {
  if (text.trimStart().startsWith(CHECKPOINT_OPEN)) return true;
  const own = metadata?.[CHECKPOINT_METADATA_KEY];
  return typeof own === 'object' && own !== null && typeof (own as { cursor?: unknown }).cursor === 'number';
}
