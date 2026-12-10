import { EXECUTE_TOOL_DESCRIPTION } from './instructions';
import { assertLimit } from './limits';
import type { PsychoscriptCodeModeOptions } from './types';

export const DEFAULT_TOOL_ID = 'execute';

/** psychoscript's accepted range for `maxValueDepth`. */
const MAX_VALUE_DEPTH = 256;

/** Validates options and fills defaults. Throws before anything runs when durability is misconfigured. */
export function resolveSettings(options: PsychoscriptCodeModeOptions) {
  const limits = options.limits ?? {};
  const checkpoints = options.checkpoints ?? {};
  assertLimit(limits.timeoutMs, 'limits.timeoutMs', 1);
  assertLimit(limits.maxCalls, 'limits.maxCalls', 1);
  assertLimit(limits.maxConcurrentCalls, 'limits.maxConcurrentCalls', 1);
  assertLimit(limits.maxResultBytes, 'limits.maxResultBytes', 0);
  assertLimit(limits.maxOutputBytes, 'limits.maxOutputBytes', 0);
  assertLimit(limits.maxEventValueBytes, 'limits.maxEventValueBytes', 0);
  assertLimit(limits.maxToolCallsBytes, 'limits.maxToolCallsBytes', 0);
  assertLimit(limits.maxValueDepth, 'limits.maxValueDepth', 1);
  if (limits.maxValueDepth !== undefined && limits.maxValueDepth > MAX_VALUE_DEPTH) {
    throw new RangeError(
      `@mastra/psychoscript option "limits.maxValueDepth" must be at most ${MAX_VALUE_DEPTH}; received ${limits.maxValueDepth}`,
    );
  }
  assertLimit(checkpoints.intervalMs, 'checkpoints.intervalMs', 1);
  assertLimit(checkpoints.runningTtlMs, 'checkpoints.runningTtlMs', 1);
  assertLimit(checkpoints.suspendedTtlMs, 'checkpoints.suspendedTtlMs', 1);
  assertLimit(checkpoints.maxBytes, 'checkpoints.maxBytes', 1);
  const isolation = options.isolation ?? 'in-process';
  if (isolation !== 'in-process' && isolation !== 'worker') {
    throw new RangeError(
      `@mastra/psychoscript option "isolation" must be 'in-process' or 'worker'; received ${String(isolation)}`,
    );
  }
  if (options.workerOptions !== undefined && isolation !== 'worker') {
    throw new RangeError(`@mastra/psychoscript option "workerOptions" needs isolation: 'worker'`);
  }
  assertLimit(options.workerOptions?.memoryLimitMb, 'workerOptions.memoryLimitMb', 1);
  return {
    id: options.id ?? DEFAULT_TOOL_ID,
    description: options.description ?? EXECUTE_TOOL_DESCRIPTION,
    limits: {
      // No default: psychoscript's budget includes time waiting on tools, which is the tools' business.
      timeoutMs: limits.timeoutMs,
      maxCalls: limits.maxCalls ?? 1000,
      maxConcurrentCalls: limits.maxConcurrentCalls ?? 16,
      maxResultBytes: limits.maxResultBytes,
      maxOutputBytes: limits.maxOutputBytes ?? 64_000,
      maxEventValueBytes: limits.maxEventValueBytes ?? 4096,
      maxToolCallsBytes: limits.maxToolCallsBytes ?? 64_000,
      // psychoscript's own default (32) applies when unset.
      maxValueDepth: limits.maxValueDepth,
    },
    checkpoints: {
      cache: checkpoints.cache,
      onMutation: checkpoints.onMutation ?? true,
      intervalMs: checkpoints.intervalMs ?? 5_000,
      runningTtlMs: checkpoints.runningTtlMs ?? 60 * 60 * 1000,
      suspendedTtlMs: checkpoints.suspendedTtlMs ?? 7 * 24 * 60 * 60 * 1000,
      maxBytes: checkpoints.maxBytes ?? 16_000_000,
    },
    isolation,
    workerOptions: {
      memoryLimitMb: options.workerOptions?.memoryLimitMb ?? 128,
      resourceLimits: options.workerOptions?.resourceLimits,
    },
  };
}

export type Settings = ReturnType<typeof resolveSettings>;
