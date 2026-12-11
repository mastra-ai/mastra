import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { button, createServer, session, startGui, status, until } from './harness.mjs';

// The built bundle's pill menu, observations dialog and settings page rendered in jsdom, with the
// app's components replaced by plain elements, driven as a user would.

let gui;
afterEach(() => gui?.dispose());

/** Starts the GUI on the app's own server, routed to `ses_a` at `/repo`. */
async function start(handlers, options = {}) {
  const server = createServer({ handlers, ...options });
  gui = startGui({ routed: session(server, 'ses_a') });
  await until(() => gui.show() ?? server.calls.length > 0, 'the first status call');
  return server;
}

/** Opens the menu once the pill shows. */
async function openMenu() {
  await until(() => gui.show(), 'the pill');
  return gui.openMenu();
}

describe('memory menu', () => {
  it('shows status, thresholds, models with the config hint, and recent activity', async () => {
    await start({
      'status.get': () => ({
        status: status('ses_a', { phase: 'observing' }),
        activity: [
          { at: Date.now() - 120000, kind: 'observation', text: 'Observed 14 messages' },
          { at: Date.now(), kind: 'failure', text: 'Reflector timed out', role: 'reflector' },
        ],
      }),
    });
    const { container } = await openMenu();
    await until(() => container.textContent.includes('Memory is on:'), 'the summary');
    const text = container.textContent;

    expect(text).toContain('Memory is on: 20.3/100k 20%, observing');
    expect(text).toContain('Messages before observation12.3k of 60k');
    expect(text).toContain('Observations before reflection8k of 40k');
    expect(text).toContain('anthropic/claude-haiku-5-5');
    expect(text).toContain('set on first use');
    expect(text).toContain('Set agents.observer.model and agents.reflector.model in opencode.json to change them.');
    expect(text).toContain('Reflector timed outTo use another model, set agents.reflector.model in opencode.json.');
    // Newest first.
    expect(text.indexOf('Reflector timed out')).toBeLessThan(text.indexOf('Observed 14 messages'));
    expect(gui.show().tone).toBe('danger');
  });

  it('clears memory only after the user confirms', async () => {
    const server = await start({ 'status.get': () => ({ status: status('ses_a'), activity: [] }), clear: () => ({}) });
    const menu = await openMenu();
    const clear = await until(() => button(menu.container, 'Clear memory'), 'the clear button');

    clear.click();
    await until(() => gui.asked.length === 1, 'the confirmation');
    expect(menu.closed()).toBe(true);
    expect(gui.asked[0]).toEqual({
      title: 'Clear memory?',
      description: 'This deletes the observations of this session. The conversation stays as it is.',
      confirm: 'Clear',
      danger: true,
    });
    await sleep(20);
    expect(server.calls.some(call => call.method === 'clear')).toBe(false);

    gui.replies.push(true);
    clear.click();
    await until(() => gui.toasts.length === 1, 'the toast');
    expect(server.calls.find(call => call.method === 'clear')).toEqual({
      method: 'clear',
      input: { sessionID: 'ses_a' },
      location: { directory: '/repo' },
    });
    expect(gui.toasts[0]).toMatchObject({ title: 'Memory cleared', variant: 'success' });
  });

  it("reports a failed clear with the server part's reason", async () => {
    await start({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      clear: () => {
        throw { type: 'unavailable', message: 'unavailable', data: { reason: 'Memory is off. The database did not open.' } };
      },
    });
    const menu = await openMenu();
    gui.replies.push(true);
    (await until(() => button(menu.container, 'Clear memory'), 'the clear button')).click();
    await until(() => gui.toasts.length === 1, 'the toast');
    expect(gui.toasts[0]).toEqual({
      title: 'Could not clear memory',
      description: 'Memory is off. The database did not open.',
      variant: 'error',
    });
  });

  it('offers attach for a backlog session and says when attaching is not available', async () => {
    await start({
      'status.get': () => ({ status: status('ses_a', { managed: false, reason: 'backlog' }), activity: [] }),
      attach: () => {
        throw { type: 'unavailable', message: 'unavailable', data: { reason: 'Memory is off. Attach is not supported.' } };
      },
    });
    const pill = await until(() => gui.show(), 'the pill');
    expect(pill.label).toBe('memory: off (attach from the menu)');
    const menu = gui.openMenu();
    const attach = await until(() => button(menu.container, 'Attach memory'), 'the attach button');
    expect(button(menu.container, 'Clear memory').disabled).toBe(true);

    attach.click();
    await until(() => gui.toasts.length === 1, 'the toast');
    expect(gui.toasts[0]).toEqual({
      title: 'Attaching is not available',
      description: 'Memory is off. Attach is not supported.',
      icon: 'warning',
    });
  });

  it('reports a failed attach once the refreshed status shows it did not start', async () => {
    const server = await start({
      'status.get': () => ({ status: status('ses_a', { managed: false, reason: 'backlog' }), activity: [] }),
      attach: () => {
        throw new Error('socket hang up');
      },
    });
    const menu = await openMenu();
    (await until(() => button(menu.container, 'Attach memory'), 'the attach button')).click();
    await until(() => gui.toasts.length === 1, 'the toast');
    expect(gui.toasts[0]).toEqual({ title: 'Could not attach memory', description: 'socket hang up', variant: 'error' });
    // The status was fetched again before the toast.
    const methods = server.calls.map(call => call.method);
    expect(methods.lastIndexOf('status.get')).toBeGreaterThan(methods.indexOf('attach'));
  });

  it('stays quiet when a failed attach call started attaching after all', async () => {
    let attaching = false;
    await start({
      'status.get': () => ({
        status: status('ses_a', {
          managed: false,
          reason: 'backlog',
          ...(attaching ? { attach: { done: 0, total: 4 } } : {}),
        }),
        activity: [],
      }),
      attach: () => {
        // The server started, then the request timed out on the way back.
        attaching = true;
        throw new Error('request timed out');
      },
    });
    const menu = await openMenu();
    (await until(() => button(menu.container, 'Attach memory'), 'the attach button')).click();
    await until(() => gui.show()?.label === '20.3/100k 20% attaching 0/4', 'the attach progress');
    await sleep(20);
    expect(gui.toasts).toEqual([]);
  });

  it('sends one attach while the first call has not answered', async () => {
    let answer;
    const server = await start({
      'status.get': () => ({ status: status('ses_a', { managed: false, reason: 'backlog' }), activity: [] }),
      attach: () => new Promise(resolve => (answer = resolve)),
    });
    const menu = await openMenu();
    (await until(() => button(menu.container, 'Attach memory'), 'the attach button')).click();
    await until(() => answer, 'the attach call');

    // Reopened before the answer: the action is gone, so a second click cannot send another.
    const again = gui.openMenu();
    await until(() => button(again.container, 'View observations'), 'the reopened menu');
    expect(button(again.container, 'Attach memory')).toBeUndefined();
    answer({});
    await until(() => gui.toasts.length === 1, 'the toast');
    expect(server.calls.filter(call => call.method === 'attach')).toHaveLength(1);
    expect(gui.toasts[0].title).toBe('Attaching memory');
  });

  it('opens the observations with the current task and suggested response', async () => {
    const server = await start({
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
    const menu = await openMenu();
    (await until(() => button(menu.container, 'View observations'), 'the view button')).click();

    const dialog = await until(() => document.querySelector('[role="dialog"]'), 'the dialog');
    await until(() => dialog.textContent.includes('Write the desktop part'), 'the record');
    expect(dialog.textContent).toContain('Memory observations');
    expect(dialog.textContent).toContain('4.2k tokens, reflected 1x');
    expect(dialog.textContent).toContain('Suggested responseAsk for review');
    expect(dialog.querySelector('pre')?.textContent).toBe('Write the desktop part');
    expect(server.calls.find(call => call.method === 'observations.get')?.location).toEqual({ directory: '/repo' });
  });

  it('counts a suggested response alone as something observed', async () => {
    await start({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      'observations.get': () => ({
        sessionID: 'ses_a',
        suggestedResponse: 'Ask for review',
        observationTokens: 0,
        generation: 0,
      }),
    });
    const menu = await openMenu();
    (await until(() => button(menu.container, 'View observations'), 'the view button')).click();
    const dialog = await until(() => document.querySelector('[role="dialog"]'), 'the dialog');
    await until(() => dialog.textContent.includes('Ask for review'), 'the record');
    expect(dialog.textContent).not.toContain('Nothing observed yet.');
  });

  it('says when the observations cannot be loaded', async () => {
    await start({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      'observations.get': () => {
        throw new Error('socket hang up');
      },
    });
    const menu = await openMenu();
    (await until(() => button(menu.container, 'View observations'), 'the view button')).click();
    const dialog = await until(() => document.querySelector('[role="dialog"]'), 'the dialog');
    await until(() => dialog.textContent.includes('Could not load the observations.'), 'the error');
  });

  it("offers Settings only for a session on this computer's server", async () => {
    await start({ 'status.get': () => ({ status: status('ses_a'), activity: [] }) });
    const menu = await openMenu();
    (await until(() => button(menu.container, 'Settings'), 'the settings button')).click();
    expect(gui.settings).toEqual(['mastra-om']);
    gui.dispose();

    const own = createServer();
    const remote = createServer({
      id: 'http://remote',
      builtin: false,
      handlers: { 'status.get': () => ({ status: status('ses_r'), activity: [] }) },
    });
    gui = startGui({ servers: [own, remote], routed: session(remote, 'ses_r') });
    const remoteMenu = await openMenu();
    await until(() => button(remoteMenu.container, 'View observations'), 'the remote menu');
    expect(button(remoteMenu.container, 'Settings')).toBeUndefined();
  });
});

describe('settings page', () => {
  /** The values the fake server stores. */
  const values = () => ({ messageTokens: 60000, observationTokens: 40000 });

  it('loads the thresholds, saves one and refreshes the pill', async () => {
    let stored = values();
    const server = await start({
      'status.get': () => ({ status: status('ses_a', { messageThreshold: stored.messageTokens }), activity: [] }),
      'settings.get': () => ({ values: stored, defaults: values() }),
      'settings.set': input => {
        stored = { ...stored, ...input };
        return { values: stored, defaults: values() };
      },
    });
    await until(() => gui.show()?.label === '20.3/100k 20%', 'the pill');
    const page = gui.openSettings();
    const input = await until(() => page.querySelector('input[aria-label="Messages before observation"]'), 'the row');
    expect(page.textContent).toContain("These thresholds apply to sessions on this computer's server.");
    expect(input.value).toBe('60k');
    expect(page.textContent).not.toContain('agents.observer.model');

    input.value = '30';
    input.dispatchEvent(new Event('input'));
    button(input.parentElement, 'Save').click();
    await until(() => input.value === '30k', 'the saved value');
    expect(server.calls.find(call => call.method === 'settings.set')?.input).toEqual({ messageTokens: 30000 });
    // An idle session sends no event; the save fetches its status again.
    await until(() => gui.show()?.label === '20.3/70k 29%', 'the refreshed pill');
  });

  it("shows the server part's reason when a save is refused", async () => {
    await start({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      'settings.get': () => ({ values: values(), defaults: values() }),
      'settings.set': () => {
        throw { type: 'unavailable', message: 'unavailable', data: { reason: 'Memory is off. The options are invalid' } };
      },
    });
    const page = gui.openSettings();
    const input = await until(() => page.querySelector('input[aria-label="Messages before observation"]'), 'the row');
    input.value = '70k';
    input.dispatchEvent(new Event('input'));
    button(input.parentElement, 'Save').click();
    await until(
      () => page.textContent.includes('Could not save the setting. Memory is off. The options are invalid.'),
      'the error',
    );
  });

  it('refuses a value outside the bounds before calling the server', async () => {
    const server = await start({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      'settings.get': () => ({ values: values(), defaults: values() }),
    });
    const page = gui.openSettings();
    const input = await until(() => page.querySelector('input[aria-label="Messages before observation"]'), 'the row');
    input.value = '1';
    input.dispatchEvent(new Event('input'));
    button(input.parentElement, 'Save').click();
    await until(() => page.textContent.includes('Enter a value from 5k to'), 'the bounds');
    expect(server.calls.some(call => call.method === 'settings.set')).toBe(false);
  });

  it('tells a dropped connection apart from a missing server part', async () => {
    await start({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      'settings.get': () => {
        throw new Error('socket hang up');
      },
    });
    const page = gui.openSettings();
    await until(() => page.textContent.includes('Could not load the settings.'), 'the error');
    expect(page.textContent).not.toContain('@mastra/opencode');
    gui.dispose();

    const missing = createServer({ serverPart: false });
    gui = startGui({ routed: session(missing, 'ses_a') });
    const missingPage = gui.openSettings();
    await until(
      () =>
        missingPage.textContent.includes(
          "Memory is not installed on this computer's server. Add @mastra/opencode to the plugins in opencode.json.",
        ),
      'the not installed text',
    );
  });
});
