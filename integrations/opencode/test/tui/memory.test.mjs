import assert from 'node:assert/strict';
import { migrateV1, resolveThemeDocument } from '@opencode/theme/tui';
import { testRender } from '@opentui/solid';
import { jsx } from '@opentui/solid/jsx-runtime';
import { test } from 'bun:test';
import { children, createComponent, createMemo, mergeProps } from 'solid-js';
import { createStore } from 'solid-js/store';
import { z } from 'zod';
import { status } from './fixtures/status.ts';
import themeSource from './fixtures/theme-opencode.json';

// Render tests of the built TUI part (dist/tui.js) inside OpenTUI's test renderer. The host is
// replaced by a context object holding what the plugin calls; the server part by an in-memory RPC
// client that answers like the real handlers, checked against the RPC schemas, and lets the test
// publish events, drop the event stream and reconnect.

const plugin = (await import('../../dist/tui.js')).default;
const {
  activitySchema,
  observationsSchema,
  sessionActivitySchema,
  settingsSchema,
  settingsViewSchema,
  statusSchema,
} = await import('../../dist/rpc.js');

const statusAnswer = z.strictObject({ status: statusSchema, activity: z.array(activitySchema) });

/**
 * The checks the host's keymap runs on every layer's commands (groupCommands in
 * packages/tui/src/context/keymap.tsx:311-333 of OpenCode); `Keymap.validateCommands` itself is
 * not exported to plugins, so this is a copy.
 */
function validateCommands(commands = []) {
  for (const command of commands) {
    if (command.id !== undefined) {
      if (!command.id) throw new Error('Keymap command IDs cannot be empty');
      if (typeof command.bind === 'string' && !command.bind) throw new Error('Keymap command bindings cannot be empty');
      continue;
    }
    if (command.palette) throw new Error('Palette commands require an ID');
    if (command.slash) throw new Error('Slash commands require an ID');
    if (typeof command.bind !== 'string') throw new Error('Inline keymap commands require bind');
    if (!command.bind) throw new Error('Keymap command bindings cannot be empty');
  }
}

/**
 * A copy of the host's PluginOutput (packages/tui/src/plugin/api.tsx:489-498): bare text from a
 * plugin throws, as it would in OpenCode.
 */
function PluginOutput(props) {
  const output = children(() => props.children);
  const nodes = createMemo(() => {
    const resolved = output.toArray();
    if (resolved.some(node => typeof node === 'string' || typeof node === 'number')) {
      throw new Error('rendered bare text; wrap it in <text>');
    }
    return resolved;
  });
  return nodes;
}

