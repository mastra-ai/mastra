import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { status as fixture } from '../../src/__tests__/__fixtures__/status.ts';
import { button, find, packageDir, startApp, textsOf } from './harness.mjs';

// The attach guard, late status answers and the texts are tested in src/ui.

const models = { observer: 'anthropic/claude-haiku-5-5', reflector: '' };
const status = (sessionID, patch) =>
  fixture({ pendingTokens: 12_300, observationTokens: 8_000, models, ...patch }, sessionID);

let app;
afterEach(() => {
  app?.dispose();
  app = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const REMOTE = 'http://remote:4096';
const session = (id = 'ses_a', serverId = 'local', directory = '/repo') => ({ id, serverId, directory });
const answers = (patch, activity = [], id = 'ses_a') => ({
  'status.get': () => ({ status: status(id, patch), activity }),
});

/** Starts with one local session and waits for its pill. */
async function start(handlers, options = {}) {
  app = startApp({ servers: { local: { ...answers(), ...handlers } }, routed: session(), ...options });
  await vi.waitUntil(() => app.pill());
  return app;
}

it('bundles only its own schema-free modules', async () => {
  const { build } = await import('vite');
  const reached = [];
  await build({
    root: packageDir,
    configFile: path.join(packageDir, 'vite.config.ts'),
    logLevel: 'silent',
    build: { write: false },
    plugins: [
      {
        name: 'collect-modules',
        // Before tree shaking, so a schema module that happens to be dropped today counts too.
        generateBundle() {
          for (const id of this.getModuleIds()) reached.push(path.relative(packageDir, id).replaceAll('\\', '/'));
        },
      },
    ],
  });
  expect(reached).toContain('src/ui/status-source.ts');
  const own = /^src\/(gui|ui)\/|^src\/(agent-ids|constants|texts)\.ts$/;
  expect(reached.filter(id => !own.test(id)).sort()).toEqual(['@opencode/plugin', '@opencode/ui']);
});

it('logs a failed setup instead of throwing into the app', () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  app = startApp({ servers: { local: null }, routed: session(), broken: ['Sessions'] });
  expect(logged).toHaveBeenCalledOnce();
});

describe('memory pill', () => {
  it("asks the session's own server and directory, and follows only its events", async () => {
    app = startApp({
      servers: { local: answers(), [REMOTE]: answers({ phase: 'observing' }, [], 'ses_r') },
      routed: session('ses_r', REMOTE, '/srv/app'),
    });
    await vi.waitUntil(() => app.pill());
    expect(app.pill()).toMatchObject({ label: '12.3k/60k observing' });
    expect(app.calls).toEqual([
      { method: 'status.get', input: { sessionID: 'ses_r' }, server: REMOTE, directory: '/srv/app' },
    ]);
    app.emit('local', 'status.changed', { status: status('ses_r', { pendingTokens: 1000 }) });
    app.emit(REMOTE, 'status.changed', { status: status('ses_b', { pendingTokens: 1000 }) });
    expect(app.pill().label).toBe('12.3k/60k observing');
    app.emit(REMOTE, 'status.changed', { status: status('ses_r', { pendingTokens: 55000 }) });
    expect(app.pill()).toMatchObject({ label: '55k/60k', tone: 'warning' });
    expect(app.pill('ses_other')).toBeUndefined();
  });

  it.each([
    [{ messageThreshold: undefined }, 'memory', 'Memory'],
    [{ managed: false, reason: 'backlog', attach: { done: 0, total: 9 } }, 'attaching 0/9', 'Memory: attaching 0/9'],
  ])('names itself once to a screen reader for %o', async (patch, label, title) => {
    await start(answers(patch));
    expect(app.pill()).toMatchObject({ label, title });
  });

  it('follows the session in front, and refetches after a reconnect and every minute', async () => {
    vi.useFakeTimers();
    let pendingTokens = 1000;
    const handlers = {
      'status.get': ({ sessionID }) => ({ status: status(sessionID, { pendingTokens }), activity: [] }),
    };
    app = startApp({ servers: { local: handlers }, routed: session() });
    const shows = async (label, ms = 0) => {
      await vi.advanceTimersByTimeAsync(ms);
      expect(app.pill()?.label).toBe(label);
    };
    await shows('1k/60k');
    pendingTokens = 2000;
    app.reconnect();
    await shows('2k/60k');
    pendingTokens = 3000;
    await shows('3k/60k', 60_000);
    pendingTokens = 4000;
    app.routeTo(session('ses_b', 'local', '/other'));
    expect(app.pill()).toBeUndefined();
    await shows('4k/60k');
    expect(app.calls.at(-1)).toMatchObject({ input: { sessionID: 'ses_b' }, directory: '/other' });
  });

  it('toasts each activation and failure once, for sessions open in a tab on any server', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await start(
      {},
      {
        servers: { local: answers(), [REMOTE]: answers() },
        tabs: [session(), session('ses_r', REMOTE)],
      },
    );
    const activation = { sessionID: 'ses_a', at: 1000, kind: 'activation', text: 'Activated 2 observations' };
    app.emit('local', 'activity', activation);
    app.emit('local', 'activity', activation);
    app.emit('local', 'activity', { ...activation, kind: 'reflection' });
    app.emit('local', 'activity', { ...activation, sessionID: 'ses_closed' });
    app.emit(REMOTE, 'activity', { ...activation, sessionID: 'ses_r', text: 'Activated' });
    const activations = [
      ['Info', 'Memory', 'Activated 2 observations'],
      ['Info', 'Memory', 'Activated'],
    ];
    expect(app.toasts).toEqual(activations);

    const failure = { ...activation, kind: 'failure', text: 'HTTP 400 and much more', role: 'reflector' };
    app.emit('local', 'activity', failure);
    app.emit(REMOTE, 'activity', { ...failure, sessionID: 'ses_r' });
    const description = "Memory could not shorten its observations. The session's memory menu has the details.";
    expect(app.toasts.slice(2)).toEqual([
      { title: 'Title of ses_a', description, variant: 'error' },
      {
        title: 'Title of ses_r',
        description,
        variant: 'error',
        actions: [{ label: 'Open session', run: expect.any(Function) }],
      },
    ]);
    expect(app.pill().tone).toBe('danger');
    app.toasts[3].actions[0].run();
    expect(app.focused).toEqual(['tab-ses_r']);
    // The app keeps an error toast open; it must not stay over the Send button.
    vi.advanceTimersByTime(10_000);
    expect(app.toasts).toEqual(activations);
  });
});

