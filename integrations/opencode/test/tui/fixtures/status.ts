import { statusSchema } from '../../../src/rpc.js';
import type { RpcStatus } from '../../../src/rpc.js';

/**
 * A managed session at rest with the preset thresholds, patched and checked against the RPC
 * schema, so a test cannot build a status the server part would never send.
 */
export function status(patch: Partial<RpcStatus> = {}, sessionID = 'ses_a'): RpcStatus {
  return statusSchema.parse({
    sessionID,
    managed: true,
    phase: 'idle',
    pendingTokens: 0,
    messageThreshold: 60_000,
    observationTokens: 0,
    observationThreshold: 40_000,
    bufferedChunks: 0,
    models: { observer: 'anthropic/claude-haiku-5-5', reflector: 'openai/gpt-luna' },
    ...patch,
  });
}
