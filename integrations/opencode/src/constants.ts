// What the server, the TUI and the desktop window share of the RPC contract without its schemas. The
// window's script engine cannot load zod, so this imports nothing.

export const RPC_ID = 'mastra-om';

export const PHASES = ['idle', 'buffering', 'observing', 'reflecting'] as const;
/** Why memory is off; `statusSchema` in rpc.ts explains each. */
export const REASONS = ['child', 'backlog', 'detached', 'disabled', 'invalid-options', 'error'] as const;

/** The engine refuses `messageTokens` at or below the preset's `bufferActivation` of 2,000. */
export const MIN_MESSAGE_TOKENS = 5_000;
export const MIN_OBSERVATION_TOKENS = 1_000;
export const MAX_TOKENS = 1_000_000;

/** A value below 1 is a share of the session model's context window, as the engine reads `bufferTokens`. */
export const isRatio = (value: number) => value > 0 && value < 1;

/** Mastra Code's 30,000 and 40,000 (mastracode/sdk/src/constants.ts) on a 200,000-token window. */
export const DEFAULT_RATIOS = { messageTokens: 0.15, observationTokens: 0.2 } as const;

/** The window a ratio applies to when the model's is unknown: Mastra Code's defaults are tuned for it. */
export const ASSUMED_WINDOW = 200_000;
