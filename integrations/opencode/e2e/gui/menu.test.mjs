import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { button, createServer, session, startGui, status, until } from './harness.mjs';

// The pill menu, the observations dialog and the settings page in jsdom, with the app's components
// as plain elements. The attach guard and the failure texts are tested in src/ui.

let gui;
afterEach(() => gui?.dispose());

async function openMenu(handlers, options = {}) {
  const server = createServer({ handlers, ...options });
  gui = startGui({ routed: session(server, 'ses_a') });
  await until(() => gui.show(), 'the pill');
  return { server, menu: gui.openMenu() };
}

describe('memory menu', () => {
  it('shows status, thresholds, models with the config hint, and recent activity', async () => {
    const { menu } = await openMenu({
      'status.get': () => ({
        status: status('ses_a', { phase: 'observing' }),
        activity: [
          { at: Date.now() - 120000, kind: 'observation', text: 'Observed 14 messages' },
          { at: Date.now(), kind: 'failure', text: 'Reflector timed out', role: 'reflector' },
        ],
      }),
    });
    const text = await until(
      () => menu.container.textContent.includes('Memory is on.') && menu.container.textContent,
      'the summary',
    );
    expect(text).toContain('Memory is on. Messages 12.3k of 60k, observations 8k of 40k.');
    expect(text).not.toContain('Messages before observation');
    expect(text).toContain('anthropic/claude-haiku-5-5');
    expect(text).toContain('not used yet');
    expect(text).toContain('The Observer is writing observations. Requests wait until it finishes.');
    expect(text).toContain(
      'Set agents.mastra-observer.model and agents.mastra-reflector.model in opencode.json to change them.',
    );
    expect(text).toContain(
      'Reflector timed outTo use another model, set agents.mastra-reflector.model in opencode.json.',
    );
    expect(text.indexOf('Reflector timed out')).toBeLessThan(text.indexOf('Observed 14 messages'));
  });

  it('clears memory only after the user confirms', async () => {
    const { server, menu } = await openMenu({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      clear: () => ({}),
    });
    const clear = await until(() => button(menu.container, 'Clear'), 'the clear button');
    clear.click();
    await until(() => gui.asked.length === 1, 'the confirmation');
    expect(menu.closed()).toBe(true);
    expect(gui.asked[0]).toMatchObject({ title: 'Clear memory?', confirm: 'Clear', danger: true });
    await sleep(20);
    expect(server.calls.some(call => call.method === 'clear')).toBe(false);

    gui.replies.push(true);
    clear.click();
    await until(() => gui.toasts.length === 1, 'the toast');
    expect(server.calls.find(call => call.method === 'clear')?.location).toEqual({ directory: '/repo' });
    expect(gui.toasts[0]).toMatchObject({ title: 'Memory cleared', variant: 'success' });
  });

  it('offers attach for a backlog session and says when attaching is not available', async () => {
    const { menu } = await openMenu({
      'status.get': () => ({ status: status('ses_a', { managed: false, reason: 'backlog' }), activity: [] }),
      attach: () => {
        throw {
          type: 'unavailable',
          message: 'unavailable',
          data: { reason: 'Memory is off. Attach is not supported.' },
        };
      },
    });
    expect(gui.show().label).toBe('memory: off (attach from the menu)');
    const attach = await until(() => button(menu.container, 'Attach'), 'the attach button');
    expect(button(menu.container, 'Clear')).toBeUndefined();
    attach.click();
    await until(() => gui.toasts.length === 1, 'the toast');
    expect(gui.toasts[0]).toEqual({
      title: 'Attaching is not available',
      description: 'Memory is off. Attach is not supported.',
      icon: 'warning',
    });
  });

  it('opens the observations with the current task and suggested response', async () => {
    const { server, menu } = await openMenu({
      'status.get': () => ({ status: status('ses_a'), activity: [] }),
      'observations.get': () => ({
        sessionID: 'ses_a',
        observations: 'Date: Dec 11, 2026\n* 🔴 (14:33) User wants the GUI pill\n  * -> asked for one row',
        currentTask: 'Write the desktop part',
        suggestedResponse: 'Ask for review',
        observationTokens: 4200,
        generation: 1,
      }),
    });
    (await until(() => button(menu.container, 'View'), 'the view button')).click();
    const dialog = await until(() => document.querySelector('[role="dialog"]'), 'the dialog');
    await until(() => dialog.textContent.includes('Write the desktop part'), 'the record');
    expect(dialog.textContent).toContain('Memory observations');
    expect(dialog.textContent).toContain('4.2k tokens, reflected 1x');
    expect([...dialog.querySelectorAll('li')].map(item => item.textContent)).toEqual([
      'Dec 11, 2026',
      '● 14:33 User wants the GUI pill',
      '- asked for one row',
    ]);
    expect(dialog.querySelector('.mastra-om-high')?.textContent).toBe('● ');
    // The current task and suggested response follow, collapsed.
    const more = dialog.querySelector('details');
    expect(more.open).toBe(false);
    expect(more.textContent).toContain('Suggested responseAsk for review');
    expect(server.calls.find(call => call.method === 'observations.get')?.location).toEqual({ directory: '/repo' });
  });

  it("offers Settings only for a session on this computer's server", async () => {
    const { menu } = await openMenu({ 'status.get': () => ({ status: status('ses_a'), activity: [] }) });
    (await until(() => button(menu.container, 'Settings'), 'the settings button')).click();
    expect(gui.settings).toEqual(['mastra-om']);
    gui.dispose();

    const remote = createServer({
      id: 'http://remote',
      builtin: false,
      handlers: { 'status.get': () => ({ status: status('ses_r'), activity: [] }) },
    });
    gui = startGui({ servers: [createServer(), remote], routed: session(remote, 'ses_r') });
    await until(() => gui.show(), 'the remote pill');
    const remoteMenu = gui.openMenu();
    await until(() => button(remoteMenu.container, 'View'), 'the remote menu');
    expect(button(remoteMenu.container, 'Settings')).toBeUndefined();
  });
});

