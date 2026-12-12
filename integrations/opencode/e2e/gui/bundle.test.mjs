// @vitest-environment jsdom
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

let gui;
afterEach(() => gui?.dispose());

const idle = (sessionID = 'ses_a') => ({ 'status.get': () => ({ status: status(sessionID), activity: [] }) });

describe('desktop bundle', () => {
  it('requires only modules the app provides, and no Node built-in or electron', () => {
    const provided = new Set([...pluginSharedModules, ...pluginWindowModules]);
    expect(bundleRequires.filter(name => isBuiltin(name) || name === 'electron' || !provided.has(name))).toEqual([]);
  });

  it('loads in the main process, which gives window-only modules as placeholders', async () => {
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
});

describe('memory pill', () => {
  it("shows the TUI footer's counter and follows its own session's events", async () => {
    const server = createServer({
      handlers: {
        'status.get': () => ({ status: status('ses_a', { phase: 'observing', pendingTokens: 12345 }), activity: [] }),
      },
    });
    gui = startGui({ routed: session(server, 'ses_a', '/repo/wt') });
    expect(await until(() => gui.show(), 'the pill')).toMatchObject({ label: '12.3k/60k observing' });
    expect(server.calls[0].location).toEqual({ directory: '/repo/wt' });

    server.data.emit('rpc.mastra-om.status.changed', { status: status('ses_b', { phase: 'reflecting' }) });
    expect(gui.show().label).toBe('12.3k/60k observing');
    server.data.emit('rpc.mastra-om.status.changed', { status: status('ses_a', { pendingTokens: 55000 }) });
    expect(gui.show()).toMatchObject({ label: '55k/60k', tone: 'warning' });
    expect(gui.show(session(server, 'ses_other'))).toBeUndefined();
  });

  it('keeps following events after the server restarts with a new feed, and refetches on reconnect', async () => {
    let answer = status('ses_a', { pendingTokens: 1000, observationTokens: 0 });
    const server = createServer({ handlers: { 'status.get': () => ({ status: answer, activity: [] }) } });
    gui = startGui({ routed: session(server, 'ses_a') });
    await until(() => gui.show()?.label === '1k/60k', 'the first answer');

    const old = server.data;
    server.replaceFeed();
    expect(old.listeners('rpc.mastra-om.status.changed')).toBe(0);
    answer = status('ses_a', { pendingTokens: 50000, observationTokens: 0 });
    server.data.emit('server.connected', { stream: 'new' });
    await until(() => gui.show()?.label === '50k/60k', 'the refetched answer');
    server.data.emit('rpc.mastra-om.status.changed', { status: status('ses_a', { pendingTokens: 70000 }) });
    expect(gui.show().label).toBe('70k/60k');
  });

  it('toasts each activation and failure once, for sessions open in a tab on any server', async () => {
    const own = createServer({ handlers: idle() });
    const remote = createServer({ id: 'http://remote', builtin: false });
    const routed = session(own, 'ses_a');
    gui = startGui({ servers: [own, remote], routed, open: [routed, session(remote, 'ses_r')] });
    await until(() => gui.show(), 'the pill');

    const activation = { sessionID: 'ses_a', at: 1000, kind: 'activation', text: 'Activated 2 observations' };
    own.data.emit('rpc.mastra-om.activity', activation);
    own.data.emit('rpc.mastra-om.activity', { ...activation });
    own.data.emit('rpc.mastra-om.activity', { ...activation, kind: 'reflection' });
    own.data.emit('rpc.mastra-om.activity', { ...activation, sessionID: 'ses_closed' });
    own.data.emit('rpc.mastra-om.activity', {
      sessionID: 'ses_a',
      at: 1002,
      kind: 'failure',
      text: 'Timed out',
      role: 'reflector',
    });
    remote.data.emit('rpc.mastra-om.activity', { sessionID: 'ses_r', at: 5, kind: 'activation', text: 'Activated' });
    expect(gui.toasts).toEqual([
      { title: 'Memory', description: 'Activated 2 observations', variant: 'default' },
      {
        title: 'Memory',
        description: 'Timed out. To use another model, set agents.mastra-reflector.model in opencode.json.',
        variant: 'error',
      },
      { title: 'Memory', description: 'Activated', variant: 'default' },
    ]);
    expect(gui.show().tone).toBe('danger');
  });

  it('shows nothing on a server without the server part, while the menu explains', async () => {
    const server = createServer({ id: 'http://remote', builtin: false, serverPart: false });
    gui = startGui({ routed: session(server, 'ses_r') });
    const menu = gui.openMenu();
    await until(() => menu.container.textContent.includes('Memory is not installed for this project.'), 'the answer');
    expect(gui.show()).toBeUndefined();
  });
});
