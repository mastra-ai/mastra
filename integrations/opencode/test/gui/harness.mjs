import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as plugin from '@opencode/plugin/gui';
import * as rpcModule from '@opencode/plugin/rpc';
import * as solid from 'solid-js';
import * as web from 'solid-js/web';
import { MastraOm } from '../../src/rpc.ts';

// Runs the BUILT desktop bundle (`dist/gui-experimental.cjs`) the way the OpenCode desktop window
// loads it: evaluated as CommonJS with a `require` that hands out only the modules the app
// provides, then `setup(ctx)` with a fake context. The fake server answers the plugin's RPC and
// delivers its events through the schemas of src/rpc.ts, so a fake can never send what the real
// server part cannot. The pattern comes from opencode-super-sessions (test/gui/harness.mjs).

export { solid, web };

// `pnpm test:gui` runs from the package directory. Vitest serves this file under a non-file URL,
// so paths come from the working directory instead of `import.meta.url`.
const packageDir = process.cwd();

/** The built bundle's source. */
export const bundleCode = await readFile(path.join(packageDir, 'dist', 'gui-experimental.cjs'), 'utf8');

/**
 * The modules the app provides to a bundle, from the SDK's own list. The list is not an export
 * of the SDK (its package exports block `./gui/*`); `gui()` reads the same file at build time.
 */
export const { pluginSharedModules, pluginWindowModules } = await import(
  /* @vite-ignore */ pathToFileURL(path.join(packageDir, 'node_modules/@opencode/plugin/dist/gui/modules.js')).href
);

/** Every module name the bundle requires. */
export const bundleRequires = [
  ...new Set([...bundleCode.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map(match => match[2])),
];

/** Evaluates the bundle with `require` answering from `modules`; returns its default export. */
export function evaluate(modules) {
  const module = { exports: {} };
  const require = name => {
    if (modules.has(name)) return modules.get(name);
    throw new Error(`The desktop bundle requires ${name}, which the app does not provide`);
  };
  new Function('require', 'module', 'exports', bundleCode)(require, module, module.exports);
  return 'default' in module.exports ? module.exports.default : module.exports;
}

/** The bundle as a window loads it, with the app's own Solid and SDK. */
export const definition = evaluate(
  new Map([
    ['solid-js', solid],
    ['solid-js/web', web],
    ['@opencode/plugin/gui', plugin],
    ['@opencode/plugin/rpc', rpcModule],
  ]),
);

/** Polls `read` until it returns something truthy, failing after 5 seconds. */
export async function until(read, what) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A managed session's status, as the server part reports it. */
export function status(sessionID, patch = {}) {
  return {
    sessionID,
    managed: true,
    phase: 'idle',
    pendingTokens: 12300,
    messageThreshold: 60000,
    observationTokens: 8000,
    observationThreshold: 40000,
    bufferedChunks: 0,
    models: { observer: 'anthropic/claude-haiku-5-5', reflector: '' },
    ...patch,
  };
}

/** The error the host answers with on a location without the server part. */
export const unavailable = () => ({ type: 'rpc.unavailable', message: 'RPC is unavailable: mastra-om' });

/**
 * A fake event feed, as `ServerRef.data`: `on` registers a listener by type, `emit` delivers.
 * Plugin RPC events are checked against their schema in src/rpc.ts first.
 */
function createFeed() {
  const listeners = new Map();
  return {
    on(type, handler) {
      const set = listeners.get(type) ?? new Set();
      listeners.set(type, set);
      set.add(handler);
      return () => set.delete(handler);
    },
    emit(type, data) {
      const prefix = `rpc.${MastraOm.id}.`;
      const checked = type.startsWith(prefix) ? MastraOm.events[type.slice(prefix.length)].schema.parse(data) : data;
      for (const handler of [...(listeners.get(type) ?? [])]) handler({ type, data: checked });
    },
    /** Delivers a payload as it is, for a malformed event from another plugin version. */
    emitRaw(type, data) {
      for (const handler of [...(listeners.get(type) ?? [])]) handler({ type, data });
    },
    listeners: type => listeners.get(type)?.size ?? 0,
  };
}

/**
 * A fake `ServerRef`. `handlers` answers RPC methods by name; each input and answer is parsed
 * with the method's schema, and a handler throws to reject. Without the server part every call
 * rejects as the host does. `calls` records every call with its location. `replaceFeed()` gives
 * the server a new `data` feed, as a restarted server gets.
 */
export function createServer({ id = 'sidecar', builtin = true, serverPart = true, handlers = {} } = {}) {
  const calls = [];
  const [feed, setFeed] = solid.createSignal(createFeed());
  /** One RPC method of the fake client. */
  const call = method => async (input, options) => {
    calls.push({ method, input, location: options?.location });
    if (!serverPart) throw unavailable();
    const schema = MastraOm.methods[method];
    schema.input.parse(input);
    const handler = handlers[method];
    if (handler === undefined) throw new Error(`The fake server has no ${method}`);
    return schema.output.parse(await handler(input));
  };
  const client = {
    plugin: { list: async () => ({ data: [{ id: serverPart ? 'mastra-om' : 'other' }] }) },
    rpc: rpcDefinition =>
      Object.fromEntries(Object.keys(rpcDefinition.methods).map(method => [method, call(method)])),
  };
  return {
    id,
    name: id,
    url: 'http://127.0.0.1:4096',
    client,
    get data() {
      return feed();
    },
    local: true,
    builtin,
    compatible: true,
    connected: true,
    calls,
    handlers,
    feed,
    replaceFeed: () => setFeed(createFeed()),
  };
}

/** A routed session on a server, as `ctx.sessions.current()` returns it. */
export function session(server, id, directory = '/repo') {
  return { key: `${server.id}\n${id}`, id, tab: 'tab', server, pending: false, location: { directory }, directory };
}

/** An element with `children` inserted reactively. */
function element(tag, attributes, children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) node.setAttribute(name, String(value));
  }
  if (children !== undefined) web.insert(node, children);
  return node;
}

