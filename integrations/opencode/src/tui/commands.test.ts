import { describe, expect, it } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import { parseOptions } from '../config.js';
import { MAX_TOKENS, MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS } from '../rpc.js';
import type { RpcSessionActivity, RpcStatus } from '../rpc.js';
import {
  activityKey,
  parseThreshold,
  recentKeys,
  stepThreshold,
  thresholdBounds,
  thresholdPresets,
} from '../ui/format.js';
import { ACTIVITY_LIMIT, mergeActivity } from '../ui/view-state.js';
import type { SessionView } from '../ui/view-state.js';
import { attachCheck, parseMemoryArgs } from './command.js';
import { activityToast, inertMessage, offToast, optionsToast, shouldToast } from './notify.js';

/** A loaded backlog session, patched. */
function backlog(patch: Partial<RpcStatus> = {}): SessionView {
  return {
    sessionID: 'ses_a',
    availability: 'ready',
    activity: [],
    status: status({ managed: false, reason: 'backlog', ...patch }),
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
    expect(attachCheck(backlog())).toEqual({ start: true });
    expect(attachCheck({ sessionID: 'ses_a', availability: 'loading', activity: [] })).toEqual({ start: true });
    expect(attachCheck(undefined)).toEqual({ start: true });
  });

  it('explains instead of calling when attaching makes no sense', () => {
    expect(attachCheck(backlog({ managed: true, reason: undefined }))).toMatchObject({ start: false });
    expect(attachCheck(backlog({ reason: 'child' }))).toMatchObject({ start: false });
    expect(attachCheck(backlog({ attach: { done: 1, total: 3 } }))).toMatchObject({
      start: false,
      notice: 'Attaching is already running.',
    });
    expect(attachCheck({ sessionID: 'ses_a', availability: 'unavailable', activity: [] })).toEqual({
      start: false,
      notice: 'Memory is not installed for this project. Add @mastra/opencode to its plugins.',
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
    expect(parseThreshold('messageTokens', '499')).toEqual({ value: 499_000 });
    expect(parseThreshold('observationTokens', '1.5k')).toEqual({ value: 1_500 });
    expect(parseThreshold('messageTokens', '75,000')).toEqual({ value: 75_000 });
    expect(parseThreshold('messageTokens', ' 80 K ')).toEqual({ value: 80_000 });
  });

  it('reads a bare number of 500 or more as tokens, as Mastra Code does', () => {
    expect(parseThreshold('observationTokens', '1000')).toEqual({ value: 1_000 });
    expect(parseThreshold('messageTokens', '500')).toHaveProperty('error');
  });

  it('rejects values the server would reject, naming the range', () => {
    expect(parseThreshold('messageTokens', '4999')).toEqual({ error: 'Enter a value from 5k to 1M, such as 60k.' });
    expect(parseThreshold('messageTokens', '1.5k')).toHaveProperty('error');
    expect(parseThreshold('messageTokens', '2000k')).toHaveProperty('error');
    expect(parseThreshold('messageTokens', 'lots')).toHaveProperty('error');
    expect(parseThreshold('messageTokens', '')).toHaveProperty('error');
  });

  it('steps through presets and keeps the current and default values in the cycle', () => {
    expect(thresholdPresets('messageTokens', 65_000, 60_000)).toContain(65_000);
    expect(stepThreshold('messageTokens', 60_000, 60_000, 1)).toBe(80_000);
    expect(stepThreshold('messageTokens', 65_000, 60_000, -1)).toBe(60_000);
    const presets = thresholdPresets('messageTokens', 60_000, 60_000);
    const last = presets.at(-1) ?? 0;
    expect(stepThreshold('messageTokens', last, 60_000, 1)).toBe(last);
    expect(stepThreshold('messageTokens', presets[0] ?? 0, 60_000, -1)).toBe(presets[0]);
  });

  it('moves a stored value outside the limits to the nearest end, whichever way the user steps', () => {
    const presets = thresholdPresets('messageTokens', 60_000, 60_000);
    for (const direction of [1, -1] as const) {
      expect(stepThreshold('messageTokens', MAX_TOKENS + 1, 60_000, direction)).toBe(presets.at(-1));
      expect(stepThreshold('messageTokens', MIN_MESSAGE_TOKENS - 1, 60_000, direction)).toBe(presets[0]);
    }
  });
});

