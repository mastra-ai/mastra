import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionIdle,
  SessionRequestMessage,
} from '@opencode/plugin/promise/session';

// Payload types of the session hooks the plugin registers. `@opencode/plugin` does not re-export
// them from its root; they come from packages/plugin/src/promise/session.ts through the package's
// `./*` export. Keeping the import here means a renamed type breaks one file.

/** One message of a hook's request. Tool results and system updates carry no id (packages/core/src/session/runner/to-llm-message.ts). */
export type HookMessage = SessionRequestMessage;

/** The `context` hook payload: every model call of the agent loop, retries included. */
export type ContextEvent = SessionContext;

/** The `compaction` hook payload. Setting `result` skips OpenCode's summary request. */
export type CompactionEvent = SessionCompaction;

/** The `generate` hook payload for `ctx.session.generate` requests. */
export type GenerateEvent = SessionGenerate;

/** The `experimental.idle` hook payload. */
export type IdleEvent = SessionIdle;
