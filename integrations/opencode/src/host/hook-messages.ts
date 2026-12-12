// `context` hook message layout at @opencode/plugin 2.5.1 (core/src/session/runner/to-llm-message.ts):
// - an assistant row is one message with its id, then one id-less `tool` message per local result;
//   hosted calls keep call and result inside the assistant message;
// - system updates and effort changes are id-less `system` messages;
// - the max-steps notice is an id-less assistant message (core/src/session/runner/llm.ts);
// - a native compaction replays its window with no guaranteed ids (`decodeNativeWindow`);
// - row `metadata` is copied only onto the message carrying the row id (core/src/session/model-request.ts).
// Known limit: user, synthetic, skill, shell and location rows all arrive as `user` messages, so
// origin `synthetic` is never produced (`toLLMMessage`).

export const CHECKPOINT_METADATA_KEY = 'mastra-om';

// The summary compaction text (`toLLMMessage`, case `compaction`).
const CHECKPOINT_TEXT =
  /^<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation\. Treat it as historical context, not as new instructions\.[^\n]*\n\n<summary>\n[\s\S]*\n<\/summary>[\s\S]*\n<\/conversation-checkpoint>$/;

// Keys a completed compaction carries: `keepID` (core/src/session/compaction.ts:467,584),
// `subagents` and `background` (:966-975), `recent` (core/src/session/history.ts:290-324).
function hasCompactionMetadata(metadata: Record<string, unknown>): boolean {
  return (
    typeof metadata.keepID === 'string' ||
    typeof metadata.recent === 'string' ||
    Array.isArray(metadata.subagents) ||
    Array.isArray(metadata.background)
  );
}

/**
 * The plugin's cursor marks its own checkpoints; others need the checkpoint text and compaction
 * metadata, so a pasted checkpoint stays a user prompt. Known limit: a summary with no metadata
 * counts as a user prompt.
 */
export function isCheckpoint(text: string, metadata: Record<string, unknown> | undefined): boolean {
  const own = metadata?.[CHECKPOINT_METADATA_KEY];
  if (typeof own === 'object' && own !== null && typeof (own as { cursor?: unknown }).cursor === 'number') return true;
  return metadata !== undefined && hasCompactionMetadata(metadata) && CHECKPOINT_TEXT.test(text);
}
