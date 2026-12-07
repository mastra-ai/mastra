import { TUI } from '@earendil-works/pi-tui';
import { FakeAuth, testCredentials as creds } from '@mastra/surface-engine/platform/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { frame, screen as waitFor, TestTerminal } from '../test-terminal';
import { PlatformApp } from './app';

const open: PlatformApp[] = [];
afterEach(() => {
  for (const app of open.splice(0)) app.dispose();
});

async function start(auth: FakeAuth) {
  const t = new TestTerminal();
  const tui = new TUI(t);
  const app = new PlatformApp(tui, auth, () => {});
  open.push(app);
  tui.start();
  void app.start();
  return { t, tui, screen: (text: string) => waitFor(tui, text) };
}

describe('PlatformApp home screen', () => {
  it('centers the home screen vertically in the terminal', async () => {
    const { tui, screen } = await start(new FakeAuth(creds));
    await screen('jump back in');
    const lines = frame(tui).split('\n');
    const first = lines.findIndex(l => l.trim());
    const below = 30 - lines.length;
    expect(first).toBeGreaterThan(5);
    expect(Math.abs(first - below)).toBeLessThanOrEqual(2);
  });

  it('shows the logo and waits for Enter before starting browser sign-in', async () => {
    const auth = new FakeAuth(null);
    const { t, screen } = await start(auth);

    const frame = await screen('Press Enter to sign in and get started');
    expect(frame).toContain('Welcome to Mastra');
    expect(frame).toContain('⣿⣿⣿⣿⣿⣿');
    await new Promise(r => setTimeout(r, 100));
    expect(auth.loginCount).toBe(0);

    t.enter();
    await screen('Support Agents');
    expect(auth.loginCount).toBe(1);
  });

  it('offers to continue as the saved user without opening the browser', async () => {
    const auth = new FakeAuth(creds);
    const { t, screen } = await start(auth);

    await screen('jump back in as ada@example.com');
    t.enter();
    await screen('Support Agents');
    expect(auth.loginCount).toBe(0);
  });

  it('creates a project by name and opens it', async () => {
    const auth = new FakeAuth(creds);
    const { t, screen } = await start(auth);

    await screen('jump back in');
    t.enter();
    await screen('Create a new project');
    t.enter();
    await screen('What should we call your new project?');
    t.type('Launch Pad');
    t.enter();

    await screen("Launch Pad doesn't have any agents yet");
    expect(auth.server.created).toEqual([{ name: 'Launch Pad' }]);
    expect(auth.server.agentsSetUp).toEqual(['p3']);
  });
});

describe('PlatformApp agents', () => {
  async function openProject(name: string, auth = new FakeAuth(creds)) {
    const { t, screen } = await start(auth);
    await screen('jump back in');
    t.enter();
    await screen(name);
    if (name === 'Classifier Live') t.down();
    t.down();
    t.enter();
    return { t, screen, auth };
  }

  it('lists existing agents alongside the option to create one', async () => {
    const { screen } = await openProject('Support Agents');
    const frame = await screen('Who would you like to talk to in Support Agents?');
    expect(frame).toContain('Create a new agent');
    expect(frame).toContain('Billing Bot');
  });

  it('asks to create an agent when the project has none, then opens a chat with it', async () => {
    const { t, screen, auth } = await openProject('Classifier Live');
    await screen("Classifier Live doesn't have any agents yet");
    await screen('What should we call your agent?');
    t.type('Sorter');
    t.enter();
    await screen('What should Sorter do?');
    t.type('Label incoming tickets.');
    t.enter();

    await screen('Project: Classifier Live');
    expect(auth.server.createdAgents).toEqual([
      { projectId: 'p2', name: 'Sorter', instructions: 'Label incoming tickets.' },
    ]);
  });

  it('creates another agent from the agent list, and esc steps back', async () => {
    const { t, screen } = await openProject('Support Agents');
    await screen('Billing Bot');
    t.enter();
    await screen('What should we call your agent?');
    t.type('Refunds');
    t.enter();
    await screen('What should Refunds do?');
    t.escape();
    await screen('What should we call your agent?');
    t.escape();
    await screen('Billing Bot');
  });
});

describe('PlatformApp threads', () => {
  async function openBillingBot() {
    const auth = new FakeAuth(creds);
    const { t, tui, screen } = await start(auth);
    await screen('jump back in');
    t.enter();
    await screen('Support Agents');
    t.down();
    t.enter();
    await screen('Billing Bot');
    t.down();
    t.enter();
    return { t, tui, screen, auth };
  }

  it('opening an agent resumes the most recent conversation', async () => {
    const { screen, auth } = await openBillingBot();
    await screen('Thread: Refund question');
    expect(auth.server.subscribed.at(-1)).toBe('thread-new');
    expect(auth.server.threadQueries.at(-1)).toMatchObject({ agentId: 'agent-1', resourceId: creds.user.id });
  });

  it('/threads lists past conversations newest first and switches to one', async () => {
    const { t, screen, auth } = await openBillingBot();
    await screen('Thread: Refund question');
    t.type('/threads');
    t.enter();
    const frame = await screen('Pick up where you left off with Billing Bot?');
    expect(frame.indexOf('Refund question')).toBeLessThan(frame.indexOf('Invoice copy'));
    expect(frame).toContain('5m ago');
    expect(frame).toContain('3d ago');

    t.down();
    t.down();
    t.enter();
    await screen('Thread: Invoice copy');
    expect(auth.server.subscribed.at(-1)).toBe('thread-old');
  });

  it('/new starts a fresh conversation, and esc on the list goes back to agents', async () => {
    const { t, tui, screen } = await openBillingBot();
    await screen('Thread: Refund question');
    t.type('/new');
    t.enter();
    await vi.waitFor(() => {
      const id = frame(tui).match(/Thread: ([0-9a-f-]{36})/)?.[1];
      expect(id).toBeDefined();
    });

    t.type('/threads');
    t.enter();
    await screen('Pick up where you left off with Billing Bot?');
    t.escape();
    await screen('Who would you like to talk to in Support Agents?');
  });
});