describe('memory menu', () => {
  it('shows the status, models and newest activity first, with ages that move', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    await start(
      answers({ phase: 'observing', lastError: { message: 'The Observer failed.', at: now } }, [
        { at: now - 120_000, kind: 'observation', text: 'Observed 14 messages' },
        { at: now, kind: 'failure', text: 'Reflector timed out', role: 'reflector' },
      ]),
    );
    expect(textsOf(app.menu())).toEqual([
      'Memory',
      'Memory is on. Messages 12.3k of 60k, observations 8k of 40k.',
      'The Observer is writing observations. Requests wait until it finishes.',
      'The Observer failed.',
      'Observer',
      'anthropic/claude-haiku-5-5',
      'Reflector',
      'not used yet',
      'Set agents.mastra-observer.model and agents.mastra-reflector.model in opencode.json to change them.',
      'Recent activity',
      'now',
      'Reflector timed out',
      'To use another model, set agents.mastra-reflector.model in opencode.json.',
      '2m',
      'Observed 14 messages',
      'View',
      'Settings',
      'Clear',
    ]);
    vi.setSystemTime(now + 60_000);
    expect(textsOf(app.menu())).toContain('3m');

    // The newest activity already says it, until something else happens.
    app.emit('local', 'status.changed', {
      status: status('ses_a', { lastError: { message: 'timed out', at: now - 1 } }),
    });
    expect(textsOf(app.menu())).not.toContain('timed out');
    app.emit('local', 'activity', {
      sessionID: 'ses_a',
      at: now + 1,
      kind: 'observation',
      text: 'Observed 2 messages',
    });
    expect(textsOf(app.menu())).toContain('timed out');
  });

  it('shows a long word of an error as it is, for a clean copy', async () => {
    const message = `No answer from https://example.com/${'x'.repeat(40)}`;
    await start(answers({ lastError: { message, at: 1 } }));
    expect(textsOf(app.menu())).toContain(message);
    expect(find(app.menu(), node => node.type === 'markdown').props.color).toBe('status-danger');
  });

  it('clears memory only after the user confirms', async () => {
    await start({ clear: () => ({}) });
    button(app.menu(), 'Clear').props.onPress();
    await vi.waitUntil(() => app.confirms.length === 1);
    expect(app.confirms[0]).toMatchObject({ title: 'Clear memory?', confirmLabel: 'Clear', destructive: true });

    app.replies.push(true);
    button(app.menu(), 'Clear').props.onPress();
    await vi.waitUntil(() => app.toasts.length > 0);
    expect(app.toasts).toEqual([['Success', 'Memory cleared']]);
    expect(app.calls.filter(call => call.method === 'clear')).toEqual([
      { method: 'clear', input: { sessionID: 'ses_a' }, server: 'local', directory: '/repo' },
    ]);
  });

  it("offers attach in place of clear for a backlog session, and shows the server's refusal", async () => {
    await start({
      ...answers({ managed: false, reason: 'backlog' }),
      attach: () => {
        throw { type: 'unavailable', message: 'unavailable', data: { reason: 'Memory is off.' } };
      },
    });
    expect(button(app.menu(), 'Clear')).toBeUndefined();
    button(app.menu(), 'Attach').props.onPress();
    // One call at a time: the button leaves until this one settles.
    expect(button(app.menu(), 'Attach')).toBeUndefined();
    await vi.waitUntil(() => app.toasts.length > 0);
    expect(app.toasts).toEqual([['Info', 'Attaching is not available', 'Memory is off.']]);
    expect(button(app.menu(), 'Attach')).toBeDefined();
  });
});

