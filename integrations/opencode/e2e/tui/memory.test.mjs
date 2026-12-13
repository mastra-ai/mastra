import assert from 'node:assert/strict';
import { migrateV1, resolveThemeDocument } from '@opencode/theme/tui';
import { testRender } from '@opentui/solid';
import { jsx } from '@opentui/solid/jsx-runtime';
import { afterEach, test } from 'bun:test';
import { children, createComponent, createMemo, mergeProps } from 'solid-js';
import { createStore } from 'solid-js/store';
import { z } from 'zod';
import { status } from '../../src/__tests__/__fixtures__/status.ts';
import themeSource from './fixtures/theme-opencode.json';

// Renders the built TUI part (dist/tui.js) against a fake host and an in-memory server part whose
// answers and events go through the RPC schemas.

const plugin = (await import('../../dist/tui.js')).default;
const {
  activitySchema,
  observationsSchema,
  sessionActivitySchema,
  settingsPatchSchema,
  settingsViewSchema,
  statusSchema,
} = await import('../../dist/rpc.js');

const statusAnswer = z.strictObject({ status: statusSchema, activity: z.array(activitySchema) });

// Plugin cleanups and renderers of the running test, undone newest first.
const teardown = [];
afterEach(() => {
  for (const run of teardown.splice(0).reverse()) run();
});

// Copy of the host's PluginOutput (packages/tui/src/plugin/api.tsx): bare text throws.
function PluginOutput(props) {
  const output = children(() => props.children);
  return createMemo(() => {
    const resolved = output.toArray();
    if (resolved.some(node => typeof node === 'string' || typeof node === 'number')) {
      throw new Error('rendered bare text; wrap it in <text>');
    }
    return resolved;
  });
}

function host({ statusAnswer: initial = status(), activity = [], observations, fail = {}, overridden = [] } = {}) {
  const subscribers = { 'status.changed': new Set(), activity: new Set() };
  const calls = [];
  let settings = settingsViewSchema.parse({
    values: { messageTokens: 60_000, observationTokens: 40_000 },
    defaults: { messageTokens: 60_000, observationTokens: 40_000 },
    overridden,
  });
  let current = initial;
  const answer = (name, value) => async input => {
    calls.push(name);
    if (fail[name]) throw fail[name];
    return value(input);
  };
  const rpc = {
    events: {
      async *subscribe(name, options) {
        const queue = [];
        let wake = () => {};
        const push = value => {
          queue.push(value);
          wake();
        };
        subscribers[name].add(push);
        options?.signal?.addEventListener('abort', () => wake());
        try {
          while (!options?.signal?.aborted) {
            if (queue.length > 0) yield queue.shift();
            else await new Promise(resolve => (wake = resolve));
          }
        } finally {
          subscribers[name].delete(push);
        }
      },
    },
    'status.get': answer('status.get', ({ sessionID }) =>
      statusAnswer.parse({ status: { ...current, sessionID }, activity }),
    ),
    'settings.get': answer('settings.get', () => settings),
    'settings.set': answer('settings.set', patch => {
      calls.push(['settings.set', settingsPatchSchema.parse(patch)]);
      const values = { ...settings.values, ...patch };
      for (const key of ['messageTokens', 'observationTokens']) values[key] ??= settings.defaults[key];
      const set = new Set(settings.overridden);
      for (const [key, value] of Object.entries(patch)) value === null ? set.delete(key) : set.add(key);
      settings = settingsViewSchema.parse({ ...settings, values, overridden: [...set] });
      return settings;
    }),
    'observations.get': answer('observations.get', ({ sessionID }) =>
      observationsSchema.parse(observations ?? { sessionID, observationTokens: 0, generation: 0 }),
    ),
  };
  const registered = { slots: [], layers: [], dialog: undefined, toasts: [], prompts: [], answers: [] };
  let renderer;
  const context = {
    options: {},
    location: { directory: '/repo' },
    theme: resolveThemeDocument(migrateV1(themeSource), 'dark'),
    themeMode: 'dark',
    // Views that mount before testRender returns read the size from this stand-in.
    get renderer() {
      return renderer ?? { height: 30, on() {}, off() {} };
    },
    client: { rpc: () => rpc, plugin: { list: async () => ({ data: [{ id: 'mastra-om' }] }) } },
    data: {
      on: () => () => {},
      session: { get: () => undefined, root: id => id },
      location: { default: () => ({ directory: '/repo' }) },
    },
    keymap: { layer: factory => registered.layers.push(factory), mode: { current: () => 'base' } },
    ui: {
      slot: claim => (registered.slots.push(claim), () => {}),
      dialog: {
        show: render => (registered.dialog = render),
        prompt: async options => {
          registered.prompts.push(options);
          const next = registered.answers.shift();
          return typeof next === 'function' ? next(options) : next;
        },
        set() {},
        clear: () => (registered.dialog = undefined),
      },
      toast: { show: toast => registered.toasts.push(toast) },
      router: { current: () => ({ type: 'session', sessionID: 'ses_a' }) },
      tabs: { list: () => [] },
    },
  };
  return {
    context,
    calls,
    registered,
    setRenderer: value => (renderer = value),
    setStatus: next => (current = next),
    publishStatus(next) {
      current = statusSchema.parse(next);
      for (const push of [...subscribers['status.changed']]) push({ data: { status: current } });
    },
    publishActivity(entry) {
      const data = sessionActivitySchema.parse(entry);
      for (const push of [...subscribers.activity]) push({ data });
    },
    command(match, input) {
      const command = registered.layers.flatMap(factory => factory().commands ?? []).find(match);
      assert.ok(command, 'The command is registered.');
      return command.run(input);
    },
  };
}