describe('settings page', () => {
  const values = () => ({ messageTokens: 60000, observationTokens: 40000 });

  it('loads the thresholds, saves one and refreshes the pill', async () => {
    let stored = values();
    const { server } = await openMenu({
      'status.get': () => ({ status: status('ses_a', { messageThreshold: stored.messageTokens }), activity: [] }),
      // As an older server answers: no `overridden`.
      'settings.get': () => ({ values: stored, defaults: values() }),
      'settings.set': input => {
        stored = { ...stored, ...input };
        return { values: stored, defaults: values(), overridden: Object.keys(input) };
      },
    });
    const page = gui.openSettings();
    const input = await until(() => page.querySelector('input[aria-label="Messages before observation"]'), 'the row');
    expect(input.value).toBe('60000');
    input.value = '30000';
    input.dispatchEvent(new Event('input'));
    button(input.parentElement, 'Save').click();
    const saved = 'unless its plugin options set another value. Changed here.';
    await until(() => page.textContent.includes(saved), 'the saved value');
    expect(server.calls.find(call => call.method === 'settings.set')?.input).toEqual({ messageTokens: 30000 });
    // An idle session sends no event; the save fetches its status again.
    await until(() => gui.show()?.label === '12.3k/30k', 'the refreshed pill');
  });

  // The client retries a missing server part for 5 s, as it would a cold location.
  it("says memory is not installed on this computer's server", async () => {
    const server = createServer({ serverPart: false });
    gui = startGui({ routed: session(server, 'ses_a') });
    const page = gui.openSettings();
    const installed = () => page.textContent.includes("Memory is not installed on this computer's server.");
    await until(installed, 'the text', 8_000);
  }, 10_000);
});
