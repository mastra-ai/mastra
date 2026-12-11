import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Checks the BUILT desktop bundle (`dist/gui-experimental.cjs`) the way the OpenCode desktop app
// loads it: evaluated as CommonJS with a `require` that hands out only the modules the app
// provides. Run with `node --conditions=browser`, so `solid-js` resolves to the browser build the
// window uses; no DOM is needed, because nothing here renders a component. The pattern comes from
// opencode-super-sessions (scripts/check-package.mjs and test/gui/harness.mjs).
//
// It asserts that:
// - the bundle requires no Node.js built-in and no electron, which a window turns into inert
//   placeholders, and nothing outside the app's module list;
// - the app's main process, which gives window-only modules as placeholders, can evaluate it;
// - a window's setup registers the style, the composer pill and the settings page;
// - the pill shows the counter from `status.get`, follows `status.changed` events of its session,
//   shows nothing on a server without the server part and `memory: off` for an inert one;
// - activations and failures toast once each, however many locations forward them.

const root = new URL('../../', import.meta.url);
const bundlePath = fileURLToPath(new URL('dist/gui-experimental.cjs', root));
const sdk = path.dirname(fileURLToPath(import.meta.resolve('@opencode/plugin/gui')));
// The SDK's module list is not an export; `gui()` reads the same file at build time.
const { pluginSharedModules, pluginWindowModules } = await import(
  new URL('modules.js', `file:///${sdk.replaceAll('\\', '/')}/`).href
);
const solid = await import('solid-js');

