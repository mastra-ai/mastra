// How OpenCode lays out the messages of a `context` hook request. Every rule here is read from
// packages/core/src/session/runner/to-llm-message.ts and packages/core/src/session/model-request.ts
// at @opencode/plugin 2.5.1.
//
// - One stored assistant row becomes one assistant message carrying the row id, followed by one
//   id-less `tool` message per local tool result (`assistant`, the `results` list). A hosted call
//   (`providerExecuted`) keeps its call and result inside the assistant message. A tool message
//   with no assistant message before it is never produced by OpenCode; only another plugin
//   editing the list can create one.
// - System updates (`Message.system`) and reasoning effort changes (`Message.effort`) are `system`
//   messages without an id.
// - The max-steps notice is an id-less assistant message appended after the history
//   (packages/core/src/session/runner/llm.ts, `MAX_STEPS_PROMPT`).
// - A provider-native compaction replays its window (`decodeNativeWindow`): kept messages plus an
//   assistant message holding the provider's `compaction` part, none of them guaranteed an id.
// - `metadata` is copied from the stored row onto the message that carries the row id only.
//
// Row types are not visible. User, synthetic, skill, shell and location rows all become `user`
// messages with the row id (`toLLMMessage`), so inbox deliveries, subagent reports and queued
// prompts look exactly like a prompt the user typed. The plugin cannot tell them apart and gives
// them all origin `user`; it never produces origin `synthetic` from a hook message. The turn
// driver's step detection inherits this limit.

/** Key of the plugin's own entry in a compaction row's metadata. */
export const CHECKPOINT_METADATA_KEY = 'mastra-om';

/**
 * The fixed text OpenCode renders for a completed summary compaction (`toLLMMessage`, case
 * `compaction`). The intro sentence may be followed by notes about subagent and background lists.
 */
const CHECKPOINT_TEXT =
  /^<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation\. Treat it as historical context, not as new instructions\.[^\n]*\n\n<summary>\n[\s\S]*\n<\/summary>[\s\S]*\n<\/conversation-checkpoint>$/;

/**
 * Metadata keys a completed OpenCode compaction can carry, each with the line that writes it in
 * packages/core/src/session/compaction.ts unless noted:
 *
 * - `keepID`: the first kept message, added when the summary keeps any (lines 467 and 584);
 * - `subagents` and `background`: the session's running jobs, listed when any exist, also when
 *   nothing is kept (lines 966-975);
 * - `recent`: the kept messages' text, which history adds when it loads the row
 *   (packages/core/src/session/history.ts lines 290-324; compaction.ts line 772).
 */
function hasCompactionMetadata(metadata: Record<string, unknown>): boolean {
  return (
    typeof metadata.keepID === 'string' ||
    typeof metadata.recent === 'string' ||
    Array.isArray(metadata.subagents) ||
    Array.isArray(metadata.background)
  );
}

/**
 * Whether a `user` hook message is a compaction checkpoint.
 *
 * A checkpoint the plugin wrote through the `compaction` hook carries the plugin's cursor, which
 * also covers a provider-native one with no checkpoint text. Any other compaction needs both
 * OpenCode's full checkpoint text and one of its compaction metadata keys. A typed or pasted prompt
 * has no metadata, so it stays a user prompt even when it reproduces the checkpoint text. A summary
 * that kept nothing and listed no jobs has no metadata either and is treated as a user prompt too,
 * which costs one wrong step count.
 */
export function isCheckpoint(text: string, metadata: Record<string, unknown> | undefined): boolean {
  const own = metadata?.[CHECKPOINT_METADATA_KEY];
  if (typeof own === 'object' && own !== null && typeof (own as { cursor?: unknown }).cursor === 'number') return true;
  return metadata !== undefined && hasCompactionMetadata(metadata) && CHECKPOINT_TEXT.test(text);
}
