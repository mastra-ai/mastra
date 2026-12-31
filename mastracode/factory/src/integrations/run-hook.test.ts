import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTEGRATION_RUN_HOOK_TIMEOUT_MS, runIntegrationHook } from './run-hook.js';

describe('runIntegrationHook', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits for a hook that settles', async () => {
    let done = false;
    await runIntegrationHook('slack', 'run-start', async () => {
      done = true;
    });
    expect(done).toBe(true);
  });

  it('logs a failed hook without throwing', async () => {
    await expect(
      runIntegrationHook('slack', 'run-end', () => Promise.reject(new Error('slack down'))),
    ).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith("[factory] Integration 'slack' run-end hook failed:", expect.any(Error));
  });

  it('logs a hook that throws before returning a promise', async () => {
    await expect(
      runIntegrationHook('slack', 'run-end', () => {
        throw new Error('sync boom');
      }),
    ).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith("[factory] Integration 'slack' run-end hook failed:", expect.any(Error));
  });

  it('goes on without a hook that never settles', async () => {
    let finished = false;
    const waiting = runIntegrationHook('slack', 'run-start', () => new Promise<void>(() => undefined)).then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(INTEGRATION_RUN_HOOK_TIMEOUT_MS - 1);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(finished).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('did not settle'));
  });
});