describe('observations dialog', () => {
  const record = (patch = {}) => ({ sessionID: 'ses_a', observationTokens: 4200, generation: 1, ...patch });

  it('lists the observations, with the current task and suggested response collapsed', async () => {
    await start({
      'observations.get': () =>
        record({
          observations: 'Date: Dec 11, 2026\n* 🔴 (14:33) User wants the GUI pill\n  * -> asked for one row',
          currentTask: 'Write the desktop part',
          suggestedResponse: 'Ask for review',
        }),
    });
    button(app.menu(), 'View').props.onPress();
    expect(find(app.dialog(), node => node.type === 'loader')).toBeDefined();
    await vi.waitUntil(() => textsOf(app.dialog()).length > 1);
    const listed = [
      'Memory observations',
      '4.2k tokens, reflected 1x',
      'Dec 11, 2026',
      '14:33',
      'User wants the GUI pill',
      '-',
      'asked for one row',
      'Current task and suggested response',
    ];
    expect(textsOf(app.dialog())).toEqual(listed);
    expect(find(app.dialog(), node => node.props.fill === 'status-danger')).toBeDefined();
    const more = state => find(app.dialog(), node => node.props.label?.endsWith(`, ${state}`));
    more('collapsed').props.onPress();
    expect(more('expanded')).toBeDefined();
    expect(textsOf(app.dialog())).toEqual([
      ...listed,
      'Current task',
      'Write the desktop part',
      'Suggested response',
      'Ask for review',
    ]);
  });

  it('says so when nothing was observed or the call failed, and drops the answer of an earlier opening', async () => {
    const pending = [];
    await start({ 'observations.get': () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
    const open = () => button(app.menu(), 'View').props.onPress();
    open();
    open();
    await vi.waitUntil(() => pending.length === 2);
    pending[1].resolve(record());
    await vi.waitUntil(() => textsOf(app.dialog()).includes('Nothing observed yet.'));
    open();
    await vi.waitUntil(() => pending.length === 3);
    pending[0].resolve(record({ observations: '* Late' }));
    // The answer passes through promises only, so it has landed by the next task.
    await new Promise(resolve => setTimeout(resolve));
    expect(textsOf(app.dialog())).toEqual(['Memory observations']);
    pending[2].reject({ type: 'rpc.internal', message: 'RPC call failed' });
    await vi.waitUntil(() => textsOf(app.dialog()).includes('Could not load the observations.'));
  });
});

describe('settings page', () => {
  const defaults = { messageTokens: 0.15, observationTokens: 40000 };
  const row = title => find(app.settings(), node => node.type === 'settingsRow' && node.props.title === title);
  const field = title => find(row(title), node => node.type === 'field').props;
  const MESSAGES = 'Messages before observation';
  const reads = () => app.calls.filter(call => call.method === 'settings.get').length;

  it('loads the thresholds when opened, checks and saves one, and refreshes the pill', async () => {
    let values = defaults;
    await start({
      'status.get': () => ({ status: status('ses_a', { messageThreshold: values.messageTokens }), activity: [] }),
      // As an older server answers: no `overridden`.
      'settings.get': () => ({ values, defaults }),
      'settings.set': input => {
        values = { ...values, ...input };
        return { values, defaults, overridden: Object.keys(input) };
      },
    });
    button(app.menu(), 'Settings').props.onPress();
    expect(app.settingsOpened).toEqual(['memory']);
    app.openSettings();
    await vi.waitUntil(() => row(MESSAGES));
    expect(field('Observations before reflection').editor.Text()).toBe('40000');
    // A share of the window shows as the default.
    expect(field(MESSAGES).editor.Text()).toBe('');

    field(MESSAGES).editor.SetText('60');
    field(MESSAGES).onSubmit({});
    expect(field(MESSAGES).invalid).toBe(true);
    field(MESSAGES).editor.SetText('30000');
    expect(field(MESSAGES).invalid).toBe(false);
    button(row(MESSAGES), 'Save').props.onPress();
    await vi.waitUntil(() => textsOf(row(MESSAGES)).includes('Changed here'));
    expect(app.calls.filter(call => call.method.startsWith('settings.'))).toEqual([
      { method: 'settings.get', input: {}, server: 'local', directory: undefined },
      { method: 'settings.set', input: { messageTokens: 30000 }, server: 'local', directory: undefined },
    ]);
    // An idle session sends no event; the save fetches its status again.
    await vi.waitUntil(() => app.pill().label === '12.3k/30k');
  });

  it('loads once per opening, so it retries, shows what was saved elsewhere, and keeps what is typed', async () => {
    vi.useFakeTimers();
    let answer = () => {
      throw { type: 'rpc.internal', message: 'RPC call failed' };
    };
    const refuse = () => {
      throw { type: 'unavailable', message: 'unavailable', data: { reason: 'Memory is off.' } };
    };
    app = startApp({
      servers: { local: { ...answers(), 'settings.get': () => answer(), 'settings.set': refuse } },
      routed: session(),
    });
    // The app tells the page nothing when it opens; it only draws it, also while it loads.
    const open = async () => {
      app.openSettings();
      app.settings();
      app.settings();
      await vi.advanceTimersByTimeAsync(1_000);
    };
    const close = async () => {
      app.closeSettings();
      await vi.advanceTimersByTimeAsync(1_000);
    };
    await open();
    expect(textsOf(app.settings())).toContain('Could not load the settings.');
    app.settings();
    expect(reads()).toBe(1);

    await close();
    answer = () => ({ values: defaults, defaults });
    await open();
    field(MESSAGES).editor.SetText('70000');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(field(MESSAGES).editor.Text()).toBe('70000');
    expect(reads()).toBe(2);

    // An error of the last visit is gone, also in the field whose text the load does not change.
    field('Observations before reflection').onSubmit({});
    await vi.advanceTimersByTimeAsync(0);
    expect(field('Observations before reflection').invalid).toBe(true);
    await close();
    answer = () => ({ values: { ...defaults, messageTokens: 25_000 }, defaults, overridden: ['messageTokens'] });
    await open();
    expect(field(MESSAGES).editor.Text()).toBe('25000');
    expect(field('Observations before reflection').invalid).toBe(false);
    expect(reads()).toBe(3);

    // Closed again before the page first looks whether it still is open.
    await close();
    app.openSettings();
    app.settings();
    await vi.advanceTimersByTimeAsync(100);
    await close();
    answer = () => ({ values: { ...defaults, messageTokens: 26_000 }, defaults });
    await open();
    expect(field(MESSAGES).editor.Text()).toBe('26000');
    expect(reads()).toBe(5);
  });

  it('loads again when the user retries a failed load', async () => {
    let answer = () => {
      throw { type: 'rpc.internal', message: 'RPC call failed' };
    };
    await start({ 'settings.get': () => answer() });
    app.openSettings();
    await vi.waitUntil(() => button(app.settings(), 'Try again'));
    answer = () => ({ values: defaults, defaults });
    const before = reads();
    button(app.settings(), 'Try again').props.onPress();
    expect(find(app.settings(), node => node.type === 'loader')).toBeDefined();
    await vi.waitUntil(() => row(MESSAGES));
    expect(reads()).toBe(before + 1);
  });

  it("says memory is not installed on this computer's server after waiting for a cold one", async () => {
    vi.useFakeTimers();
    app = startApp({ servers: { local: null }, routed: session() });
    app.openSettings();
    app.settings();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(find(app.settings(), node => node.type === 'loader')).toBeDefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(textsOf(app.settings()).join(' ')).toContain("Memory is not installed on this computer's server.");
  });

  // The app runs a copy fetched from a remote server while its session is in front.
  it('works in a copy confined to a remote server, and says that settings are out of reach there', async () => {
    app = startApp({
      servers: { local: answers(), [REMOTE]: answers() },
      routed: session('ses_a', REMOTE),
      confined: REMOTE,
    });
    await vi.waitUntil(() => app.pill());
    app.emit(REMOTE, 'status.changed', { status: status('ses_a', { phase: 'reflecting' }) });
    expect(app.pill().label).toBe('12.3k/60k reflecting');
    expect(button(app.menu(), 'Settings')).toBeUndefined();
    app.openSettings();
    expect(textsOf(app.settings())[1]).toContain('while a session on another server is in front');
    expect(app.calls.every(call => call.server === REMOTE)).toBe(true);
  });
});
