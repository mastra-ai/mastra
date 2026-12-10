import assert from 'node:assert/strict';
import { migrateV1, resolveThemeDocument } from '@opencode/theme/tui';
import { testRender } from '@opentui/solid';
import { jsx } from '@opentui/solid/jsx-runtime';
import { test } from 'bun:test';
import themeSource from './fixtures/theme-opencode.json';

// Render tests of the built TUI part (dist/tui.js) inside OpenTUI's test renderer. The host is
// replaced by a context object holding what the plugin calls; the server part by an in-memory RPC
// client that answers like the real handlers and lets the test publish events.

const plugin = (await import('../../dist/tui.js')).default;

/** A managed session at rest with the preset thresholds. */
function status(patch = {}) {
  return {
    sessionID: 'ses_a',
    managed: true,
    phase: 'idle',
    pendingTokens: 0,
    messageThreshold: 60_000,
    observationTokens: 0,
    observationThreshold: 40_000,
    bufferedChunks: 0,
    models: { observer: 'anthropic/claude-haiku-5-5', reflector: 'openai/gpt-luna' },
    ...patch,
  };
}

/** The fake host and server, and what the plugin registered with them. */
function host({ statusAnswer = status(), activity = [], observations } = {}) {
  const handlers = { 'status.changed': new Set(), activity: new Set() };
  const calls = [];
  let settings = {
    values: { messageTokens: 60_000, observationTokens: 40_000 },
    defaults: { messageTokens: 60_000, observationTokens: 40_000 },
  };
  const rpc = {
    events: {
      on(name, handler) {
        handlers[name].add(handler);
        return () => handlers[name].delete(handler);
      },
    },
    'status.get': async ({ sessionID }) => ({ status: { ...statusAnswer, sessionID }, activity }),
    'settings.get': async () => settings,
    'settings.set': async patch => {
      calls.push(['settings.set', patch]);
      settings = { ...settings, values: { ...settings.values, ...patch } };
      return settings;
    },
    'observations.get': async ({ sessionID }) =>
      observations ?? { sessionID, observationTokens: 0, generation: 0 },
    attach: async () => {
      calls.push(['attach']);
      return {};
    },
    clear: async () => {
      calls.push(['clear']);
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
      on: () => () => {},
      session: { get: () => undefined, root: id => id },
      location: { default: () => ({ directory: '/repo' }) },
    },
    keymap: {
      layer(factory) {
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
    publish(name, data) {
      for (const handler of handlers[name]) handler({ type: `rpc.mastra-om.${name}`, data });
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

/** Renders a slot claim aimed at `path` with its input. */
async function renderSlot(fake, path, input) {
  const claim = fake.registered.slots.find(item => item.append === path);
  assert.ok(claim, `The plugin claims ${path}.`);
  const rendered = await testRender(() => jsx('box', { width: '100%', children: claim.render(input) }), {
    width: 60,
    height: 12,
  });
  fake.setRenderer(rendered.renderer);
  return rendered;
}

test('the footer shows the memory counter and follows status events', async () => {
  const fake = host({ statusAnswer: status({ pendingTokens: 9_345, observationTokens: 3_000 }) });
  const cleanup = await plugin.setup(fake.context);
  const rendered = await renderSlot(fake, 'prompt.footer.status', { sessionID: 'ses_a', mode: 'normal' });
  try {
    await frameMatching(rendered, frame => frame.includes('memory 12.3/100k 12%'));
    fake.publish('status.changed', { status: status({ pendingTokens: 70_000, phase: 'observing', bufferedChunks: 1 }) });
    await frameMatching(rendered, frame => frame.includes('memory 70/100k 70% ↓ observing'));
    fake.publish('status.changed', { status: status({ managed: false, reason: 'backlog' }) });
    const frame = await frameMatching(rendered, frame => frame.includes('memory: off (run /memory attach)'));
    assert.equal(frame.split('\n').filter(line => line.includes('memory')).length, 1);
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});

test('the sidebar lists the newest memory events and stays hidden without any', async () => {
  const now = Date.now();
  const fake = host({
    activity: [{ at: now - 5 * 60_000, kind: 'observation', text: 'Observed 14 messages' }],
  });
  const cleanup = await plugin.setup(fake.context);
  const rendered = await renderSlot(fake, 'sidebar.content', { sessionID: 'ses_a' });
  try {
    await frameMatching(rendered, frame => frame.includes('Memory') && frame.includes('5m  Observed 14 messages'));
    fake.publish('activity', { sessionID: 'ses_a', at: now, kind: 'failure', text: 'Observer failed: 401' });
    const frame = await frameMatching(rendered, frame => frame.includes('now Observer failed: 401'));
    const lines = frame.split('\n');
    assert.ok(
      lines.findIndex(line => line.includes('Observer failed')) < lines.findIndex(line => line.includes('Observed 14')),
      'The newest entry comes first.',
    );
    // The failure also toasts, pointing at the agent model setting.
    assert.match(fake.registered.toasts.at(-1)?.message ?? '', /agents\.observer\.model/);
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }

  const empty = host();
  const cleanupEmpty = await plugin.setup(empty.context);
  const blank = await renderSlot(empty, 'sidebar.content', { sessionID: 'ses_a' });
  try {
    // Long enough for the lazy view to load and the status fetch to answer.
    await new Promise(resolve => setTimeout(resolve, 300));
    const frame = await frameMatching(blank, () => true);
    assert.ok(!frame.includes('Memory'));
  } finally {
    cleanupEmpty?.();
    blank.renderer.destroy();
  }
});

test('/memory opens the settings dialog, shows the models, and right raises the threshold', async () => {
  const fake = host();
  const cleanup = await plugin.setup(fake.context);
  fake.command(command => command.slash?.name === 'memory', '');
  assert.ok(fake.registered.dialog, '/memory shows a host dialog.');
  const rendered = await testRender(() => jsx('box', { width: 80, children: fake.registered.dialog() }), {
    width: 80,
    height: 30,
  });
  fake.setRenderer(rendered.renderer);
  try {
    await frameMatching(rendered, 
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
    assert.deepEqual(fake.calls, [['settings.set', { messageTokens: 80_000 }]]);
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});

test('an inert server part shows memory: off, toasts its message once and repeats it in /memory', async () => {
  const message = 'observation.messageTokens: Too small: expected number to be >=5000';
  const fake = host({
    statusAnswer: status({ managed: false, reason: 'invalid-options', lastError: { message, at: 1 } }),
  });
  const cleanup = await plugin.setup(fake.context);
  const footer = await renderSlot(fake, 'prompt.footer.status', { sessionID: 'ses_a', mode: 'normal' });
  try {
    await frameMatching(footer, frame => frame.includes('memory: off (invalid options)'));
  } finally {
    footer.renderer.destroy();
  }
  const other = await renderSlot(fake, 'prompt.footer.status', { sessionID: 'ses_b', mode: 'normal' });
  try {
    await frameMatching(other, frame => frame.includes('memory: off (invalid options)'));
  } finally {
    other.renderer.destroy();
  }
  assert.deepEqual(
    fake.registered.toasts.map(toast => toast.message),
    [`Memory is off. ${message}`],
  );

  fake.command(command => command.slash?.name === 'memory', undefined);
  const dialog = await testRender(() => jsx('box', { width: 100, children: fake.registered.dialog() }), {
    width: 100,
    height: 30,
  });
  fake.setRenderer(dialog.renderer);
  try {
    await frameMatching(dialog, frame => frame.includes(message) && frame.includes('plugin options are invalid'));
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
  const rendered = await testRender(() => jsx('box', { width: 80, children: fake.registered.dialog() }), {
    width: 80,
    height: 30,
  });
  fake.setRenderer(rendered.renderer);
  try {
    await frameMatching(rendered, 
      frame =>
        frame.includes('User wants the footer on one line') &&
        frame.includes('Current task') &&
        frame.includes('Write the render tests') &&
        frame.includes('1.2k tokens, reflected 1x'),
    );
  } finally {
    cleanup?.();
    rendered.renderer.destroy();
  }
});
