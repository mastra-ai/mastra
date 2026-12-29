import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { MastraOm } from '../../src/rpc.ts';

// Runs the built `dist/gui` as OpenCode Desktop does, against a fake app that keeps the rules a
// mistake trips over: globals the engine lacks are undefined, an unchanged memo is not built again,
// a render starts no request, RPC needs its capability, and a service the fake lacks throws. The
// fake servers answer and publish through the schemas of src/rpc.ts.

// Vitest serves this file under a non-file URL, so paths come from the running test file.
export const packageDir = path.resolve(path.dirname(expect.getState().testPath), '../..');
const folder = path.join(packageDir, 'dist/gui');
const source = readFileSync(path.join(folder, 'init.js'), 'utf8');
const manifest = readFileSync(path.join(folder, 'plugin.toml'), 'utf8');
const pluginId = /^id = "(.+)"$/m.exec(manifest)[1];
const capabilities = JSON.parse(/^capabilities = (.+)$/m.exec(manifest)[1]);

const MISSING =
  'Intl Proxy Reflect globalThis global self window document navigator process fetch queueMicrotask setImmediate performance localStorage sessionStorage requestAnimationFrame WeakRef Buffer'.split(
    ' ',
  );

function signal() {
  const callbacks = new Set();
  let version = 0;
  return {
    Connect(callback) {
      callbacks.add(callback);
      return { Disconnect: () => callbacks.delete(callback) };
    },
    Fire(...args) {
      version++;
      for (const callback of [...callbacks]) callback(...args);
    },
    Version: () => version,
  };
}

const element = type => (props, children) => ({
  type,
  props: props ?? {},
  children: [children ?? []].flat().filter(child => child !== null && child !== undefined && child !== false),
});
const withText = type => (content, props) => ({ type, props: props ?? {}, children: [String(content)] });
const ui = {
  ...Object.fromEntries(
    'box row col divider button field loader settingsRow settingsList dialogHeader'
      .split(' ')
      .map(type => [type, element(type)]),
  ),
  text: withText('text'),
  icon: name => ({ type: 'icon', props: { name }, children: [] }),
  markdown: ({ source, ...props }) => ({
    type: 'markdown',
    props,
    children: [source.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code))],
  }),
};

/** What a person reads, one entry per text. */
export function textsOf(node) {
  if (typeof node === 'string') return [node];
  if (!node) return [];
  const { title, description, text } = node.props;
  return [title, description, text, ...node.children.flatMap(textsOf)].filter(Boolean);
}

export function find(node, match) {
  if (!node || typeof node === 'string') return undefined;
  if (match(node)) return node;
  for (const child of node.children) {
    const found = find(child, match);
    if (found) return found;
  }
  return undefined;
}

export const button = (node, text) => find(node, item => item.type === 'button' && item.props.text === text);

/**
 * `servers` maps a key to its RPC handlers, or to null without the server part; a handler throws to
 * fail. `confined` is the server a copy of the plugin was fetched from. `broken` services throw.
 */