/** Plain stand-ins for the `ctx.ui` components the desktop part renders. */
const ui = {
  Button: props => {
    const node = element('button', {}, () => props.children);
    solid.createRenderEffect(() => {
      node.disabled = (props.disabled ?? false) || (props.busy ?? false);
    });
    node.addEventListener('click', event => props.onClick?.(event));
    return node;
  },
  Dialog: props =>
    element('div', { role: 'dialog' }, () => [
      element('h2', {}, () => props.title),
      element('div', {}, () => props.children),
      element('footer', {}, () => props.footer),
    ]),
  Loader: () => element('div', { role: 'progressbar' }),
  TextInput: props => {
    const node = element('input', { 'aria-label': props.label });
    solid.createRenderEffect(() => {
      node.value = props.value;
    });
    node.addEventListener('input', () => props.onInput(node.value));
    node.addEventListener('keydown', event => {
      if (event.key === 'Enter') props.onSubmit?.(node.value);
    });
    return node;
  },
  SettingsLayout: props =>
    element('section', { 'data-settings': '' }, () => [
      element('h1', {}, () => props.title),
      element('p', {}, () => props.description),
      props.children,
    ]),
  SettingsSection: props =>
    element('section', {}, () => [element('h2', {}, () => props.title), props.children, props.footer]),
  SettingsRow: props =>
    element('div', { 'data-row': props.id }, () => [
      element('h3', {}, () => props.title),
      element('p', {}, () => props.description),
      props.children,
    ]),
};

/**
 * Runs setup with a fake window context. `servers` are the servers the app lists, the first one
 * the app's own; `routed` the routed session; `open` the sessions in tabs (the routed one by
 * default). Records toasts, confirmations (answered from `replies`, else dismissed) and settings
 * opens. `mount(render)` renders into the document; `items(registry)` reads what setup added.
 */
export function startGui({ servers, routed, open } = {}) {
  const toasts = [];
  const asked = [];
  const replies = [];
  const settings = [];
  const added = [];
  const mounted = [];
  const [current, setCurrent] = solid.createSignal(routed);
  const abort = new AbortController();
  /** Renders into a new element of the document; the returned element holds it. */
  const mount = render => {
    const container = document.createElement('div');
    document.body.append(container);
    mounted.push(web.render(render, container));
    return container;
  };
  const appServer = servers?.[0] ?? routed?.server;
  const ctx = {
    id: 'mastra-om',
    options: {},
    signal: abort.signal,
    client: appServer.client,
    ui,
    add(registry, item) {
      const entry = { registry: registry.id, item };
      added.push(entry);
      return () => added.splice(added.indexOf(entry), 1);
    },
    sessions: { current, list: () => open ?? (current() ? [current()] : []) },
    servers: {
      list: () => (servers ?? [appServer]).map(server => server.id),
      get: id => (servers ?? [appServer]).find(server => server.id === id),
    },
    layout: { settings: page => void settings.push(page) },
    toast: {
      show(toast) {
        toasts.push(toast);
        return { dismiss() {} };
      },
    },
    dialogs: {
      open(render) {
        const handle = { close: () => container.remove() };
        const container = mount(() => render(handle));
        return handle;
      },
      active: () => false,
      async confirm(options) {
        asked.push(options);
        return replies.shift() ?? false;
      },
    },
    t: key => key,
    plural: key => key,
  };
  const dispose = solid.createRoot(dispose => {
    const cleanup = definition.setup(ctx);
    if (typeof cleanup === 'function') solid.onCleanup(cleanup);
    return dispose;
  });
  /** The items setup added to a registry, read as the host reads them. */
  const items = registry =>
    added
      .filter(entry => entry.registry === registry)
      .map(entry => (typeof entry.item === 'function' ? entry.item() : entry.item))
      .filter(Boolean);
  const pill = () => items('composer-pill')[0];
  return {
    toasts,
    asked,
    replies,
    settings,
    items,
    mount,
    route: setCurrent,
    /** What the pill shows above `shown`'s composer, by default the routed session's. */
    show: (shown = current()) => pill().show({ session: shown, screen: {} }),
    /** Opens the pill's popover for `shown`; `closed()` says whether the menu closed itself. */
    openMenu(shown = current()) {
      let closed = false;
      const container = mount(() => pill().menu({ session: shown, screen: {}, close: () => (closed = true) }));
      return { container, closed: () => closed };
    },
    /** Renders the settings page. */
    openSettings: () => mount(() => items('settings-page')[0].render({})),
    dispose() {
      for (const unmount of mounted) unmount();
      abort.abort();
      dispose();
      document.body.replaceChildren();
    },
  };
}

/** The button whose text is `label`. */
export function button(container, label) {
  return [...container.querySelectorAll('button')].find(node => node.textContent === label);
}
