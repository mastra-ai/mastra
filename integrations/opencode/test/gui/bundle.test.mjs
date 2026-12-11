import { isBuiltin } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bundleRequires,
  createServer,
  evaluate,
  pluginSharedModules,
  pluginWindowModules,
  session,
  startGui,
  status,
  until,
} from './harness.mjs';

// The built desktop bundle as the app loads it: what it requires, whether the main process can
// read it, what setup registers, and what the pill shows as the server part reports and the
// app's event feed changes.

let gui;
afterEach(() => gui?.dispose());

describe('desktop bundle', () => {
  it('requires only modules the app provides, and no Node built-in or electron', () => {
    expect(bundleRequires.filter(name => isBuiltin(name) || name === 'electron')).toEqual([]);
    const provided = new Set([...pluginSharedModules, ...pluginWindowModules]);
    expect(bundleRequires.filter(name => !provided.has(name))).toEqual([]);
  });

  it('loads in the main process, which gives window-only modules as placeholders', async () => {
    // Main maps `@opencode/plugin/gui` to its own SDK and turns window modules into inert stubs.
    const inert = new Proxy(function inert() {}, {
      get: (_, key) => (key === 'then' ? undefined : inert),
      apply: () => inert,
      construct: () => inert,
    });
    const modules = new Map();
    for (const name of bundleRequires) {
      if (!pluginSharedModules.includes(name)) modules.set(name, inert);
      else modules.set(name, await import(name === '@opencode/plugin/gui' ? '@opencode/plugin/gui/main' : name));
    }
    expect(typeof evaluate(modules).setup).toBe('function');
  });

  it('registers one stylesheet, the memory pill and the settings page, and no header slot', () => {
    const server = createServer({ handlers: { 'status.get': () => ({ status: status('ses_a'), activity: [] }) } });
    gui = startGui({ routed: session(server, 'ses_a') });
    expect(gui.items('style')).toHaveLength(1);
    expect(gui.items('style')[0]).toContain('.mastra-om-menu');
    expect(gui.items('composer-pill').map(pill => pill.id)).toEqual(['memory']);
    expect(gui.items('settings-page').map(page => page.id)).toEqual(['mastra-om']);
    expect(gui.items('slot')).toEqual([]);
  });
});

