import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'bun:test';

// Renders the BUILT desktop bundle's pill menu and observations dialog in a DOM, with the app's
// components replaced by plain elements, and drives the menu's actions as a user would. Run with
// `pnpm test:gui` (Bun with `--conditions=browser`, so `solid-js` is the browser build the window
// uses).
//
// `@happy-dom/global-registrator` is not a dependency of the package. Install it anywhere and
// point HAPPY_DOM_REGISTRATOR at its entry file, such as
// `<dir>/node_modules/@happy-dom/global-registrator/lib/index.js`; Bun ignores NODE_PATH.
const registrator = process.env.HAPPY_DOM_REGISTRATOR;
const { GlobalRegistrator } = await import(
  registrator === undefined ? '@happy-dom/global-registrator' : pathToFileURL(registrator).href
);

// The DOM must exist before Solid's DOM build loads.
GlobalRegistrator.register();

const solid = await import('solid-js');
const web = await import('solid-js/web');
const modules = new Map([
  ['solid-js', solid],
  ['solid-js/web', web],
  ['@opencode/plugin/gui', await import('@opencode/plugin/gui')],
  ['@opencode/plugin/rpc', await import('@opencode/plugin/rpc')],
]);

/** Evaluates the built bundle as the window does and returns its `Plugin.define`. */
async function loadBundle() {
  const code = await readFile(new URL('../../dist/gui-experimental.cjs', import.meta.url), 'utf8');
  const module = { exports: {} };
  const require = name => {
    if (modules.has(name)) return modules.get(name);
    throw new Error(`The desktop bundle requires ${name}, which the app does not provide`);
  };
  new Function('require', 'module', 'exports', code)(require, module, module.exports);
  return module.exports.default ?? module.exports;
}

const plugin = await loadBundle();