export function startApp({ servers, routed, tabs, confined, broken = [] }) {
  const calls = [];
  const toasts = [];
  const confirms = [];
  const replies = [];
  const settingsOpened = [];
  const added = {};
  const feeds = [];
  const memos = new Map();
  let rendering = false;
  let front = routed;
  let dialog;
  let route = { kind: 'session' };
  const deferred = [];
  const focused = [];
  const signals = { routed: signal(), connected: signal(), disposing: signal() };

  const answer = async (server, method, input) => {
    const handlers = servers[server];
    if (!handlers) return { ok: false, status: 400, json: { type: 'rpc.unavailable', message: 'RPC is unavailable' } };
    const schema = MastraOm.methods[method];
    try {
      const output = schema.output.parse(await handlers[method](schema.input.parse(input)));
      return { ok: true, status: 200, json: { output }, text: '' };
    } catch (error) {
      return { ok: false, status: 400, json: { _tag: 'RpcError', ...error }, text: '', error: error.message };
    }
  };

  const services = {
    // No `RouteChanged`: the app fires it up to a minute late for a page opened within Settings.
    App: { Route: () => route },
    Dialog: {
      Open: id => void (dialog = id),
      ConfirmAsync: async spec => {
        confirms.push(spec);
        return replies.shift() ?? false;
      },
    },
    Layout: { OpenSettings: page => void settingsOpened.push(page) },
    Popover: { Close() {} },
    Server: {
      Connected: signals.connected,
      OnEvent(prefix, options) {
        if (confined && options?.allServers) {
          throw new Error('Remote plugin cannot subscribe to events from another server');
        }
        const feed = signal();
        feeds.push({ prefix, all: options?.allServers === true, feed });
        return feed;
      },
      RpcAsync(id, method, input, options) {
        if (rendering) throw new Error(`A render called ${method}`);
        if (!capabilities.includes('server-rpc')) throw new Error('Server.RpcAsync needs server-rpc');
        expect(id).toBe(MastraOm.id);
        calls.push({ method, input, server: options.server, directory: options.directory });
        return answer(options.server, method, input);
      },
    },
    Servers: { List: () => (confined ? [confined] : Object.keys(servers)).map(key => ({ key })) },
    Sessions: { Routed: () => front, RoutedChanged: signals.routed },
    Tabs: {
      List: () =>
        (tabs ?? [front]).map(({ id, serverId }) => ({
          id: `tab-${id}`,
          sessionId: id,
          server: serverId,
          title: `Title of ${id}`,
        })),
      Focus: id => void focused.push(id),
    },
    Toast: {
      ...Object.fromEntries(
        ['Info', 'Success', 'Error'].map(kind => [
          kind,
          (title, description) => void toasts.push([kind, title, ...(description === undefined ? [] : [description])]),
        ]),
      ),
      Show(spec) {
        toasts.push(spec);
        return { Dismiss: () => void toasts.splice(toasts.indexOf(spec), 1) };
      },
    },
  };
  const ctx = {
    id: pluginId,
    services: new Proxy(services, {
      get(target, name) {
        if (!(name in target) || broken.includes(name)) throw new Error(`The app has no service ${String(name)}`);
        return target[name];
      },
    }),
    Disposing: signals.disposing,
    CreateSignal: signal,
    CreateEditor(initial = '') {
      let text = initial;
      const changed = signal();
      return {
        Text: () => text,
        Changed: changed,
        Version: changed.Version,
        SetText(value) {
          if (value === text) return;
          text = value;
          changed.Fire(value);
        },
      };
    },
    AddComposerPill: spec => void (added.pill = spec),
    AddDialog: spec => void (added.dialog = spec),
    AddSettingsPage: spec => void (added.page = spec),
  };

  const render = draw => {
    const view = {
      dark: true,
      Memo(key, version, build) {
        const kept = memos.get(key);
        if (kept?.version === version) return kept.node;
        const node = build();
        memos.set(key, { version, node });
        return node;
      },
    };
    rendering = true;
    try {
      return draw(view);
    } finally {
      rendering = false;
      for (const run of deferred.splice(0)) run();
    }
  };
  const task = { defer: run => void deferred.push(run) };

  const modules = { '@opencode/plugin': { defineWindow: setup => setup }, '@opencode/ui': ui };
  const module = { exports: {} };
  const require = name => {
    if (name in modules) return modules[name];
    throw new Error(`The app provides no ${name}`);
  };
  new Function('module', 'exports', 'require', 'task', ...MISSING, source)(module, module.exports, require, task);
  module.exports(ctx);

  // As the app calls a pill: no server, and no directory for a session on another server.
  const pillProps = () => ({ sessionId: front.id, directory: '' });
  return {
    calls,
    toasts,
    confirms,
    replies,
    settingsOpened,
    pill: (sessionId = front.id) => render(() => added.pill?.show({ ...pillProps(), sessionId })),
    menu: () => render(view => added.pill.renderMenu(view, pillProps())),
    dialog: () => (dialog === added.dialog.id ? render(view => added.dialog.render(view, {})) : undefined),
    settings: () => render(view => added.page.render(view, {})),
    focused,
    openSettings: () => void (route = { kind: 'settings', settingsPage: `${pluginId}.${added.page.id}` }),
    closeSettings: () => void (route = { kind: 'session' }),
    routeTo(session) {
      front = session;
      signals.routed.Fire(null);
    },
    reconnect: () => signals.connected.Fire(true),
    emit(server, name, data) {
      const type = `rpc.${MastraOm.id}.${name}`;
      // The app adds the location of an event to its data (opencode-kit/src/client/sse/mod.rs).
      const event = {
        type,
        serverId: server,
        data: { ...MastraOm.events[name].schema.parse(data), eventLocation: {} },
      };
      for (const { prefix, all, feed } of feeds) {
        if (type.startsWith(prefix) && (all || server === front.serverId)) feed.Fire(event);
      }
    },
    dispose: () => signals.disposing.Fire('window-close'),
  };
}
