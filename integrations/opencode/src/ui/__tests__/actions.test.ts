import { describe, expect, it } from 'vitest';
import { status } from '../../__tests__/__fixtures__/status.js';
import { settingsPatchSchema, settingsViewSchema } from '../../rpc.js';
import type { RpcStatus, SettingsView } from '../../rpc.js';
import { createActions } from '../../tui/actions.js';
import type { ActionHost, ToastVariant } from '../../tui/actions.js';
import type { SessionView } from '../status-source.js';

// The `/memory` commands over the shared attach guard and failure text. The desktop menu runs the
// same guard; e2e/gui/menu.test.mjs covers its toasts.

const unavailable = (reason: string) => ({ type: 'unavailable', message: 'unavailable', data: { reason } });

function setup(options: { session?: string; confirm?: boolean | undefined; prompt?: string } = {}) {
  const toasts: Array<{ message: string; variant: ToastVariant }> = [];
  const opened: unknown[] = [];
  const calls: Array<[string, unknown]> = [];
  const refreshed: string[] = [];
  const failures: Partial<Record<'attach' | 'detach' | 'clear' | 'settings.set', unknown>> = {};
  let settings: SettingsView = settingsViewSchema.parse({
    values: { messageTokens: 60_000, observationTokens: 40_000 },
    defaults: { messageTokens: 60_000, observationTokens: 40_000 },
  });
  let afterRefresh: RpcStatus = status({ managed: false, reason: 'backlog' });
  let refreshHold: Promise<void> | undefined;
  let view: SessionView = { sessionID: 'ses_a', availability: 'ready', activity: [], status: afterRefresh };

  const host: ActionHost = {
    session: () => ('session' in options ? options.session : 'ses_a'),
    toast: (message, variant) => toasts.push({ message, variant }),
    confirm: async () => ('confirm' in options ? options.confirm : true),
    prompt: async () => options.prompt,
    openSettings: focus => opened.push(focus ?? 'settings'),
    openObservations: sessionID => opened.push(sessionID),
  };
  const answer = async (name: 'attach' | 'detach' | 'clear' | 'settings.set', input: unknown) => {
    calls.push([name, input]);
    if (name in failures) throw failures[name];
  };
  const actions = createActions(
    host,
    {
      attach: sessionID => answer('attach', sessionID),
      clear: sessionID => answer('clear', sessionID),
      detach: async (scope, sessionID) => {
        await answer('detach', [scope, sessionID]);
        return {
          flagged: 2,
          summarized: 1,
          failed: [{ sessionID: 'ses_b', title: 'Port', reason: 'Send a message.' }],
        };
      },
      saveSettings: async patch => {
        await answer('settings.set', settingsPatchSchema.parse(patch));
        const values = { ...settings.values, ...patch };
        for (const key of ['messageTokens', 'observationTokens'] as const) values[key] ??= settings.defaults[key];
        settings = settingsViewSchema.parse({ ...settings, values });
        return settings;
      },
    },
    {
      current: () => view,
      refresh: async sessionID => {
        refreshed.push(sessionID);
        await refreshHold;
        view = { sessionID, availability: 'ready', activity: [], status: afterRefresh };
      },
    },
  );
  return {
    actions,
    toasts,
    opened,
    calls,
    refreshed,
    failures,
    afterRefresh: (next: RpcStatus) => void (afterRefresh = next),
    holdRefresh() {
      let release = () => {};
      refreshHold = new Promise(resolve => (release = resolve));
      return release;
    },
  };
}

