import { describe, expect, it } from 'vitest';
import { parseOptions } from '../config.js';
import { MAX_TOKENS, MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS } from '../rpc.js';
import type { RpcStatus } from '../rpc.js';
import { attachCheck, parseMemoryArgs } from './command.js';
import { activityToast, inertMessage, optionsProblem, shouldToast } from './notify.js';
import { parseThreshold, stepThreshold, thresholdBounds, thresholdPresets } from './thresholds.js';
import { ACTIVITY_LIMIT, mergeActivity } from './view-state.js';
import type { SessionView } from './view-state.js';

function view(patch: Partial<RpcStatus> | undefined): SessionView {
  return {
    sessionID: 'ses_a',
    availability: 'ready',
    activity: [],
    ...(patch === undefined
      ? {}
      : {
          status: {
            sessionID: 'ses_a',
            managed: false,
            reason: 'backlog',
            phase: 'idle',
            pendingTokens: 0,
            messageThreshold: 60_000,
            observationTokens: 0,
            observationThreshold: 40_000,
            bufferedChunks: 0,
            models: { observer: '', reflector: '' },
            ...patch,
          },
        }),
  };
}

describe('/memory arguments', () => {
  it('opens the settings dialog with no argument, from the palette, or with "settings"', () => {
    expect(parseMemoryArgs(undefined)).toEqual({ kind: 'settings' });
    expect(parseMemoryArgs('   ')).toEqual({ kind: 'settings' });
    expect(parseMemoryArgs('Settings')).toEqual({ kind: 'settings' });
  });

  it('reads the subcommands regardless of case and spacing', () => {
    expect(parseMemoryArgs(' View ')).toEqual({ kind: 'view' });
    expect(parseMemoryArgs('attach')).toEqual({ kind: 'attach' });
    expect(parseMemoryArgs('CLEAR')).toEqual({ kind: 'clear' });
  });

  it('reports anything else as unknown, keeping what the user typed', () => {
    expect(parseMemoryArgs('clear now')).toEqual({ kind: 'unknown', input: 'clear now' });
    expect(parseMemoryArgs('vieww')).toEqual({ kind: 'unknown', input: 'vieww' });
  });
});

describe('/memory attach check', () => {
  it('starts on a backlog session and when the status is not known yet', () => {
    expect(attachCheck(view({}))).toEqual({ start: true });
    expect(attachCheck(view(undefined))).toEqual({ start: true });
    expect(attachCheck(undefined)).toEqual({ start: true });
  });

  it('explains instead of calling when attaching makes no sense', () => {
    expect(attachCheck(view({ managed: true, reason: undefined }))).toMatchObject({ start: false });
    expect(attachCheck(view({ reason: 'child' }))).toMatchObject({ start: false });
    expect(attachCheck(view({ attach: { done: 1, total: 3 } }))).toMatchObject({
      start: false,
      notice: 'Attaching is already running.',
    });
    expect(attachCheck({ sessionID: 'ses_a', availability: 'unavailable', activity: [] })).toMatchObject({
      start: false,
    });
  });
});

describe('threshold input', () => {
  it('takes its limits from the RPC contract', () => {
    expect(thresholdBounds('messageTokens')).toEqual({ min: MIN_MESSAGE_TOKENS, max: MAX_TOKENS });
    expect(thresholdBounds('observationTokens')).toEqual({ min: MIN_OBSERVATION_TOKENS, max: MAX_TOKENS });
  });

  it('accepts the forms Mastra Code accepts', () => {
    expect(parseThreshold('messageTokens', '60k')).toEqual({ value: 60_000 });
    expect(parseThreshold('messageTokens', '60')).toEqual({ value: 60_000 });
    expect(parseThreshold('messageTokens', '1.5k')).toEqual({ error: expect.any(String) });
    expect(parseThreshold('observationTokens', '1.5k')).toEqual({ value: 1_500 });
    expect(parseThreshold('messageTokens', '75,000')).toEqual({ value: 75_000 });
    expect(parseThreshold('messageTokens', ' 80 K ')).toEqual({ value: 80_000 });
  });

  it('rejects values the server would reject, naming the range', () => {
    const below = parseThreshold('messageTokens', '4999');
    expect(below).toEqual({ error: 'Enter a value from 5k to 1000k, such as 60k.' });
    expect(parseThreshold('messageTokens', '2000k')).toHaveProperty('error');
    expect(parseThreshold('messageTokens', 'lots')).toHaveProperty('error');
    expect(parseThreshold('messageTokens', '')).toHaveProperty('error');
  });

  it('steps through presets and keeps the current and default values in the cycle', () => {
    expect(thresholdPresets('messageTokens', 65_000, 60_000)).toContain(65_000);
    expect(thresholdPresets('messageTokens', 60_000, 60_000)).toContain(60_000);
    expect(stepThreshold('messageTokens', 60_000, 60_000, 1)).toBe(80_000);
    expect(stepThreshold('messageTokens', 65_000, 60_000, -1)).toBe(60_000);
    const presets = thresholdPresets('messageTokens', 60_000, 60_000);
    const last = presets.at(-1) ?? 0;
    expect(stepThreshold('messageTokens', last, 60_000, 1)).toBe(last);
    expect(stepThreshold('messageTokens', presets[0] ?? 0, 60_000, -1)).toBe(presets[0]);
  });
});