// `waitForFrame` stops once nothing is scheduled, which happens while a lazy view still loads.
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

async function mount(fake, render, width, height) {
  const rendered = await testRender(() => jsx('box', { width, children: render() }), { width, height });
  fake.setRenderer(rendered.renderer);
  teardown.push(() => rendered.renderer.destroy());
  return rendered;
}

async function start(options) {
  const fake = host(options);
  const cleanup = await plugin.setup(fake.context);
  teardown.push(() => cleanup?.());
  return fake;
}

const output = render =>
  createComponent(PluginOutput, {
    get children() {
      return render();
    },
  });

// Mounts claims as the host's slot does (packages/tui/src/plugin/render.tsx); the returned
// setter switches the session through the slot input.
async function renderSlots(fake, paths, initial) {
  const [input, setInput] = createStore({ ...initial });
  const claims = paths.map(path => fake.registered.slots.find(item => item.append === path));
  const render = () => claims.map(claim => output(() => createComponent(claim.render, mergeProps(input))));
  return { rendered: await mount(fake, render, 60, 12), setInput };
}

function renderDialog(fake, width = 80) {
  assert.ok(fake.registered.dialog, 'The command shows a host dialog.');
  return mount(fake, () => output(() => fake.registered.dialog()), width, 30);
}

const memory = command => command.slash?.name === 'memory';

test('the footer shows the memory counter, follows status events and switches with the session', async () => {
  const fake = await start({ statusAnswer: status({ pendingTokens: 9_345, observationTokens: 3_000 }) });
  const { rendered, setInput } = await renderSlots(fake, ['prompt.footer.status'], { sessionID: 'ses_a' });
  await frameMatching(rendered, frame => frame.includes('memory 9.3k/60k'));
  fake.publishStatus(status({ pendingTokens: 70_000, phase: 'observing', bufferedChunks: 1 }));
  await frameMatching(rendered, frame => frame.includes('memory 70k/60k ↓ observing'));
  fake.publishStatus(status({ managed: false, reason: 'backlog' }));
  const frame = await frameMatching(rendered, frame => frame.includes('memory: off (run /memory attach)'));
  assert.equal(frame.split('\n').filter(line => line.includes('memory')).length, 1);

  fake.setStatus(status({ managed: false, reason: 'child' }, 'ses_b'));
  setInput('sessionID', 'ses_b');
  await frameMatching(rendered, frame => frame.includes('memory: off (subagent)'));
});

test('a project without the server part shows no footer, and /memory says how to install it', async () => {
  const missing = { type: 'rpc.unavailable', message: 'RPC is unavailable: mastra-om' };
  const fake = await start({ fail: { 'status.get': missing, 'settings.get': missing } });
  const { rendered } = await renderSlots(fake, ['prompt.footer.status'], { sessionID: 'ses_a' });
  await frameMatching(
    rendered,
    () =>
      rendered.renderer.root.findDescendantById('mastra-om-footer') !== undefined && fake.calls.includes('status.get'),
  );
  assert.ok(!(await frameMatching(rendered, () => true)).includes('memory'));

  fake.command(memory, '');
  // The client retries a missing server part for 5 s, as it would a cold location.
  await frameMatching(
    await renderDialog(fake, 100),
    frame =>
      frame.includes('Memory is not installed for this project.') &&
      /Could not load the settings\.\s+Check\s+that\s+@mastra\/opencode/.test(frame),
    8_000,
  );
}, 15_000);