/** The fake host and server, and what the plugin registered with them. */
function host({ statusAnswer: answer = status(), activity = [], observations, fail = {} } = {}) {
  // Like the client's shared stream: dropping it ends every subscription made so far.
  let subscribers = { 'status.changed': new Set(), activity: new Set() };
  const reconnects = new Set();
  const calls = [];
  let settings = settingsViewSchema.parse({
    values: { messageTokens: 60_000, observationTokens: 40_000 },
    defaults: { messageTokens: 60_000, observationTokens: 40_000 },
  });
  let current = answer;
  /** Rejects the call like the promise client when the test set a failure for it. */
  const check = async name => {
    calls.push(name);
    if (fail[name]) throw fail[name];
  };
  const rpc = {
    events: {
      /** A subscription like the client's: it ends when the stream drops or its signal aborts. */
      async *subscribe(name, options) {
        const set = subscribers[name];
        const queue = [];
        let ended = false;
        let wake = () => {};
        const subscriber = {
          /** Queues a value and wakes the waiting loop. */
          push(value) {
            queue.push(value);
            wake();
          },
          /** Marks the stream ended and wakes the loop. */
          end() {
            ended = true;
            wake();
          },
        };
        set.add(subscriber);
        options?.signal?.addEventListener('abort', () => subscriber.end());
        try {
          while (true) {
            if (queue.length > 0) {
              yield queue.shift();
              continue;
            }
            if (ended) return;
            await new Promise(resolve => {
              wake = resolve;
            });
          }
        } finally {
          set.delete(subscriber);
        }
      },
    },
    'status.get': async ({ sessionID }) => {
      await check('status.get');
      return statusAnswer.parse({ status: { ...current, sessionID }, activity });
    },
    'settings.get': async () => {
      await check('settings.get');
      return settings;
    },
    'settings.set': async patch => {
      await check('settings.set');
      calls.push(['settings.set', settingsSchema.partial().parse(patch)]);
      settings = settingsViewSchema.parse({ ...settings, values: { ...settings.values, ...patch } });
      return settings;
    },
    'observations.get': async ({ sessionID }) => {
      await check('observations.get');
      return observationsSchema.parse(observations ?? { sessionID, observationTokens: 0, generation: 0 });
    },
    attach: async () => {
      await check('attach');
      return {};
    },
    clear: async () => {
      await check('clear');
      return {};
    },
  };
  const registered = { slots: [], layers: [], dialog: undefined, toasts: [] };
  let renderer;
  const context = {
    options: {},
    location: { directory: '/repo' },
    theme: resolveThemeDocument(migrateV1(themeSource), 'dark'),
    themeMode: 'dark',
    // The test renderer exists only once testRender returns; views that mount before that read
    // the terminal size from this stand-in.
    get renderer() {
      return renderer ?? { height: 30, on() {}, off() {} };
    },
    client: {
      rpc: () => rpc,
      plugin: { list: async () => ({ data: [{ id: 'mastra-om' }] }) },
    },
    data: {
      on(type, handler) {
        assert.equal(type, 'server.connected');
        reconnects.add(handler);
        return () => reconnects.delete(handler);
      },
      session: { get: () => undefined, root: id => id },
      location: { default: () => ({ directory: '/repo' }) },
    },
    keymap: {
      layer(factory) {
        validateCommands(factory().commands);
        registered.layers.push(factory);
      },
      mode: { current: () => 'base' },
    },
    ui: {
      slot(claim) {
        registered.slots.push(claim);
        return () => {};
      },
      dialog: {
        show(render) {
          registered.dialog = render;
        },
        set() {},
        clear() {
          registered.dialog = undefined;
        },
        confirm: async () => true,
        prompt: async () => undefined,
      },
      toast: {
        show(toast) {
          registered.toasts.push(toast);
        },
      },
      router: { current: () => ({ type: 'session', sessionID: 'ses_a' }) },
      tabs: { list: () => [] },
    },
  };
  return {
    context,
    calls,
    registered,
    setRenderer(value) {
      renderer = value;
    },
    /** Changes what `status.get` answers, without publishing. */
    setStatus(next) {
      current = next;
    },
    publishStatus(next) {
      current = statusSchema.parse(next);
      for (const subscriber of [...subscribers['status.changed']]) {
        subscriber.push({ type: 'rpc.mastra-om.status.changed', data: { status: current } });
      }
    },
    publishActivity(entry) {
      const data = sessionActivitySchema.parse(entry);
      for (const subscriber of [...subscribers.activity]) subscriber.push({ type: 'rpc.mastra-om.activity', data });
    },
    /** Drops the event stream, then reconnects, as the host does after a network blip. */
    reconnect() {
      for (const subscriber of [...subscribers['status.changed'], ...subscribers.activity]) subscriber.end();
      subscribers = { 'status.changed': new Set(), activity: new Set() };
      for (const handler of reconnects) handler({ type: 'server.connected' });
    },
    /** Runs a command the way the keymap would. */
    command(match, input) {
      const command = registered.layers.flatMap(factory => factory().commands ?? []).find(match);
      assert.ok(command, 'The command is registered.');
      return command.run(input);
    },
  };
}

/**
 * Renders until a frame matches. `waitForFrame` gives up once nothing is scheduled, which happens
 * while a lazily loaded view's module is still being imported, so this keeps polling for a while.
 */
async function frameMatching(rendered, predicate, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  let frame = '';
  while (Date.now() < deadline) {
    await rendered.renderOnce();
    frame = rendered.captureCharFrame();
    if (predicate(frame)) return frame;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`No frame matched. Last frame:\n${frame}`);
}

/**
 * Renders the claims aimed at the given paths the way the host's slot does
 * (packages/tui/src/plugin/render.tsx:89-93): the render runs once as a component with the slot
 * input merged in reactively, inside the host's output check. Returns the renderer and the store
 * that holds the input, so a test can switch sessions.
 */
async function renderSlots(fake, paths, initial, size = { width: 60, height: 12 }) {
  const [input, setInput] = createStore({ ...initial });
  const claims = paths.map(path => {
    const claim = fake.registered.slots.find(item => item.append === path);
    assert.ok(claim, `The plugin claims ${path}.`);
    return claim;
  });
  const rendered = await testRender(
    () =>
      jsx('box', {
        width: '100%',
        children: claims.map(claim =>
          createComponent(PluginOutput, {
            get children() {
              return createComponent(claim.render, mergeProps(input));
            },
          }),
        ),
      }),
    size,
  );
  fake.setRenderer(rendered.renderer);
  return { rendered, setInput };
}

/** Renders the dialog the plugin last showed. */
async function renderDialog(fake, width = 80) {
  assert.ok(fake.registered.dialog, 'The command shows a host dialog.');
  const rendered = await testRender(
    () =>
      jsx('box', {
        width,
        children: createComponent(PluginOutput, {
          get children() {
            return fake.registered.dialog();
          },
        }),
      }),
    { width, height: 30 },
  );
  fake.setRenderer(rendered.renderer);
  return rendered;
}

