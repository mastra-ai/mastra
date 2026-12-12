import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionIdle,
  SessionRequestMessage,
} from '@opencode/plugin/promise/session';

// Not re-exported from the `@opencode/plugin` root (packages/plugin/src/promise/session.ts).

/** Tool results and system updates carry no id (packages/core/src/session/runner/to-llm-message.ts). */
export type HookMessage = SessionRequestMessage;

/** Every model call of the agent loop, retries included. */
export type ContextEvent = SessionContext;

/** Setting `result` skips OpenCode's summary request. */
export type CompactionEvent = SessionCompaction;

export type GenerateEvent = SessionGenerate;

export type IdleEvent = SessionIdle;