test('the sidebar lists the newest memory events, and a failure toasts once with the model setting', async () => {
  const now = Date.now();
  const fake = await start({ activity: [{ at: now - 5 * 60_000, kind: 'observation', text: 'Observed 14 messages' }] });
  const { rendered } = await renderSlots(fake, ['sidebar.content'], { sessionID: 'ses_a' });
  await frameMatching(rendered, frame => frame.includes('Memory') && frame.includes('5m  Observed 14 messages'));
  const failure = { sessionID: 'ses_a', at: now, kind: 'failure', text: 'Observer failed: 401', role: 'observer' };
  // Two locations forward the same entry.
  fake.publishActivity(failure);
  fake.publishActivity(failure);
  const frame = await frameMatching(rendered, frame => frame.includes('now Observer failed: 401'));
  const lines = frame.split('\n');
  assert.ok(
    lines.findIndex(line => line.includes('Observer failed')) < lines.findIndex(line => line.includes('Observed 14')),
  );
  assert.equal(frame.split('Observer failed').length - 1, 1);
  assert.deepEqual(
    fake.registered.toasts.map(toast => toast.message),
    ['Observer failed: 401. To use another model, set agents.mastra-observer.model in opencode.json.'],
  );
});

test("an activation shows above its session's prompt instead of a toast, and clears after the toast duration", async () => {
  const now = Date.now();
  const fake = await start({ activity: [{ at: now - 60_000, kind: 'activation', text: 'Older activation.' }] });
  const slots = ['session.composer.top', 'sidebar.content'];
  const { rendered } = await renderSlots(fake, slots, { sessionID: 'ses_a' });
  const frame = await frameMatching(rendered, frame => frame.includes('1m  Older activation.'));
  assert.equal(frame.split('Older activation.').length - 1, 1, 'History stays out of the line above the prompt.');
  // Holds the 5 s timer to fire it by hand; Bun's fake timers break OpenTUI's native renderer.
  const held = [];
  const setTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (run, ms, ...rest) => (ms > 4_000 ? held.push(run) : setTimeout(run, ms, ...rest));
  teardown.push(() => (globalThis.setTimeout = setTimeout));
  const text = '6.2k tokens of messages replaced by 0.9k tokens of observations.';
  fake.publishActivity({ sessionID: 'ses_a', at: now, kind: 'activation', text });
  // Neither another session's reflection nor this session's observation replaces the line.
  fake.publishActivity({ sessionID: 'ses_b', at: now, kind: 'reflection', text: 'Elsewhere.' });
  fake.publishActivity({ sessionID: 'ses_a', at: now + 1, kind: 'observation', text: 'Observed.' });
  const count = frame => frame.split('6.2k tokens of messages').length - 1;
  const shown = await frameMatching(rendered, frame => count(frame) === 2 && frame.includes('Observed.'));
  assert.doesNotMatch(shown, /Elsewhere/);
  assert.equal(shown.split('\n')[0].indexOf('6.2k tokens of messages'), 3);
  assert.equal(held.length, 1);
  held[0]();
  await frameMatching(rendered, frame => count(frame) === 1);
  assert.deepEqual(fake.registered.toasts, []);
});

