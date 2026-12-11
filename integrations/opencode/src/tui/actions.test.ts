import { describe, expect, it } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import { settingsSchema, settingsViewSchema } from '../rpc.js';
import type { RpcStatus, Settings, SettingsView } from '../rpc.js';
import type { ThresholdKey } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';
import { createActions } from './actions.js';
import type { ActionHost, ActionRpc, ToastVariant } from './actions.js';

/** A plain `{ type, message, data }` rejection, as the promise client sends for a typed error. */
const unavailable = (reason: string) => ({ type: 'unavailable', message: 'unavailable', data: { reason } });

/**
 * The host UI, the RPC client and the status source the actions use, all in memory. RPC answers
 * go through the schemas, and each call can be made to reject or to wait.
 */
function setup(options: { session?: string; confirm?: boolean | undefined; prompt?: string | undefined } = {}) {
  const toasts: Array<{ message: string; variant: ToastVariant }> = [];
  const opened: Array<{ dialog: 'settings'; focus?: ThresholdKey } | { dialog: 'view'; sessionID: string }> = [];
  const calls: Array<[string, unknown]> = [];
  const refreshed: string[] = [];
  const failures: Partial<Record<'attach' | 'clear' | 'settings.set', unknown>> = {};
  let settings: SettingsView = settingsViewSchema.parse({
    values: { messageTokens: 60_000, observationTokens: 40_000 },
    defaults: { messageTokens: 60_000, observationTokens: 40_000 },
  });
  let statusAfterRefresh: RpcStatus | undefined = status({ managed: false, reason: 'backlog' });
  let hold: Promise<void> | undefined;
  let refreshHold: Promise<void> | undefined;

  const host: ActionHost = {
    session: () => ('session' in options ? options.session : 'ses_a'),
    toast: (message, variant) => toasts.push({ message, variant }),
    confirm: async () => ('confirm' in options ? options.confirm : true),
    prompt: async () => options.prompt,
    openSettings: focus => opened.push(focus === undefined ? { dialog: 'settings' } : { dialog: 'settings', focus }),
    openObservations: sessionID => opened.push({ dialog: 'view', sessionID }),
  };

  /** Records a call, waits when asked to, and rejects when a failure is set. */
  const answer = async (name: 'attach' | 'clear' | 'settings.set', input: unknown) => {
    calls.push([name, input]);
    if (hold !== undefined) await hold;
    if (name in failures) throw failures[name];
  };

  const rpc: ActionRpc = {
    attach: async sessionID => {
      await answer('attach', sessionID);
      return {};
    },
    clear: async sessionID => {
      await answer('clear', sessionID);
      return {};
    },
    saveSettings: async patch => {
      await answer('settings.set', settingsSchema.partial().parse(patch));
      settings = settingsViewSchema.parse({ ...settings, values: { ...settings.values, ...patch } });
      return settings;
    },
  };

  let view: SessionView | undefined = {
    sessionID: 'ses_a',
    availability: 'ready',
    activity: [],
    status: status({ managed: false, reason: 'backlog' }),
  };
  const source = {
    current: () => view,
    refresh: async (sessionID: string) => {
      refreshed.push(sessionID);
      if (refreshHold !== undefined) await refreshHold;
      view =
        statusAfterRefresh === undefined
          ? view
          : { sessionID, availability: 'ready', activity: [], status: statusAfterRefresh };
    },
  };

  return {
    actions: createActions(host, rpc, source),
    toasts,
    opened,
    calls,
    refreshed,
    failures,
    afterRefresh(next: RpcStatus | undefined) {
      statusAfterRefresh = next;
    },
    /** Makes RPC calls wait until the returned function runs. */
    holdCalls() {
      let release = () => {};
      hold = new Promise(resolve => {
        release = () => {
          hold = undefined;
          resolve();
        };
      });
      return release;
    },
    /** Makes status refreshes wait until the returned function runs. */
    holdRefresh() {
      let release = () => {};
      refreshHold = new Promise(resolve => {
        release = () => {
          refreshHold = undefined;
          resolve();
        };
      });
      return release;
    },
    settings: (): Settings => settings.values,
  };
}