/** A managed session's status. */
function status(sessionID, patch = {}) {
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

/** Polls `read` until it returns something truthy. */
async function until(read, what) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** An element with children inserted reactively. */
function element(tag, attributes, children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  if (children !== undefined) web.insert(node, children);
  return node;
}

/** Plain stand-ins for the `ctx.ui` components the menu and the dialog use. */
const ui = {
  Button: props => {
    const node = element('button', {}, () => props.children);
    solid.createRenderEffect(() => {
      node.disabled = props.disabled ?? false;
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
};

/**
 * Runs setup with a fake context whose server answers the plugin's RPC from `rpc`. Records RPC
 * calls, confirmations, toasts and settings opens; `replies` answers confirmations in order.
 */
function start(rpc) {
  const calls = [];
  const asked = [];
  const toasts = [];
  const settings = [];
  const replies = [];
  const listeners = new Map();
  const call = method => async (input, options) => {
    calls.push({ method, input, location: options?.location });
    const handler = rpc[method];
    if (handler === undefined) throw new Error(`no ${method}`);
    return handler(input);
  };
  const server = {
    id: 'sidecar',
    builtin: true,
    client: {
      plugin: { list: async () => ({ data: [{ id: 'mastra-om' }] }) },
      rpc: definition => Object.fromEntries(Object.keys(definition.methods).map(name => [name, call(name)])),
    },
    data: {
      on(type, handler) {
        const set = listeners.get(type) ?? new Set();
        listeners.set(type, set);
        set.add(handler);
        return () => set.delete(handler);
      },
    },
  };
  const routed = {
    key: 'sidecar\nses_a',
    id: 'ses_a',
    tab: 't',
    server,
    directory: '/repo',
    location: { directory: '/repo' },
  };
  const added = [];
  const mounted = [];
  const mount = render => {
    const container = document.createElement('div');
    document.body.append(container);
    mounted.push(web.render(render, container));
    return container;
  };
  const ctx = {
    id: 'mastra-om',
    options: {},
    signal: new AbortController().signal,
    client: server.client,
    ui,
    add(registry, item) {
      added.push({ registry: registry.id, item });
      return () => {};
    },
    sessions: { current: () => routed, list: () => [routed] },
    servers: { list: () => ['sidecar'], get: () => server },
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
  };
  const dispose = solid.createRoot(dispose => {
    plugin.setup(ctx);
    return dispose;
  });
  const pill = added.find(entry => entry.registry === 'composer-pill').item;
  return {
    calls,
    asked,
    toasts,
    settings,
    replies,
    routed,
    show: () => pill.show({ session: routed, screen: {} }),
    openMenu() {
      let closed = false;
      const container = mount(() => pill.menu({ session: routed, screen: {}, close: () => (closed = true) }));
      return { container, closed: () => closed };
    },
    dispose() {
      for (const unmount of mounted) unmount();
      dispose();
      document.body.replaceChildren();
    },
  };
}

/** The button whose text is `label`. */
function button(container, label) {
  return [...container.querySelectorAll('button')].find(node => node.textContent === label);
}

let running;
afterEach(() => running?.dispose());

describe('memory menu', () => {
  it('shows status, thresholds, models with the config hint, and recent activity', async () => {
    running = start({
      'status.get': () => ({
        status: status('ses_a', { phase: 'observing' }),
        activity: [
          { at: Date.now() - 120000, kind: 'observation', text: 'Observed 14 messages' },
          { at: Date.now(), kind: 'failure', text: 'Reflector timed out', role: 'reflector' },
        ],
      }),
    });
    await until(() => running.show(), 'the pill');
    const { container } = running.openMenu();
    await until(() => container.textContent.includes('Memory is on:'), 'the summary');
    const text = container.textContent;

    expect(text).toContain('Memory is on: 20.3/100k 20%, observing');
    expect(text).toContain('Messages before observation12.3k of 60k');
    expect(text).toContain('Observations before reflection8k of 40k');
    expect(text).toContain('anthropic/claude-haiku-5-5');
    expect(text).toContain('set on first use');
    expect(text).toContain('agents.observer.model and agents.reflector.model in opencode.json');
    expect(text).toContain('Reflector timed outTo use another model, set agents.reflector.model in opencode.json.');
    // Newest first.
    expect(text.indexOf('Reflector timed out')).toBeLessThan(text.indexOf('Observed 14 messages'));
    expect(running.show().tone).toBe('danger');
  });

  it('clears memory only after the user confirms', async () => {
    running = start({ 'status.get': () => ({ status: status('ses_a'), activity: [] }), clear: () => ({}) });
    await until(() => running.show(), 'the pill');
    const menu = running.openMenu();
    const clear = await until(() => button(menu.container, 'Clear memory'), 'the clear button');

    clear.click();
    await until(() => running.asked.length === 1, 'the confirmation');
    expect(menu.closed()).toBe(true);
    expect(running.asked[0]).toMatchObject({ title: 'Clear memory for this session?', danger: true });
    await sleep(20);
    expect(running.calls.some(call => call.method === 'clear')).toBe(false);

    running.replies.push(true);
    clear.click();
    await until(() => running.toasts.length === 1, 'the toast');
    expect(running.calls.find(call => call.method === 'clear')).toEqual({
      method: 'clear',
      input: { sessionID: 'ses_a' },
      location: { directory: '/repo' },
    });
    expect(running.toasts[0]).toMatchObject({ title: 'Memory cleared', variant: 'success' });
  });

  it('offers attach for a backlog session and reports why it is not available', async () => {
    running = start({
      'status.get': () => ({ status: status('ses_a', { managed: false, reason: 'backlog' }), activity: [] }),
      attach: () => {
        throw { type: 'unavailable', message: 'unavailable', data: { reason: 'Attach lands in a later release.' } };
      },
    });
    const pill = await until(() => running.show(), 'the pill');
    expect(pill.label).toBe('memory: off (attach from the menu)');
    const menu = running.openMenu();
    const attach = await until(() => button(menu.container, 'Attach session'), 'the attach button');
    expect(button(menu.container, 'Clear memory').disabled).toBe(true);

    attach.click();
    await until(() => running.toasts.length === 1, 'the toast');
    expect(running.toasts[0]).toEqual({
      title: 'Attach is not available',
      description: 'Attach lands in a later release.',
    });
  });

  it('sends one attach while the first call has not answered', async () => {
    let answer;
    running = start({
      'status.get': () => ({ status: status('ses_a', { managed: false, reason: 'backlog' }), activity: [] }),
      attach: () => new Promise(resolve => (answer = resolve)),
    });
    await until(() => running.show(), 'the pill');
    (await until(() => button(running.openMenu().container, 'Attach session'), 'the attach button')).click();
    await until(() => answer, 'the attach call');

    // Reopened before the answer: the action is gone, so a second click cannot send another.
    const again = running.openMenu();
    await until(() => button(again.container, 'Settings'), 'the reopened menu');
    expect(button(again.container, 'Attach session')).toBeUndefined();
    answer({});
    await until(() => running.toasts.length === 1, 'the toast');
    expect(running.calls.filter(call => call.method === 'attach')).toHaveLength(1);
    expect(running.toasts[0].title).toBe('Attaching the session');
  });

  it('opens the observations with the current task and suggested response', async () => {
    running = start({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      'observations.get': () => ({
        sessionID: 'ses_a',
        observations: 'Date: Dec 11\n* User wants the GUI pill',
        currentTask: 'Write the desktop part',
        suggestedResponse: 'Ask for review',
        observationTokens: 4200,
        generation: 1,
      }),
    });
    await until(() => running.show(), 'the pill');
    const menu = running.openMenu();
    (await until(() => button(menu.container, 'View observations'), 'the view button')).click();

    const dialog = await until(() => document.querySelector('[role="dialog"]'), 'the dialog');
    await until(() => dialog.textContent.includes('Write the desktop part'), 'the record');
    expect(dialog.textContent).toContain('4.2k tokens, reflected 1x');
    expect(dialog.textContent).toContain('Suggested responseAsk for review');
    expect(dialog.querySelector('pre')?.textContent).toBe('Write the desktop part');
    expect(running.calls.find(call => call.method === 'observations.get')?.location).toEqual({ directory: '/repo' });
  });

  it('opens the settings page from the menu', async () => {
    running = start({ 'status.get': () => ({ status: status('ses_a'), activity: [] }) });
    await until(() => running.show(), 'the pill');
    const menu = running.openMenu();
    (await until(() => button(menu.container, 'Settings'), 'the settings button')).click();
    expect(running.settings).toEqual(['mastra-om']);
  });
});
