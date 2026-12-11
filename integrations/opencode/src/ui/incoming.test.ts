import { describe, expect, it } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import { footerLine } from '../tui/format.js';
import { activityToast } from '../tui/notify.js';
import { activityText } from './format.js';
import { readSessionActivity, readStatus, readStatusAnswer } from './incoming.js';

// A newer server part may send values this TUI does not know. These cases are what such a server
// could send; the TUI must keep drawing instead of dropping the payload.

/** The status a newer server part might send: a new reason and a new key inside `attach`. */
function newerStatus() {
  return { ...status({ managed: false, attach: { done: 1, total: 3 } }), reason: 'quota', attach: { done: 1, total: 3, eta: 40 } };
}

describe('reading payloads from a newer server part', () => {
  it('keeps a status with an unknown reason and an unknown key inside attach', () => {
    const read = readStatus(newerStatus());
    expect(read).toHaveProperty('value');
    if (!('value' in read)) return;
    expect(read.value.reason).toBeUndefined();
    expect(read.value.attach).toEqual({ done: 1, total: 3 });
    // The footer still draws the attach progress.
    expect(footerLine({ sessionID: 'ses_a', availability: 'ready', status: read.value, activity: [] })).toMatchObject({
      kind: 'on',
      label: 'attaching 1/3',
    });
  });

  it('reads an unknown reason on an unmanaged session as plain memory: off', () => {
    const read = readStatus({ ...status({ managed: false }), reason: 'quota' });
    if (!('value' in read)) throw new Error('rejected');
    expect(footerLine({ sessionID: 'ses_a', availability: 'ready', status: read.value, activity: [] })).toEqual({
      kind: 'off',
    });
  });

  it('reads an unknown phase as idle', () => {
    const read = readStatus({ ...status(), phase: 'compacting' });
    if (!('value' in read)) throw new Error('rejected');
    expect(read.value.phase).toBe('idle');
  });

  it('keeps an activity entry of an unknown kind as a neutral entry that does not toast', () => {
    const read = readSessionActivity({ sessionID: 'ses_a', at: 1, kind: 'migration', text: '' });
    if (!('value' in read)) throw new Error('rejected');
    expect(read.value).toEqual({ sessionID: 'ses_a', at: 1, kind: 'observation', text: 'Memory updated' });
    expect(activityToast(read.value)).toBeUndefined();
  });

  it('keeps a fork entry as a fork, with its fallback text when empty', () => {
    const read = readSessionActivity({ sessionID: 'ses_a', at: 1, kind: 'fork', text: '' });
    if (!('value' in read)) throw new Error('rejected');
    expect(read.value).toEqual({ sessionID: 'ses_a', at: 1, kind: 'fork', text: '' });
    expect(activityText(read.value)).toBe('Session forked');
    expect(activityToast(read.value)).toBeUndefined();
  });

  it('drops an unknown role, so the failure toast names both model settings', () => {
    const read = readSessionActivity({ sessionID: 'ses_a', at: 1, kind: 'failure', text: 'Failed', role: 'judge' });
    if (!('value' in read)) throw new Error('rejected');
    expect(read.value.role).toBeUndefined();
    expect(activityToast(read.value)?.message).toContain('agents.observer.model or agents.reflector.model');
  });

  it('reads a status.get answer that holds both', () => {
    const read = readStatusAnswer({
      status: newerStatus(),
      activity: [{ at: 1, kind: 'migration', text: 'Moved' }],
      cursor: 'next',
    });
    if (!('value' in read)) throw new Error('rejected');
    expect(read.value.activity).toEqual([{ at: 1, kind: 'observation', text: 'Moved' }]);
  });

  it('still rejects a payload without the fields the TUI draws from', () => {
    expect(readStatus({ sessionID: 'ses_a' })).toHaveProperty('issue');
    expect(readStatus(undefined)).toHaveProperty('issue');
    expect(readSessionActivity({ at: 1, kind: 'activation', text: '' })).toHaveProperty('issue');
  });
});