describe('toasts', () => {
  it('shows activation and reflection briefly, and skips observations and reverts', () => {
    expect(activityToast({ at: 1, kind: 'activation', text: 'Activated 3 observation chunks' })).toMatchObject({
      variant: 'info',
      message: 'Activated 3 observation chunks',
    });
    expect(activityToast({ at: 1, kind: 'reflection', text: '' })).toMatchObject({
      variant: 'info',
      message: 'Observations reflected',
    });
    expect(activityToast({ at: 1, kind: 'observation', text: 'Observed' })).toBeUndefined();
    expect(activityToast({ at: 1, kind: 'revert', text: 'Reverted' })).toBeUndefined();
  });

  it('tells the user which agent model to set when a role fails', () => {
    expect(activityToast({ at: 1, kind: 'failure', text: 'Observer failed: 401 Unauthorized' })).toEqual({
      title: 'Memory',
      message: 'Observer failed: 401 Unauthorized. To use another model, set agents.observer.model in opencode.json.',
      variant: 'error',
    });
    expect(activityToast({ at: 1, kind: 'failure', text: 'Reflection failed.' })?.message).toBe(
      'Reflection failed. To use another model, set agents.reflector.model in opencode.json.',
    );
  });

  it('reads the inert server message, but not for sessions that are off by design', () => {
    const lastError = { message: 'observation.messageTokens: Too small', at: 1 };
    expect(inertMessage(view({ reason: 'invalid-options', lastError }).status!)).toBe(lastError.message);
    expect(inertMessage(view({ reason: 'disabled', lastError }).status!)).toBe(lastError.message);
    expect(inertMessage(view({ reason: 'backlog', lastError }).status!)).toBeUndefined();
    expect(inertMessage(view({ reason: 'child', lastError }).status!)).toBeUndefined();
    expect(inertMessage(view({ managed: true, reason: undefined, lastError }).status!)).toBeUndefined();
  });

  it('names the invalid option the user wrote in opencode.json', () => {
    let error: unknown;
    try {
      parseOptions({ observation: { messageTokens: 100 } });
    } catch (caught) {
      error = caught;
    }
    expect(optionsProblem(error)).toMatch(/^observation\.messageTokens: /);
    expect(optionsProblem(new Error('boom'))).toBe('invalid options');
  });

  it('toasts only for the session family on screen or in an open tab', () => {
    expect(shouldToast('ses_a', 'ses_a', [])).toBe(true);
    expect(shouldToast('ses_b', 'ses_a', ['ses_b'])).toBe(true);
    expect(shouldToast('ses_c', 'ses_a', ['ses_b'])).toBe(false);
    expect(shouldToast('ses_c', undefined, [])).toBe(false);
  });
});

describe('activity list', () => {
  it('keeps the newest entries in time order when it grows past the limit', () => {
    const entries = Array.from({ length: ACTIVITY_LIMIT + 5 }, (_, index) => ({
      at: ACTIVITY_LIMIT + 5 - index,
      kind: 'observation' as const,
      text: `#${index}`,
    }));
    const merged = mergeActivity([], entries);
    expect(merged).toHaveLength(ACTIVITY_LIMIT);
    expect(merged[0]?.at).toBe(6);
    expect(merged.at(-1)?.at).toBe(ACTIVITY_LIMIT + 5);
  });
});
