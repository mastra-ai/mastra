import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it, vi } from 'vitest';

import type { FactoryChannelsConfig } from './base.js';
import { POSTED_RUN_ERROR_SETTING, postedRunErrorReset, withRunErrorsPostedOnce } from './posted-run-error.js';

/** A run on a thread whose metadata, as the run loaded it, holds `postedError`. */
function runOnThread(postedError?: string) {
  const requestContext = new RequestContext();
  const setThreadSetting = vi.fn(async (_setting: { key: string; value: unknown }) => {});
  requestContext.set('controller', { threadId: 'thread-1', setThreadSetting });
  requestContext.set('MastraMemory', {
    thread: {
      id: 'thread-1',
      resourceId: 'session-1',
      metadata: postedError === undefined ? {} : { [POSTED_RUN_ERROR_SETTING]: postedError },
    },
    resourceId: 'session-1',
  });
  return { requestContext, setThreadSetting };
}

function outOfCredits() {
  return Object.assign(new Error('Your account is out of credits.'), {
    name: 'AI_APICallError',
    statusCode: 402,
    requestBodyValues: { model: 'grok-4.7' },
  });
}

function rateLimit() {
  return Object.assign(new Error("This request would exceed your account's rate limit. Please try again later."), {
    name: 'AI_APICallError',
    statusCode: 429,
    requestBodyValues: { model: 'claude-opus-4-5' },
  });
}

/** Channels with one adapter using core's own error text, and one with its own formatter. */
function channels() {
  const config = withRunErrorsPostedOnce({
    adapters: {
      discord: { adapter: {} },
      teams: { adapter: {}, formatError: error => ({ markdown: `**Failed:** ${error.message}` }) },
    },
  } as unknown as FactoryChannelsConfig);
  return {
    discord: config.adapters.discord!.formatError!,
    teams: config.adapters.teams!.formatError!,
  };
}

describe('posting a run error once per thread, on every channel', () => {
  it.each(['discord', 'teams'] as const)(
    'posts a session’s repeated failure on %s once, however many times its wakes retry the model',
    platform => {
      const formatError = channels()[platform];
      const first = runOnThread();
      expect(formatError(outOfCredits(), first)).not.toBeNull();
      expect(first.setThreadSetting).toHaveBeenCalledOnce();
      const [{ key, value }] = first.setThreadSetting.mock.calls[0]!;
      expect(key).toBe(POSTED_RUN_ERROR_SETTING);

      // The next wake loads the thread with what the first run recorded, and fails the same way.
      const retry = runOnThread(value as string);
      expect(formatError(outOfCredits(), retry)).toBeNull();
      expect(retry.setThreadSetting).not.toHaveBeenCalled();
    },
  );

  it('keeps each channel’s own rendering, and leaves core’s text to a channel without one', () => {
    const { discord, teams } = channels();
    // `undefined` has core post its default text, with the provider details it adds.
    expect(discord(outOfCredits(), runOnThread())).toBeUndefined();
    expect(teams(outOfCredits(), runOnThread())).toEqual({ markdown: '**Failed:** Your account is out of credits.' });
  });

  it('posts a different failure even while an earlier one is recorded', () => {
    const { teams } = channels();
    const first = runOnThread();
    teams(outOfCredits(), first);
    const recorded = first.setThreadSetting.mock.calls[0]![0].value as string;

    const run = runOnThread(recorded);
    expect(teams(rateLimit(), run)).not.toBeNull();
    expect(run.setThreadSetting).toHaveBeenCalledOnce();
  });

  async function finishStep(run: ReturnType<typeof runOnThread>, reason: string) {
    const part = { type: 'step-finish', payload: { stepResult: { reason } } };
    const out = await postedRunErrorReset.processOutputStream!({
      part,
      state: {},
      requestContext: run.requestContext,
    } as unknown as Parameters<NonNullable<typeof postedRunErrorReset.processOutputStream>>[0]);
    expect(out).toBe(part);
  }

  it('forgets the recorded failure once the model answers, so a later failure is posted again', async () => {
    const run = runOnThread('recorded');
    await finishStep(run, 'stop');
    expect(run.setThreadSetting).toHaveBeenCalledWith({ key: POSTED_RUN_ERROR_SETTING, value: undefined });
  });

  it('posts the same failure again when it follows a successful step in the same run', async () => {
    const { teams } = channels();
    const run = runOnThread();
    expect(teams(outOfCredits(), run)).not.toBeNull();
    expect(teams(outOfCredits(), run)).toBeNull();

    await finishStep(run, 'stop');
    expect(teams(outOfCredits(), run)).not.toBeNull();
    expect(run.setThreadSetting.mock.calls.map(([setting]) => setting.value)).toEqual([
      expect.any(String),
      undefined,
      expect.any(String),
    ]);
  });

  it('keeps the record through a failed step, and writes nothing on a thread with no record', async () => {
    const failing = runOnThread('recorded');
    await finishStep(failing, 'error');
    expect(failing.setThreadSetting).not.toHaveBeenCalled();

    const clean = runOnThread();
    await finishStep(clean, 'stop');
    expect(clean.setThreadSetting).not.toHaveBeenCalled();
  });
});