describe('/memory clear', () => {
  it('clears after confirmation, says so and refetches the status', async () => {
    const t = setup();
    await t.actions.run({ kind: 'clear' });
    expect(t.calls).toEqual([['clear', 'ses_a']]);
    expect(t.toasts).toEqual([{ message: 'Memory cleared.', variant: 'success' }]);
    expect(t.refreshed).toEqual(['ses_a']);
  });

  it.each([false, undefined])('does nothing when the confirmation answers %s', async confirm => {
    const t = setup({ confirm });
    await t.actions.run({ kind: 'clear' });
    expect([...t.calls, ...t.toasts]).toEqual([]);
  });

  it("shows the server's reason when memory is off there", async () => {
    const t = setup();
    t.failures.clear = unavailable('Memory is off. observation.messageTokens must be at least 5,000');
    await t.actions.run({ kind: 'clear' });
    expect(t.toasts).toEqual([
      {
        message: 'Could not clear memory. Memory is off. observation.messageTokens must be at least 5,000.',
        variant: 'error',
      },
    ]);
  });
});

describe('/memory detach all', () => {
  it('asks first, then reports the counts and the sessions still managed', async () => {
    const t = setup();
    await t.actions.run({ kind: 'detach', scope: 'all' });
    expect(t.calls).toEqual([['detach', ['all', 'ses_a']]]);
    expect(t.toasts.at(-1)).toEqual({
      message:
        'Detached 3 sessions: 2 as they were, 1 summarized from the observations. Still managed: Port: Send a message.',
      variant: 'warning',
    });
  });
});

describe('/memory attach', () => {
  it.each([
    ['starts', undefined, false, { message: 'Attaching memory. Progress shows under the prompt.', variant: 'info' }],
    [
      'is refused',
      unavailable('Attaching arrives later.'),
      false,
      { message: 'Attaching is not available. Attaching arrives later.', variant: 'warning' },
    ],
    [
      'fails',
      { type: 'rpc.internal', message: 'RPC call failed' },
      false,
      { message: 'Could not attach memory. RPC call failed.', variant: 'error' },
    ],
    ['times out while attaching runs', new Error('The operation timed out.'), true, undefined],
  ])('reports what happened after a refresh when the call %s', async (_name, failure, running, toast) => {
    const t = setup();
    if (failure !== undefined) t.failures.attach = failure;
    if (running) t.afterRefresh(status({ managed: false, reason: 'backlog', attach: { done: 1, total: 4 } }));
    await t.actions.run({ kind: 'attach' });
    expect(t.refreshed).toEqual(['ses_a']);
    expect(t.toasts).toEqual(toast === undefined ? [] : [toast]);
  });

  it('sends one call when run again before the refresh after the first brought progress', async () => {
    const t = setup();
    const release = t.holdRefresh();
    const first = t.actions.run({ kind: 'attach' });
    await new Promise(resolve => setTimeout(resolve, 0));
    await t.actions.run({ kind: 'attach' });
    release();
    await first;
    expect(t.calls).toEqual([['attach', 'ses_a']]);
    expect(t.toasts[0]).toEqual({ message: 'Attaching is already running.', variant: 'info' });
  });
});

describe('thresholds and arguments', () => {
  it.each([
    ['80000', 80_000],
    ['', null],
  ])('saves %j as %s, refetches the status and reopens the dialog on that row', async (typed, saved) => {
    const t = setup({ prompt: typed });
    await t.actions.promptThreshold('messageTokens', 60_000);
    expect(t.calls).toEqual([['settings.set', { messageTokens: saved }]]);
    expect(t.refreshed).toEqual(['ses_a']);
    expect(t.opened).toEqual(['messageTokens']);
  });

  it.each(['view', 'attach', 'clear'] as const)('asks for a session first for %s', async kind => {
    const t = setup({ session: undefined });
    await t.actions.run({ kind });
    expect(t.toasts).toEqual([{ message: 'Open a session first.', variant: 'warning' }]);
  });

  it('names the subcommands on an unknown argument', async () => {
    const t = setup();
    await t.actions.run({ kind: 'unknown', input: 'wipe' });
    expect(t.toasts[0]?.message).toBe(
      'Unknown argument "wipe". Use /memory, /memory view, /memory attach, /memory detach, /memory detach all or /memory clear.',
    );
  });
});
