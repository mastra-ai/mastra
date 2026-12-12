import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as plugin from '@opencode/plugin/gui';
import * as rpcModule from '@opencode/plugin/rpc';
import * as solid from 'solid-js';
import * as web from 'solid-js/web';
import { expect } from 'vitest';
import { MastraOm } from '../../src/rpc.ts';

// Runs the built `dist/gui-experimental.cjs` as the desktop window does: CommonJS with a `require`
// that hands out only the modules the app provides, then `setup(ctx)` with a fake context. The
// fake server answers and publishes through the schemas of src/rpc.ts.

// Vitest serves this file under a non-file URL, so paths come from the running test file; CI
// runs from the repository root.
const packageDir = path.resolve(path.dirname(expect.getState().testPath), '../..');

const bundleCode = await readFile(path.join(packageDir, 'dist', 'gui-experimental.cjs'), 'utf8');

// Not an export of the SDK; `gui()` reads the same file at build time.
export const { pluginSharedModules, pluginWindowModules } = await import(
  /* @vite-ignore */ pathToFileURL(path.join(packageDir, 'node_modules/@opencode/plugin/dist/gui/modules.js')).href
);

export const bundleRequires = [
  ...new Set([...bundleCode.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map(match => match[2])),
];

export function evaluate(modules) {
  const module = { exports: {} };
  const require = name => {
    if (modules.has(name)) return modules.get(name);
    throw new Error(`The desktop bundle requires ${name}, which the app does not provide`);
  };
  new Function('require', 'module', 'exports', bundleCode)(require, module, module.exports);
  return 'default' in module.exports ? module.exports.default : module.exports;
}

const definition = evaluate(
  new Map([
    ['solid-js', solid],
    ['solid-js/web', web],
    ['@opencode/plugin/gui', plugin],
    ['@opencode/plugin/rpc', rpcModule],
  ]),
);

export async function until(read, what) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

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
    listeners: type => listeners.get(type)?.size ?? 0,
  };
}

// A handler throws to reject; without the server part every call rejects as the host does.
// `replaceFeed()` gives a new `data`, as a restarted server gets.
export function createServer({ id = 'sidecar', builtin = true, serverPart = true, handlers = {} } = {}) {
  const calls = [];
  const [feed, setFeed] = solid.createSignal(createFeed());
  const call = method => async (input, options) => {
    calls.push({ method, input, location: options?.location });
    if (!serverPart) throw { type: 'rpc.unavailable', message: 'RPC is unavailable: mastra-om' };
    const schema = MastraOm.methods[method];
    schema.input.parse(input);
    if (handlers[method] === undefined) throw new Error(`The fake server has no ${method}`);
    return schema.output.parse(await handlers[method](input));
  };
  return {
    id,
    builtin,
    calls,
    client: {
      plugin: { list: async () => ({ data: [{ id: serverPart ? 'mastra-om' : 'other' }] }) },
      rpc: rpc => Object.fromEntries(Object.keys(rpc.methods).map(method => [method, call(method)])),
    },
    get data() {
      return feed();
    },
    replaceFeed: () => setFeed(createFeed()),
  };
}

export function session(server, id, directory = '/repo') {
  return { key: `${server.id}\n${id}`, id, tab: 'tab', server, location: { directory }, directory };
}

function element(tag, attributes, children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  if (children !== undefined) web.insert(node, children);
  return node;
}

// Plain stand-ins for the `ctx.ui` components the desktop part renders.
const ui = {
  Button: props => {
    const node = element('button', {}, () => props.children);
    solid.createRenderEffect(() => {
      node.disabled = (props.disabled ?? false) || (props.busy ?? false);
    });
    node.addEventListener('click', event => props.onClick?.(event));
    return node;
  },
  Tooltip: props => element('span', { title: props.value }, () => props.children),
  Dialog: props =>
    element('div', { role: 'dialog' }, () => [props.title, props.description, props.children, props.footer]),
  Loader: () => element('div', { role: 'progressbar' }),
  TextInput: props => {
    const node = element('input', { 'aria-label': props.label });
    solid.createRenderEffect(() => {
      node.value = props.value;
    });
    node.addEventListener('input', () => props.onInput(node.value));
    return node;
  },
  SettingsLayout: props => element('section', {}, () => [props.title, props.description, props.children]),
  SettingsSection: props => element('section', {}, () => [props.title, props.children]),
  SettingsRow: props => element('div', {}, () => [props.title, props.description, props.children]),
};

// `servers[0]` is the app's own server; `open` the sessions in tabs. Confirmations are answered
// from `replies`, else dismissed.
export function startGui({ servers, routed, open }) {
  const toasts = [];
  const asked = [];
  const replies = [];
  const settings = [];
  const added = [];
  const mounted = [];
  const mount = render => {
    const container = document.createElement('div');
    document.body.append(container);
    mounted.push(web.render(render, container));
    return container;
  };
  const ctx = {
    client: (servers?.[0] ?? routed.server).client,
    ui,
    add(registry, item) {
      added.push({ registry: registry.id, item });
      return () => {};
    },
    sessions: { current: () => routed, list: () => open ?? [routed] },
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
      async confirm(options) {
        asked.push(options);
        return replies.shift() ?? false;
      },
    },
  };
  const dispose = solid.createRoot(dispose => {
    definition.setup(ctx);
    return dispose;
  });
  const item = registry => added.find(entry => entry.registry === registry).item;
  return {
    toasts,
    asked,
    replies,
    settings,
    show: (shown = routed) => item('composer-pill').show({ session: shown, screen: {} }),
    openMenu() {
      let closed = false;
      const container = mount(() =>
        item('composer-pill').menu({ session: routed, screen: {}, close: () => (closed = true) }),
      );
      return { container, closed: () => closed };
    },
    openSettings: () => mount(() => item('settings-page').render({})),
    dispose() {
      for (const unmount of mounted) unmount();
      dispose();
      document.body.replaceChildren();
    },
  };
}

/** By accessible name: text that is not `aria-hidden`. */
export function button(container, label) {
  const name = node =>
    [...node.childNodes].filter(child => child.ariaHidden !== 'true').map(child => child.textContent);
  return [...container.querySelectorAll('button')].find(node => name(node).join('') === label);
}
