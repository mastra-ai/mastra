import { describe, expect, it } from 'vitest';
import { status } from '../../__tests__/__fixtures__/status.js';
import { parseOptions } from '../../config.js';
import { MAX_TOKENS, MIN_MESSAGE_TOKENS } from '../../rpc.js';
import type { RpcStatus } from '../../rpc.js';
import { stepThreshold } from '../../ui/format.js';
import type { SessionView } from '../../ui/status-source.js';
import { activityToast, attachCheck, inertMessage, optionsToast, parseMemoryArgs } from '../actions.js';

const ready = (patch: Partial<RpcStatus>): SessionView => ({
  sessionID: 'ses_a',
  availability: 'ready',
  activity: [],
  status: status(patch),
});

describe('/memory', () => {
  it.each([
    [undefined, { kind: 'settings' }],
    ['  Settings ', { kind: 'settings' }],
    [' View ', { kind: 'view' }],
    ['CLEAR', { kind: 'clear' }],
    ['detach', { kind: 'detach', scope: 'session' }],
    [' Detach  ALL ', { kind: 'detach', scope: 'all' }],
    ['clear now', { kind: 'unknown', input: 'clear now' }],
  ])('reads %j', (input, expected) => {
    expect(parseMemoryArgs(input)).toEqual(expected);
  });

  it('calls attach only for a backlog session or an unknown status', () => {
    expect(attachCheck(ready({ managed: false, reason: 'backlog' }))).toEqual({ start: true });
    expect(attachCheck(undefined)).toEqual({ start: true });
    expect(attachCheck(ready({}))).toMatchObject({ start: false });
    expect(attachCheck(ready({ managed: false, reason: 'child' }))).toMatchObject({ start: false });
    expect(attachCheck(ready({ managed: false, attach: { done: 1, total: 3 } }))).toMatchObject({ start: false });
  });

  it.each([
    [MAX_TOKENS + 1, 1, 150_000],
    [MAX_TOKENS + 1, -1, 150_000],
    [MIN_MESSAGE_TOKENS - 1, 1, 10_000],
    [MIN_MESSAGE_TOKENS - 1, -1, 10_000],
  ] as const)('steps a stored %i (direction %i) to the nearest preset end %i', (current, direction, expected) => {
    expect(stepThreshold('messageTokens', current, 60_000, direction)).toBe(expected);
  });
});

describe('toasts', () => {
  it('toasts failures only, leaving activations to the line above the prompt', () => {
    for (const kind of ['activation', 'observation', 'reflection', 'revert', 'fork'] as const) {
      expect(activityToast({ at: 1, kind, text: 'x' })).toBeUndefined();
    }
  });

  it('toasts the inert server message, but not for sessions off by design', () => {
    const lastError = { message: 'The database did not open.', at: 1 };
    expect(inertMessage(status({ managed: false, reason: 'error', lastError }))).toBe(lastError.message);
    expect(inertMessage(status({ managed: false, reason: 'backlog', lastError }))).toBeUndefined();
    expect(inertMessage(status({ managed: false, reason: 'child', lastError }))).toBeUndefined();
  });

  it('names the invalid option in the TUI toast with the server wording', () => {
    let error: unknown;
    try {
      parseOptions({ observation: { messageTokens: 100 } });
    } catch (caught) {
      error = caught;
    }
    expect(optionsToast(error)).toBe('Memory is off. observation.messageTokens must be at least 5,000.');
  });
});