test('the footer shows the memory counter, follows status events and switches with the session', async () => {
  const fake = host({ statusAnswer: status({ pendingTokens: 9_345, observationTokens: 3_000 }) });
  const cleanup = await plugin.setup(fake.context);
  const { rendered, setInput } = await renderSlots(fake, ['prompt.footer.status'], {
    sessionID: 'ses_a',
    mode: 'normal',
    showDetails: false,
  });
  try {
    await frameMatching(rendered, frame => frame.includes('memory 12.3/100k 12%'));
    fake.publishStatus(status({ pendingTokens: 70_000, phase: 'observing', bufferedChunks: 1 }));
    await frameMatching(rendered, frame => frame.includes('memory 70/100k 70% ↓ observing'));
    fake.publishStatus(status({ managed: false, reason: 'backlog' }));
    const frame = await frameMatching(rendered, frame => frame.includes('memory: off (run /memory attach)'));
    assert.equal(frame.split('\n').filter(line => line.includes('memory')).length, 1);

    // Switching sessions through the slot input fetches the other session's status.
    fake.setStatus(status({ managed: false, reason: 'child' }, 'ses_b'));
    setInput('sessionID', 'ses_b');
    await frameMatching(rendered, frame => frame.includes('memory: off (subagent)'));
    // Events of the session left behind no longer reach the footer.
    fake.publishStatus(status({ pendingTokens: 50_000 }));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok((await frameMatching(rendered, () => true)).includes('memory: off (subagent)'));
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});

test('the footer keeps following status events after the event stream reconnects', async () => {
  const fake = host();
  const cleanup = await plugin.setup(fake.context);
  const { rendered } = await renderSlots(fake, ['prompt.footer.status'], { sessionID: 'ses_a', mode: 'normal' });
  try {
    await frameMatching(rendered, frame => frame.includes('memory 0/100k 0%'));
    fake.reconnect();
    // Let the refetch after the reconnect finish, so only a live subscription can deliver this.
    await frameMatching(rendered, () => fake.calls.filter(call => call === 'status.get').length === 2);
    await new Promise(resolve => setTimeout(resolve, 50));
    fake.publishStatus(status({ pendingTokens: 20_000, phase: 'buffering' }));
    await frameMatching(rendered, frame => frame.includes('memory 20/100k 20% buffering'));
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});

test('the footer stays empty in a project whose server has no memory plugin, and /memory says why', async () => {
  const fake = host({ fail: { 'status.get': { type: 'rpc.unavailable', message: 'RPC is unavailable: mastra-om' } } });
  const cleanup = await plugin.setup(fake.context);
  const { rendered } = await renderSlots(fake, ['prompt.footer.status'], { sessionID: 'ses_a', mode: 'normal' });
  try {
    // The view loaded and its fetch was answered with the rejection.
    await frameMatching(
      rendered,
      () =>
        rendered.renderer.root.findDescendantById('mastra-om-footer') !== undefined &&
        fake.calls.includes('status.get'),
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    const frame = await frameMatching(rendered, () => true);
    assert.ok(!frame.includes('memory'), 'Nothing is drawn under the prompt.');
  } finally {
    rendered.renderer.destroy();
  }
  fake.command(command => command.slash?.name === 'memory', '');
  const dialog = await renderDialog(fake);
  try {
    await frameMatching(dialog, frame => frame.includes('Memory is not installed for this project.'));
  } finally {
    cleanup?.();
    dialog.renderer.destroy();
  }
});

test('the sidebar lists the newest memory events, and a failure toasts once with the model setting', async () => {
  const now = Date.now();
  const fake = host({ activity: [{ at: now - 5 * 60_000, kind: 'observation', text: 'Observed 14 messages' }] });
  const cleanup = await plugin.setup(fake.context);
  const { rendered } = await renderSlots(fake, ['sidebar.content'], { sessionID: 'ses_a' });
  try {
    await frameMatching(rendered, frame => frame.includes('Memory') && frame.includes('5m  Observed 14 messages'));
    const failure = { sessionID: 'ses_a', at: now, kind: 'failure', text: 'Observer failed: 401', role: 'observer' };
    // Two locations forward the same entry.
    fake.publishActivity(failure);
    fake.publishActivity(failure);
    const frame = await frameMatching(rendered, frame => frame.includes('now Observer failed: 401'));
    const lines = frame.split('\n');
    assert.ok(
      lines.findIndex(line => line.includes('Observer failed')) < lines.findIndex(line => line.includes('Observed 14')),
      'The newest entry comes first.',
    );
    assert.equal(frame.split('Observer failed').length - 1, 1);
    assert.deepEqual(
      fake.registered.toasts.map(toast => toast.message),
      ['Observer failed: 401. To use another model, set agents.observer.model in opencode.json.'],
    );
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});

test('the sidebar section stays hidden when the session has no memory events', async () => {
  const fake = host();
  const cleanup = await plugin.setup(fake.context);
  const { rendered } = await renderSlots(fake, ['prompt.footer.status', 'sidebar.content'], { sessionID: 'ses_a' });
  try {
    // The footer drawn means the status arrived; the section's box existing means its view loaded.
    await frameMatching(
      rendered,
      frame => frame.includes('memory 0/100k') && rendered.renderer.root.findDescendantById('mastra-om-sidebar') !== undefined,
    );
    assert.ok(!rendered.captureCharFrame().includes('Memory'));
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});

test('/memory opens the settings dialog, shows the models, and right raises the threshold', async () => {
  const fake = host();
  const cleanup = await plugin.setup(fake.context);
  fake.command(command => command.slash?.name === 'memory', '');
  const rendered = await renderDialog(fake);
  try {
    await frameMatching(
      rendered,
      frame =>
        /Messages before observation\s+60k \(default\)/.test(frame) &&
        frame.includes('anthropic/claude-haiku-5-5') &&
        frame.includes('openai/gpt-luna') &&
        frame.includes('agents.observer.model'),
    );
    const right = fake.registered.layers
      .flatMap(factory => factory().commands ?? [])
      .find(command => command.bind === 'right');
    right.run();
    await frameMatching(rendered, frame => /Messages before observation\s+80k/.test(frame));
    assert.deepEqual(
      fake.calls.filter(call => Array.isArray(call)),
      [['settings.set', { messageTokens: 80_000 }]],
    );
    // The footer's status is fetched again after the change: once on open, once after the save.
    assert.equal(fake.calls.filter(call => call === 'status.get').length, 2);
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});

test('/memory shows a load failure and the inert server message', async () => {
  const message = 'observation.messageTokens must be at least 5,000';
  const fake = host({
    statusAnswer: status({ managed: false, reason: 'invalid-options', lastError: { message, at: 1 } }),
    fail: { 'settings.get': { type: 'rpc.internal', message: 'RPC call failed' } },
  });
  const cleanup = await plugin.setup(fake.context);
  const footer = await renderSlots(fake, ['prompt.footer.status'], { sessionID: 'ses_a', mode: 'normal' });
  try {
    await frameMatching(footer.rendered, frame => frame.includes('memory: off (fix plugin options)'));
  } finally {
    footer.rendered.renderer.destroy();
  }
  const other = await renderSlots(fake, ['prompt.footer.status'], { sessionID: 'ses_b', mode: 'normal' });
  try {
    await frameMatching(other.rendered, frame => frame.includes('memory: off (fix plugin options)'));
  } finally {
    other.rendered.renderer.destroy();
  }
  // One toast for the inert server part, however many sessions report it.
  assert.deepEqual(
    fake.registered.toasts.map(toast => toast.message),
    [`Memory is off. ${message}.`],
  );

  fake.command(command => command.slash?.name === 'memory', undefined);
  const dialog = await renderDialog(fake, 100);
  try {
    const frame = await frameMatching(
      dialog,
      frame =>
        frame.includes(message) &&
        frame.includes('plugin options in opencode.json are invalid') &&
        frame.includes('Could not load the settings.'),
    );
    // A failed call is not a missing plugin, so the dialog does not point at the plugin list.
    assert.doesNotMatch(frame, /Check\s+that/);
  } finally {
    cleanup?.();
    dialog.renderer.destroy();
  }
});

test('/memory points at the plugin list when the settings come from a location without memory', async () => {
  const fake = host({ fail: { 'settings.get': { type: 'rpc.unavailable', message: 'RPC is unavailable' } } });
  const cleanup = await plugin.setup(fake.context);
  fake.command(command => command.slash?.name === 'memory', undefined);
  const dialog = await renderDialog(fake, 100);
  try {
    await frameMatching(dialog, frame => /Could not load the settings\.\s+Check\s+that\s+@mastra\/opencode/.test(frame));
  } finally {
    cleanup?.();
    dialog.renderer.destroy();
  }
});

test('/memory view shows the observations and the current task', async () => {
  const fake = host({
    observations: {
      sessionID: 'ses_a',
      observations: '* User wants the footer on one line',
      currentTask: 'Write the render tests',
      observationTokens: 1_200,
      generation: 1,
    },
  });
  const cleanup = await plugin.setup(fake.context);
  fake.command(command => command.slash?.name === 'memory', 'view');
  const rendered = await renderDialog(fake);
  try {
    await frameMatching(
      rendered,
      frame =>
        frame.includes('User wants the footer on one line') &&
        frame.includes('Current task') &&
        frame.includes('Write the render tests') &&
        frame.includes('1.2k tokens, reflected 1x') &&
        frame.includes('up/down scroll'),
    );
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});