describe('/memory clear', () => {
  it('clears after confirmation and says so', async () => {
    const t = setup();
    await t.actions.run({ kind: 'clear' });
    expect(t.calls).toEqual([['clear', 'ses_a']]);
    expect(t.toasts).toEqual([{ message: 'Memory cleared.', variant: 'success' }]);
    expect(t.refreshed).toEqual(['ses_a']);
  });

  it('does nothing when the user cancels or closes the confirmation', async () => {
    for (const confirm of [false, undefined]) {
      const t = setup({ confirm });
      await t.actions.run({ kind: 'clear' });
      expect(t.calls).toEqual([]);
      expect(t.toasts).toEqual([]);
    }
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

describe('/memory attach', () => {
  it('starts attaching once and says progress shows under the prompt', async () => {
    const t = setup();
    await t.actions.run({ kind: 'attach' });
    expect(t.calls).toEqual([['attach', 'ses_a']]);
    expect(t.toasts).toEqual([{ message: 'Attaching memory. Progress shows under the prompt.', variant: 'info' }]);
    expect(t.refreshed).toEqual(['ses_a']);
  });

  it('sends one call when the user runs it twice while the first is in flight', async () => {
    const t = setup();
    const release = t.holdCalls();
    const first = t.actions.run({ kind: 'attach' });
    await t.actions.run({ kind: 'attach' });
    release();
    await first;
    expect(t.calls).toEqual([['attach', 'ses_a']]);
    expect(t.toasts[0]).toEqual({ message: 'Attaching is already running.', variant: 'info' });
  });

  it('sends one call when the user runs it again while the status refresh after the first runs', async () => {
    const t = setup();
    const release = t.holdRefresh();
    const first = t.actions.run({ kind: 'attach' });
    // The call has answered; the refresh that would bring `status.attach` has not.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(t.refreshed).toEqual(['ses_a']);
    await t.actions.run({ kind: 'attach' });
    release();
    await first;
    expect(t.calls).toEqual([['attach', 'ses_a']]);
  });

  it('shows the typed unavailable reason as a warning', async () => {
    const t = setup();
    t.failures.attach = unavailable('Attaching arrives in a later version.');
    await t.actions.run({ kind: 'attach' });
    expect(t.toasts).toEqual([
      { message: 'Attaching is not available. Attaching arrives in a later version.', variant: 'warning' },
    ]);
  });

  it('does not report a failure when the call timed out but attaching runs', async () => {
    const t = setup();
    t.failures.attach = new Error('The operation timed out.');
    t.afterRefresh(status({ managed: false, reason: 'backlog', attach: { done: 1, total: 4 } }));
    await t.actions.run({ kind: 'attach' });
    expect(t.toasts).toEqual([]);
  });

  it('reports a failure when nothing is attaching afterwards', async () => {
    const t = setup();
    t.failures.attach = { type: 'rpc.internal', message: 'RPC call failed' };
    await t.actions.run({ kind: 'attach' });
    expect(t.toasts).toEqual([{ message: 'Could not attach memory. RPC call failed.', variant: 'error' }]);
  });
});

describe('thresholds', () => {
  it('saves a typed value, refreshes the footer status and reopens the dialog on that row', async () => {
    const t = setup({ prompt: '80k' });
    await t.actions.promptThreshold('messageTokens', 60_000);
    expect(t.calls).toEqual([['settings.set', { messageTokens: 80_000 }]]);
    expect(t.settings().messageTokens).toBe(80_000);
    expect(t.refreshed).toEqual(['ses_a']);
    expect(t.opened).toEqual([{ dialog: 'settings', focus: 'messageTokens' }]);
  });

  it('returns from a save without waiting for the status refresh, so the dialog keys stay live', async () => {
    const t = setup();
    const release = t.holdRefresh();
    const saved = await t.actions.saveSettings({ observationTokens: 60_000 }, 'ses_a');
    expect(saved.values.observationTokens).toBe(60_000);
    expect(t.refreshed).toEqual(['ses_a']);
    release();
  });

  it('warns about a value out of range and reopens the dialog without saving', async () => {
    const t = setup({ prompt: '4k' });
    await t.actions.promptThreshold('messageTokens', 60_000);
    expect(t.calls).toEqual([]);
    expect(t.toasts).toEqual([{ message: 'Enter a value from 5k to 1M, such as 60k.', variant: 'warning' }]);
    expect(t.opened).toEqual([{ dialog: 'settings', focus: 'messageTokens' }]);
  });

  it('reopens the dialog unchanged when the prompt is closed', async () => {
    const t = setup({ prompt: undefined });
    await t.actions.promptThreshold('observationTokens', 40_000);
    expect(t.calls).toEqual([]);
    expect(t.opened).toEqual([{ dialog: 'settings', focus: 'observationTokens' }]);
  });

  it("shows the server's reason when a save is refused", async () => {
    const t = setup({ prompt: '80k' });
    t.failures['settings.set'] = unavailable('Memory is off. The database did not open.');
    await t.actions.promptThreshold('messageTokens', 60_000);
    expect(t.toasts).toEqual([
      { message: 'Could not save the setting. Memory is off. The database did not open.', variant: 'error' },
    ]);
    expect(t.refreshed).toEqual([]);
  });
});

describe('/memory arguments', () => {
  it('asks for a session first where one is needed', async () => {
    for (const kind of ['view', 'attach', 'clear'] as const) {
      const t = setup({ session: undefined });
      await t.actions.run({ kind });
      expect(t.toasts).toEqual([{ message: 'Open a session first.', variant: 'warning' }]);
      expect(t.calls).toEqual([]);
    }
  });

  it('opens the settings on Home and the viewer in a session', async () => {
    const home = setup({ session: undefined });
    await home.actions.run({ kind: 'settings' });
    const session = setup();
    await session.actions.run({ kind: 'view' });
    expect(home.opened).toEqual([{ dialog: 'settings' }]);
    expect(session.opened).toEqual([{ dialog: 'view', sessionID: 'ses_a' }]);
  });

  it('names the subcommands on an unknown argument', async () => {
    const t = setup();
    await t.actions.run({ kind: 'unknown', input: 'wipe' });
    expect(t.toasts).toEqual([
      {
        message: 'Unknown argument "wipe". Use /memory, /memory view, /memory attach or /memory clear.',
        variant: 'warning',
      },
    ]);
  });
});