describe('toasts', () => {
  it('shows activation briefly, and leaves observations, reflections and reverts to the sidebar', () => {
    expect(activityToast({ at: 1, kind: 'activation', text: 'Activated 3 observation chunks' })).toMatchObject({
      variant: 'info',
      message: 'Activated 3 observation chunks',
    });
    expect(activityToast({ at: 1, kind: 'reflection', text: 'Reflected' })).toBeUndefined();
    expect(activityToast({ at: 1, kind: 'observation', text: 'Observed' })).toBeUndefined();
    expect(activityToast({ at: 1, kind: 'revert', text: 'Reverted' })).toBeUndefined();
    expect(activityToast({ at: 1, kind: 'fork', text: 'Forked; memory copied from the parent' })).toBeUndefined();
  });

  it('names the model setting of the role that failed, or both when the server does not say', () => {
    expect(activityToast({ at: 1, kind: 'failure', text: 'Observer failed: 401', role: 'observer' })).toEqual({
      title: 'Memory',
      message: 'Observer failed: 401. To use another model, set agents.observer.model in opencode.json.',
      variant: 'error',
    });
    expect(activityToast({ at: 1, kind: 'failure', text: 'Failed.', role: 'reflector' })?.message).toBe(
      'Failed. To use another model, set agents.reflector.model in opencode.json.',
    );
    // Text that names the Reflector no longer decides the role.
    expect(activityToast({ at: 1, kind: 'failure', text: 'Reflection failed' })?.message).toBe(
      'Reflection failed. To use another model, set agents.observer.model or agents.reflector.model in opencode.json.',
    );
  });

  it('reads the inert server message, but not for sessions that are off by design', () => {
    const lastError = { message: 'observation.messageTokens: Too small', at: 1 };
    expect(inertMessage(status({ managed: false, reason: 'invalid-options', lastError }))).toBe(lastError.message);
    expect(inertMessage(status({ managed: false, reason: 'disabled', lastError }))).toBe(lastError.message);
    expect(inertMessage(status({ managed: false, reason: 'error', lastError }))).toBe(lastError.message);
    expect(inertMessage(status({ managed: false, reason: 'backlog', lastError }))).toBeUndefined();
    expect(inertMessage(status({ managed: false, reason: 'child', lastError }))).toBeUndefined();
    expect(inertMessage(status({ lastError }))).toBeUndefined();
  });

  it('names the invalid option the user wrote in opencode.json', () => {
    let error: unknown;
    try {
      parseOptions({ observation: { messageTokens: 100 } });
    } catch (caught) {
      error = caught;
    }
    // Worded by the same function the server part uses for its `lastError`.
    expect(optionsToast(error)).toBe('Memory is off. observation.messageTokens must be at least 5,000.');
    expect(optionsToast(new Error('boom'))).toBe('Memory is off. The plugin options are invalid.');
    expect(offToast('The database did not open.')).toBe('Memory is off. The database did not open.');
  });

  it('toasts only for the session family on screen or in an open tab', () => {
    expect(shouldToast('ses_a', 'ses_a', [])).toBe(true);
    expect(shouldToast('ses_b', 'ses_a', ['ses_b'])).toBe(true);
    expect(shouldToast('ses_c', 'ses_a', ['ses_b'])).toBe(false);
    expect(shouldToast('ses_c', undefined, [])).toBe(false);
  });

  it('toasts one activation once when several locations forward it', () => {
    const recent = recentKeys(2);
    const entry = { sessionID: 'ses_a', at: 1, kind: 'activation' as const, text: 'Activated' };
    expect(recent.add(activityKey(entry))).toBe(true);
    expect(recent.add(activityKey(entry))).toBe(false);
    expect(recent.add(activityKey({ ...entry, sessionID: 'ses_b' }))).toBe(true);
    expect(recent.add(activityKey({ ...entry, at: 2 }))).toBe(true);
    // Only the last two keys are kept, so the first one counts as new again.
    expect(recent.add(activityKey(entry))).toBe(true);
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

  it("keeps a failure entry's role, and leaves the event's session id out", () => {
    const failure = { at: 2, kind: 'failure' as const, text: 'Reflector failed', role: 'reflector' as const };
    // An `activity` event carries the session id next to the entry's own fields.
    const event: RpcSessionActivity = { ...failure, sessionID: 'ses_a' };
    const merged = mergeActivity([{ at: 1, kind: 'observation', text: 'Observed' }], [event]);
    expect(merged).toStrictEqual([{ at: 1, kind: 'observation', text: 'Observed' }, failure]);
  });
});