test('/memory opens the settings dialog, shows the models, and right raises the threshold', async () => {
  const fake = await start();
  fake.command(memory, '');
  const rendered = await renderDialog(fake);
  await frameMatching(
    rendered,
    frame =>
      /Messages before observation\s+60k\s*\n/.test(frame) &&
      frame.includes('Observer: anthropic/claude-haiku-5-5') &&
      frame.includes('openai/gpt-luna') &&
      /Memory is on\. Messages 0 of 60k, observations 0 of 40k\.\s+Thresholds/.test(frame) &&
      frame.includes('m observations') &&
      frame.includes('agents.mastra-observer.model'),
  );
  fake.command(command => command.bind === 'right');
  await frameMatching(rendered, frame => /Messages before observation\s+80k \(changed here/.test(frame));
  assert.deepEqual(
    fake.calls.filter(call => Array.isArray(call)),
    [['settings.set', { messageTokens: 80_000 }]],
  );
  // Fetched once on open and once after the save, so the footer shows the new capacity.
  assert.equal(fake.calls.filter(call => call === 'status.get').length, 2);
});

test('the editor reopened after a reset opens empty, and accepting it saves no override', async () => {
  const fake = await start();
  fake.command(memory, '');
  let rendered = await renderDialog(fake);
  await frameMatching(rendered, frame => /Messages before observation\s+60k\s*\n/.test(frame));
  fake.command(command => command.bind === 'right');
  await frameMatching(rendered, frame => /Messages before observation\s+80k \(changed here/.test(frame));
  const answer = async text => {
    const opened = fake.registered.prompts.length;
    fake.registered.answers.push(text);
    // The newest dialog's command: a reopened dialog adds its own layer.
    const commands = fake.registered.layers.flatMap(factory => factory().commands ?? []);
    commands.findLast(command => command.title === 'Type a value').run();
    await frameMatching(rendered, () => fake.registered.prompts.length > opened);
    return fake.registered.prompts.at(-1);
  };

  assert.equal((await answer('')).value, '80000');
  rendered = await renderDialog(fake);
  await frameMatching(rendered, frame => /Messages before observation\s+60k\s*\n/.test(frame));
  assert.equal((await answer('')).value, '');
  await frameMatching(rendered, () => fake.calls.filter(call => Array.isArray(call)).length === 3);

  // An override equal to the default, as another project with that default saved it, stays when accepted.
  rendered = await renderDialog(fake);
  await frameMatching(rendered, frame => /Messages before observation\s+60k\s*\n/.test(frame));
  await answer('60000');
  rendered = await renderDialog(fake);
  await frameMatching(rendered, frame => /Messages before observation\s+60k \(changed here/.test(frame));
  assert.equal((await answer(options => options.value)).value, '60000');
  await frameMatching(rendered, () => fake.calls.filter(call => Array.isArray(call)).length === 5);
  assert.deepEqual(
    fake.calls.filter(call => Array.isArray(call)),
    [
      ['settings.set', { messageTokens: 80_000 }],
      ['settings.set', { messageTokens: null }],
      ['settings.set', { messageTokens: null }],
      ['settings.set', { messageTokens: 60_000 }],
      ['settings.set', { messageTokens: 60_000 }],
    ],
  );
});

test('an inert server part shows memory: off, one toast, and its message in /memory', async () => {
  const message = 'observation.messageTokens must be at least 5,000';
  const fake = await start({
    statusAnswer: status({ managed: false, reason: 'invalid-options', lastError: { message, at: 1 } }),
    fail: { 'settings.get': { type: 'rpc.internal', message: 'RPC call failed' } },
  });
  for (const sessionID of ['ses_a', 'ses_b']) {
    const { rendered } = await renderSlots(fake, ['prompt.footer.status'], { sessionID });
    await frameMatching(rendered, frame => frame.includes('memory: off (fix plugin options)'));
  }
  assert.deepEqual(
    fake.registered.toasts.map(toast => toast.message),
    [`Memory is off. ${message}.`],
  );

  fake.command(memory, undefined);
  const frame = await frameMatching(
    await renderDialog(fake, 100),
    frame =>
      frame.includes(message) &&
      frame.includes('plugin options in opencode.json are invalid') &&
      frame.includes('Could not load the settings.'),
  );
  // A failed call is not a missing plugin, so no pointer at the plugin list.
  assert.doesNotMatch(frame, /Check\s+that/);
});

test('/memory view shows the observations and the current task', async () => {
  const fake = await start({
    observations: {
      sessionID: 'ses_a',
      observations:
        'Date: Dec 11, 2026\n* 🔴 (14:33) User wants the footer on one line\n  * -> ran the render tests\n' +
        `* 🟡 (14:34) Dotted ${'long '.repeat(16)}dottedtail\n* ✅ (14:35) Closed ${'long '.repeat(16)}donetail`,
      currentTask: '- Primary: write the render tests',
      suggestedResponse: 'Run them.',
      observationTokens: 1_200,
      generation: 1,
    },
  });
  fake.command(memory, 'view');
  const frame = await frameMatching(
    await renderDialog(fake),
    frame =>
      frame.includes('● 14:33 User wants the footer on one line') &&
      frame.includes('- Primary: write the render tests') &&
      frame.includes('1.2k tokens, reflected 1x') &&
      frame.includes('up/down scroll'),
  );
  // The date alone, the step one level in with `-`, the current task after the observations.
  const lines = frame.split('\n');
  const row = text => lines.findIndex(line => line.includes(text));
  const column = text => lines[row(text)].indexOf(text);
  assert.equal(column('- ran the render tests'), column('Dec 11, 2026') + 2);
  assert.equal(column('●'), column('Dec 11, 2026'));
  // Wrapped lines of a completed item hang where those of a dotted one do.
  assert.equal(column('donetail'), column('dottedtail'));
  assert.ok(row('Current task') > row('ran the render tests'));
  // A blank line between the two blocks, their text in one column.
  assert.equal(row('Suggested response'), row('- Primary') + 2);
  assert.equal(column('- Primary'), column('Run them.'));
  assert.doesNotMatch(frame, /\* |Date:|->|\(14:33\)|^\s*Observations\s*$/m);
});
