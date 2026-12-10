import { EXECUTE_TOOL_DESCRIPTION } from './instructions';
import { assertLimit } from './limits';
import type { PsychoscriptCodeModeOptions } from './types';

export const DEFAULT_TOOL_ID = 'execute';

/** Validates options and fills defaults. Throws before anything runs when durability is misconfigured. */
export function resolveSettings(options: PsychoscriptCodeModeOptions) {
  assertLimit(options.timeoutMs, 'timeoutMs', 1);
  assertLimit(options.maxCalls, 'maxCalls', 1);
  assertLimit(options.maxConcurrentCalls, 'maxConcurrentCalls', 1);
  assertLimit(options.maxResultBytes, 'maxResultBytes', 0);
  assertLimit(options.maxOutputBytes, 'maxOutputBytes', 0);
  assertLimit(options.maxLogBytes, 'maxLogBytes', 0);
  assertLimit(options.maxLogLines, 'maxLogLines', 0);
  assertLimit(options.maxEventValueBytes, 'maxEventValueBytes', 0);
  assertLimit(options.maxToolCallsBytes, 'maxToolCallsBytes', 0);
  assertLimit(options.checkpointIntervalMs, 'checkpointIntervalMs', 1);
  assertLimit(options.runningCheckpointTtlMs, 'runningCheckpointTtlMs', 1);
  assertLimit(options.suspendedCheckpointTtlMs, 'suspendedCheckpointTtlMs', 1);
  assertLimit(options.maxCheckpointBytes, 'maxCheckpointBytes', 1);
  assertLimit(options.memoryLimitMb, 'memoryLimitMb', 1);
  if (options.isolation !== undefined && options.isolation !== 'worker') {
    throw new RangeError(
      `@mastra/psychoscript option "isolation" must be 'worker'; received ${String(options.isolation)}`,
    );
  }
  if (options.memoryLimitMb !== undefined && options.isolation !== 'worker') {
    throw new RangeError(`@mastra/psychoscript option "memoryLimitMb" needs isolation: 'worker'`);
  }
  return {
    id: options.id ?? DEFAULT_TOOL_ID,
    description: options.description ?? EXECUTE_TOOL_DESCRIPTION,
    // No default: psychoscript's budget includes time waiting on tools, which is the tools' business.
    timeoutMs: options.timeoutMs,
    maxCalls: options.maxCalls ?? 1000,
    maxConcurrentCalls: options.maxConcurrentCalls ?? 16,
    maxResultBytes: options.maxResultBytes,
    maxOutputBytes: options.maxOutputBytes ?? 64_000,
    maxLogBytes: options.maxLogBytes ?? 16_000,
    maxLogLines: options.maxLogLines ?? 200,
    maxEventValueBytes: options.maxEventValueBytes ?? 4096,
    maxToolCallsBytes: options.maxToolCallsBytes ?? 64_000,
    cache: options.cache,
    checkpointOnMutation: options.checkpointOnMutation ?? true,
    checkpointIntervalMs: options.checkpointIntervalMs ?? 5_000,
    runningCheckpointTtlMs: options.runningCheckpointTtlMs ?? 60 * 60 * 1000,
    suspendedCheckpointTtlMs: options.suspendedCheckpointTtlMs ?? 7 * 24 * 60 * 60 * 1000,
    maxCheckpointBytes: options.maxCheckpointBytes ?? 16_000_000,
    isolation: options.isolation,
    memoryLimitMb: options.memoryLimitMb ?? 128,
  };
}

export type Settings = ReturnType<typeof resolveSettings>;