describe('memory pill', () => {
  it("shows the TUI footer's counter and follows its own session's events", async () => {
    const server = createServer({
      handlers: {
        'status.get': () => ({
          status: status('ses_a', { phase: 'observing', pendingTokens: 12345, observationTokens: 8000 }),
          activity: [],
        }),
      },
    });
    const routed = session(server, 'ses_a', '/repo/worktree');
    gui = startGui({ routed });

    expect(gui.show()).toBeUndefined();
    const view = await until(() => gui.show(), 'the pill');
    expect(view).toMatchObject({ label: '20.3/100k 20% observing', icon: 'outline-brain' });
    expect(server.calls[0]).toEqual({
      method: 'status.get',
      input: { sessionID: 'ses_a' },
      location: { directory: '/repo/worktree' },
    });

    server.data.emit('rpc.mastra-om.status.changed', { status: status('ses_b', { phase: 'reflecting' }) });
    expect(gui.show().label).toBe('20.3/100k 20% observing');
    server.data.emit('rpc.mastra-om.status.changed', {
      status: status('ses_a', { pendingTokens: 90000, observationTokens: 5000 }),
    });
    expect(gui.show()).toMatchObject({ label: '95/100k 95%', tone: 'warning' });
    // A malformed event from another plugin version is skipped.
    server.data.emitRaw('rpc.mastra-om.status.changed', { status: { sessionID: 'ses_a' } });
    expect(gui.show().label).toBe('95/100k 95%');
    // A newer server part's unknown phase and extra keys still update the pill.
    server.data.emitRaw('rpc.mastra-om.status.changed', {
      status: { ...status('ses_a', { pendingTokens: 1000, observationTokens: 0 }), phase: 'compacting', extra: 1 },
    });
    expect(gui.show().label).toBe('1/100k 1%');
    // Only the routed session's composer gets the pill.
    expect(gui.show(session(server, 'ses_other'))).toBeUndefined();
  });

  it('keeps following events after the server restarts with a new feed, and refetches on reconnect', async () => {
    let answer = status('ses_a', { pendingTokens: 1000, observationTokens: 0 });
    const server = createServer({ handlers: { 'status.get': () => ({ status: answer, activity: [] }) } });
    gui = startGui({ routed: session(server, 'ses_a') });
    await until(() => gui.show()?.label === '1/100k 1%', 'the first answer');

    const old = server.data;
    server.replaceFeed();
    expect(old.listeners('rpc.mastra-om.status.changed')).toBe(0);
    expect(server.data.listeners('rpc.mastra-om.status.changed')).toBe(1);

    // Changed while the stream was down; the new feed's first event is `server.connected`.
    answer = status('ses_a', { pendingTokens: 50000, observationTokens: 0 });
    const fetched = server.calls.length;
    server.data.emit('server.connected', { stream: 'new' });
    await until(() => gui.show()?.label === '50/100k 50%', 'the refetched answer');
    expect(server.calls.length).toBe(fetched + 1);

    server.data.emit('rpc.mastra-om.status.changed', { status: status('ses_a', { pendingTokens: 70000 }) });
    expect(gui.show().label).toBe('78/100k 78%');
  });

  it('toasts each activation and failure once, for sessions open in a tab', async () => {
    const server = createServer({ handlers: { 'status.get': () => ({ status: status('ses_a'), activity: [] }) } });
    gui = startGui({ routed: session(server, 'ses_a') });
    await until(() => gui.show(), 'the pill');

    const activation = { sessionID: 'ses_a', at: 1000, kind: 'activation', text: 'Activated 2 observations' };
    // Every location that loaded the server part forwards the same event.
    server.data.emit('rpc.mastra-om.activity', activation);
    server.data.emit('rpc.mastra-om.activity', { ...activation });
    server.data.emit('rpc.mastra-om.activity', { sessionID: 'ses_a', at: 1001, kind: 'reflection', text: 'Reflected' });
    server.data.emit('rpc.mastra-om.activity', { ...activation, sessionID: 'ses_closed' });
    server.data.emit('rpc.mastra-om.activity', {
      sessionID: 'ses_a',
      at: 1002,
      kind: 'failure',
      text: 'Reflector timed out',
      role: 'reflector',
    });
    expect(gui.toasts).toEqual([
      { title: 'Memory', description: 'Activated 2 observations', variant: 'default' },
      {
        title: 'Memory',
        description: 'Reflector timed out. To use another model, set agents.reflector.model in opencode.json.',
        variant: 'error',
      },
    ]);
    expect(gui.show().tone).toBe('danger');
  });

  it('toasts for a tab on another server whose session was never routed', async () => {
    const own = createServer({ handlers: { 'status.get': () => ({ status: status('ses_a'), activity: [] }) } });
    const remote = createServer({ id: 'http://remote', builtin: false });
    const routed = session(own, 'ses_a');
    gui = startGui({ servers: [own, remote], routed, open: [routed, session(remote, 'ses_r')] });

    remote.data.emit('rpc.mastra-om.activity', { sessionID: 'ses_r', at: 5, kind: 'activation', text: 'Activated' });
    expect(gui.toasts).toEqual([{ title: 'Memory', description: 'Activated', variant: 'default' }]);
  });

  it('shows nothing on a server without the server part, while the menu explains', async () => {
    const server = createServer({ id: 'http://remote', builtin: false, serverPart: false });
    const routed = session(server, 'ses_r');
    gui = startGui({ routed });
    // The fetch has answered once the menu no longer says it is loading.
    const menu = gui.openMenu();
    await until(
      () => menu.container.textContent.includes('Memory is not installed for this project.'),
      'the unavailable state',
    );
    expect(gui.show()).toBeUndefined();
    expect(gui.toasts).toEqual([]);
  });

  it('says memory is off on an inert server part', async () => {
    const server = createServer({
      handlers: {
        'status.get': () => ({
          status: status('ses_e', {
            managed: false,
            reason: 'error',
            lastError: { message: 'The memory database did not open', at: 1 },
          }),
          activity: [],
        }),
      },
    });
    gui = startGui({ routed: session(server, 'ses_e') });
    expect((await until(() => gui.show(), 'the off pill')).label).toBe('memory: off (error, see the menu)');
  });

  it('removes its listeners when the window unloads the plugin', async () => {
    const server = createServer({ handlers: { 'status.get': () => ({ status: status('ses_a'), activity: [] }) } });
    gui = startGui({ routed: session(server, 'ses_a') });
    await until(() => gui.show(), 'the pill');
    gui.dispose();
    gui = undefined;
    for (const type of ['rpc.mastra-om.status.changed', 'rpc.mastra-om.activity', 'server.connected']) {
      expect(server.data.listeners(type)).toBe(0);
    }
  });
});
