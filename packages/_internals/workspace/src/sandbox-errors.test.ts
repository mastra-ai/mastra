import { SandboxError } from '@mastra/core/workspace';
import { describe, expect, it } from 'vitest';

import {
  SandboxAsleepError,
  SandboxConnectionLostError,
  SandboxGoneError,
  SandboxUnresponsiveError,
} from './sandbox-errors';

describe('sandbox failure errors', () => {
  it.each([
    [new SandboxUnresponsiveError('frozen'), 'SANDBOX_UNRESPONSIVE'],
    [new SandboxGoneError('gone'), 'SANDBOX_GONE'],
    [new SandboxConnectionLostError('dropped'), 'SANDBOX_CONNECTION_LOST'],
    [new SandboxAsleepError('asleep'), 'SANDBOX_ASLEEP'],
  ])('%s is a SandboxError with the code core maps to a reason', (error, code) => {
    expect(error).toBeInstanceOf(SandboxError);
    expect(error.code).toBe(code);
  });
});