const code = await readFile(bundlePath, 'utf8');
const required = [...new Set([...code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map(match => match[2]))];

// 1. Requires.
assert.deepEqual(
  required.filter(name => isBuiltin(name) || name === 'electron'),
  [],
  'The desktop bundle requires a Node.js built-in or electron',
);
const provided = new Set([...pluginSharedModules, ...pluginWindowModules]);
assert.deepEqual(
  required.filter(name => !provided.has(name)),
  [],
  'The desktop bundle requires a module the app does not provide',
);

/** Evaluates the bundle with `require` answering from `modules`; returns its default export. */
function evaluate(modules) {
  const module = { exports: {} };
  const require = name => {
    if (modules.has(name)) return modules.get(name);
    throw new Error(`The desktop bundle requires ${name}, which the app does not provide`);
  };
  new Function('require', 'module', 'exports', code)(require, module, module.exports);
  return 'default' in module.exports ? module.exports.default : module.exports;
}

// 2. The main process: shared modules are real, with the main SDK for `@opencode/plugin/gui`,
// and window-only modules are inert placeholders.
const inert = new Proxy(function inert() {}, {
  get: (_, key) => (key === 'then' ? undefined : inert),
  apply: () => inert,
  construct: () => inert,
});
const mainModules = new Map();
for (const name of required) {
  if (pluginSharedModules.includes(name)) {
    mainModules.set(name, await import(name === '@opencode/plugin/gui' ? '@opencode/plugin/gui/main' : name));
  } else {
    mainModules.set(name, inert);
  }
}
assert.equal(typeof evaluate(mainModules).setup, 'function', 'The main process cannot read the setup');

// 3. A window: every module real.
const windowModules = new Map();
for (const name of required) {
  windowModules.set(name, await import(name === '@opencode/plugin/gui/main' ? '@opencode/plugin/gui' : name));
}
const plugin = evaluate(windowModules);

/** A rejection shaped like the host's answer on a location without the server part. */
const unavailable = () => ({ type: 'rpc.unavailable', message: 'RPC is unavailable: mastra-om' });

/** A managed session's status as the server part reports it. */
function status(sessionID, patch = {}) {
  return {
    sessionID,
    managed: true,
    phase: 'idle',
    pendingTokens: 0,
    messageThreshold: 60000,
    observationTokens: 0,
    observationThreshold: 40000,
    bufferedChunks: 0,
    models: { observer: 'anthropic/claude-haiku-5-5', reflector: 'anthropic/claude-haiku-5-5' },
    ...patch,
  };
}

/**
 * A fake `ServerRef`: a client whose RPC answers `status.get` from `statuses` (or rejects as a
 * server without the server part), and a `data` feed whose `emit` delivers an event by type, as
 * the app's event stream does. `calls` records every RPC call with its location.
 */
function createServer(id, { serverPart = true, statuses = {} } = {}) {
  const calls = [];
  const listeners = new Map();
  const call = method => async (input, options) => {
    calls.push({ method, input, location: options?.location });
    if (!serverPart) throw unavailable();
    if (method === 'status.get') return { status: statuses[input.sessionID], activity: [] };
    if (method === 'settings.get') {
      const values = { messageTokens: 60000, observationTokens: 40000 };
      return { values, defaults: values };
    }
    throw new Error(`The fake server has no ${method}`);
  };
  const client = {
    plugin: { list: async () => ({ data: serverPart ? [{ id: 'mastra-om' }] : [{ id: 'other' }] }) },
    rpc: definition => Object.fromEntries(Object.keys(definition.methods).map(method => [method, call(method)])),
  };
  const data = {
    on(type, handler) {
      const set = listeners.get(type) ?? new Set();
      listeners.set(type, set);
      set.add(handler);
      return () => set.delete(handler);
    },
    emit(type, eventData) {
      for (const handler of listeners.get(type) ?? []) handler({ type, data: eventData });
    },
    listeners: type => listeners.get(type)?.size ?? 0,
  };
  return {
    id,
    name: id,
    url: 'http://127.0.0.1:4096',
    client,
    data,
    local: true,
    builtin: true,
    compatible: true,
    connected: true,
    calls,
  };
}

/** A routed session on a server, as `ctx.sessions.current()` returns it. */
function session(server, id, directory = '/repo') {
  return { key: `${server.id}\n${id}`, id, tab: 'tab', server, pending: false, location: { directory }, directory };
}

/** Runs the window setup with a fake context; returns what it registered and a way to route. */
function start(server, routed) {
  const added = [];
  const toasts = [];
  const [current, setCurrent] = solid.createSignal(routed);
  const abort = new AbortController();
  const ctx = {
    id: 'mastra-om',
    options: {},
    signal: abort.signal,
    client: server.client,
    add(registry, item) {
      const entry = { registry: registry.id, item };
      added.push(entry);
      return () => added.splice(added.indexOf(entry), 1);
    },
    sessions: { current, list: () => (current() ? [current()] : []) },
    toast: {
      show(toast) {
        toasts.push(toast);
        return { dismiss() {} };
      },
    },
    dialogs: { confirm: async () => false },
    servers: { list: () => [server.id], get: id => (id === server.id ? server : undefined) },
    t: key => key,
    plural: key => key,
  };
  const dispose = solid.createRoot(dispose => {
    const cleanup = plugin.setup(ctx);
    if (typeof cleanup === 'function') solid.onCleanup(cleanup);
    return dispose;
  });
  const items = registry =>
    added
      .filter(entry => entry.registry === registry)
      .map(entry => (typeof entry.item === 'function' ? entry.item() : entry.item))
      .filter(Boolean);
  const pill = () => items('composer-pill')[0];
  return {
    items,
    toasts,
    show: shown => pill().show({ session: shown, screen: {} }),
    route: setCurrent,
    dispose() {
      abort.abort();
      dispose();
    },
  };
}

/** Polls `read` until it returns something truthy, failing after 5 seconds. */
async function until(read, what) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// A server with the server part and one session that is observing.
{
  const server = createServer('sidecar', {
    statuses: { ses_a: status('ses_a', { phase: 'observing', pendingTokens: 12345, observationTokens: 8000 }) },
  });
  const routed = session(server, 'ses_a', '/repo/worktree');
  const gui = start(server, routed);

  assert.equal(gui.items('style').length, 1, 'One stylesheet');
  assert.match(gui.items('style')[0], /\.mastra-om-menu/);
  assert.deepEqual(
    gui.items('composer-pill').map(pill => pill.id),
    ['memory'],
  );
  assert.equal(typeof gui.items('composer-pill')[0].menu, 'function', 'The pill opens a menu of its own');
  assert.deepEqual(
    gui.items('settings-page').map(page => page.id),
    ['mastra-om'],
  );
  assert.equal(gui.items('slot').length, 0, 'No header slot: the pill shows everything');

  // Hidden until `status.get` answers, then the TUI footer's counter.
  assert.equal(gui.show(routed), undefined);
  const view = await until(() => gui.show(routed), 'the pill');
  assert.equal(view.label, '20.3/100k 20% observing');
  assert.equal(view.icon, 'outline-brain');
  assert.deepEqual(server.calls[0], {
    method: 'status.get',
    input: { sessionID: 'ses_a' },
    location: { directory: '/repo/worktree' },
  });

  // Events of another session leave the pill alone; its own session's event updates it.
  server.data.emit('rpc.mastra-om.status.changed', { status: status('ses_b', { phase: 'reflecting' }) });
  assert.equal(gui.show(routed).label, '20.3/100k 20% observing');
  server.data.emit('rpc.mastra-om.status.changed', {
    status: status('ses_a', { pendingTokens: 90000, observationTokens: 5000 }),
  });
  assert.equal(gui.show(routed).label, '95/100k 95%');
  assert.equal(gui.show(routed).tone, 'warning');
  // A malformed event from another plugin version is skipped.
  server.data.emit('rpc.mastra-om.status.changed', { status: { sessionID: 'ses_a' } });
  assert.equal(gui.show(routed).label, '95/100k 95%');

  // The pill sits only above the routed session's composer.
  assert.equal(gui.show(session(server, 'ses_other')), undefined);

  // Every location forwards the same activity event; it toasts once. Reflections and sessions
  // not open in a tab do not toast.
  const activation = { sessionID: 'ses_a', at: 1000, kind: 'activation', text: 'Activated 2 observations' };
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
  assert.deepEqual(gui.toasts, [
    { title: 'Memory', description: 'Activated 2 observations', variant: 'default' },
    {
      title: 'Memory',
      description: 'Reflector timed out. To use another model, set agents.reflector.model in opencode.json.',
      variant: 'error',
    },
  ]);
  assert.equal(gui.show(routed).tone, 'danger', 'The pill shows the failure');

  gui.dispose();
  assert.equal(server.data.listeners('rpc.mastra-om.status.changed'), 0, 'Unloading removes the listeners');
}

// A remote server without the server part: no pill, as the TUI shows no footer, and no error.
{
  const server = createServer('remote', { serverPart: false });
  const routed = session(server, 'ses_r');
  const gui = start(server, routed);
  await until(() => server.calls.length > 0, 'the status call');
  await sleep(50);
  assert.equal(gui.show(routed), undefined);
  assert.deepEqual(gui.toasts, []);
  gui.dispose();
}

// A server part that runs inert after an internal failure.
{
  const server = createServer('sidecar', {
    statuses: {
      ses_e: status('ses_e', {
        managed: false,
        reason: 'error',
        lastError: { message: 'The memory database did not open', at: 1 },
      }),
    },
  });
  const routed = session(server, 'ses_e');
  const gui = start(server, routed);
  const view = await until(() => gui.show(routed), 'the off pill');
  assert.equal(view.label, 'memory: off (error)');
  gui.dispose();
}

console.log('desktop bundle check passed');
