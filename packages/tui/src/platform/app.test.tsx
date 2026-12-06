import { MastraPlatform } from '@mastra/platform';
import type { PlatformProject } from '@mastra/platform';
import { createTestRenderer } from '@opentui/core/testing';
import type { TestRendererSetup } from '@opentui/core/testing';
import { createRoot } from '@opentui/react';
import type { Root } from '@opentui/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PlatformApp } from './app';
import { PlatformAuth } from './auth';
import type { Credentials } from './auth';

const creds: Credentials = {
  token: 'tok',
  user: { id: 'user-1', email: 'ada@example.com', firstName: 'Ada', lastName: null },
  organizationId: 'org-1',
};
const seed = (): PlatformProject[] => [
  { id: 'p1', name: 'Support Agents', slug: 'support-agents', organizationId: 'org-1' },
  { id: 'p2', name: 'Classifier Live', slug: 'classifier-live', organizationId: 'org-1' },
];

/** A Platform that keeps projects in memory, reached through the real MastraPlatform client. */
function fakePlatformServer() {
  const projects = seed();
  const created: unknown[] = [];
  const agents: Record<string, Record<string, { name: string; instructions: string }>> = {
    p1: { 'agent-1': { name: 'Billing Bot', instructions: 'Help with billing.' } },
  };
  const createdAgents: unknown[] = [];
  const agentsSetUp: string[] = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (url.pathname === '/v1/server/projects' && method === 'GET') return json({ projects });
    if (url.pathname === '/v1/projects' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { name: string };
      created.push(body);
      const project = { id: `p${projects.length + 1}`, name: body.name, slug: 'new', organizationId: 'org-1' };
      projects.push(project);
      return json(project);
    }
    const setupPath = url.pathname.match(/^\/v1\/server\/projects\/([^/]+)\/agents\/setup$/);
    if (setupPath && method === 'POST') {
      agentsSetUp.push(setupPath[1]!);
      return json({ ready: true });
    }
    const agentPath = url.pathname.match(/^\/v1\/server\/projects\/([^/]+)\/agents(?:\/([^/]+))?$/);
    if (agentPath) {
      const [, projectId, agentId] = agentPath;
      const inProject = (agents[projectId!] ??= {});
      if (!agentId && method === 'GET') return json(inProject);
      if (!agentId && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; instructions: string };
        createdAgents.push({ projectId, name: body.name, instructions: body.instructions });
        const id = `agent-${Object.keys(inProject).length + 1}`;
        inProject[id] = { name: body.name, instructions: body.instructions };
        return json({ id, name: body.name });
      }
      if (agentId && method === 'GET' && inProject[agentId]) return json({ ...inProject[agentId], tools: {} });
    }
    if (url.pathname.endsWith('/threads/subscribe')) {
      return new Response(
        new ReadableStream({
          start(controller) {
            const history = { type: 'thread-history', runId: 'r', from: 'AGENT', payload: { messages: [] } };
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(history)}\n\n`));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch, created, createdAgents, agentsSetUp };
}

/** Stands in for the browser and ~/.mastra/credentials.json; projects go through the real Platform client. */
class FakeAuth extends PlatformAuth {
  readonly server = fakePlatformServer();
  startLogin = vi.fn(async () => ({
    url: 'http://login.test',
    browserOpened: false,
    credentials: Promise.resolve(creds),
    complete: () => false,
    cancel() {},
  }));
  constructor(private saved: Credentials | null) {
    super();
  }
  override async restore() {
    return this.saved;
  }
  override platform(c: Credentials) {
    return new MastraPlatform({
      apiUrl: 'http://platform.test',
      accessToken: c.token,
      organizationId: c.organizationId,
      fetch: this.server.fetch,
    });
  }
}

const open: { root: Root; t: TestRendererSetup }[] = [];
afterEach(async () => {
  for (const { root, t } of open.splice(0)) {
    root.unmount();
    await t.dispose();
  }
});

async function start(auth: FakeAuth) {
  const t = await createTestRenderer({ width: 100, height: 30, exitOnCtrlC: false });
  const root = createRoot(t.renderer);
  root.render(<PlatformApp auth={auth} onExit={() => {}} />);
  open.push({ root, t });
  const screen = async (text: string) => {
    let frame = '';
    await vi.waitFor(
      async () => {
        await t.renderOnce();
        frame = t.captureCharFrame();
        expect(frame).toContain(text);
      },
      { timeout: 3000 },
    );
    return frame;
  };
  return { t, screen };
}

describe('PlatformApp home screen', () => {
  it('shows the logo and waits for Enter before starting browser sign-in', async () => {
    const auth = new FakeAuth(null);
    const { t, screen } = await start(auth);

    const frame = await screen('Press Enter to sign in and get started');
    expect(frame).toContain('Welcome to Mastra');
    expect(frame).toContain('⣿⣿⣿⣿⣿⣿');
    await new Promise(r => setTimeout(r, 100));
    expect(auth.startLogin).not.toHaveBeenCalled();

    t.mockInput.pressEnter();
    await screen('Support Agents');
    expect(auth.startLogin).toHaveBeenCalledOnce();
  });

  it('offers to continue as the saved user without opening the browser', async () => {
    const auth = new FakeAuth(creds);
    const { t, screen } = await start(auth);

    await screen('jump back in as ada@example.com');
    t.mockInput.pressEnter();
    await screen('Support Agents');
    expect(auth.startLogin).not.toHaveBeenCalled();
  });

  it('creates a project by name and opens it', async () => {
    const auth = new FakeAuth(creds);
    const { t, screen } = await start(auth);

    await screen('jump back in');
    t.mockInput.pressEnter();
    await screen('Create a new project');
    t.mockInput.pressEnter();
    await screen('What should we call your new project?');
    await t.mockInput.typeText('Launch Pad');
    t.mockInput.pressEnter();

    await screen("Launch Pad doesn't have any agents yet");
    expect(auth.server.created).toEqual([{ name: 'Launch Pad' }]);
    expect(auth.server.agentsSetUp).toEqual(['p3']);
  });
});

describe('PlatformApp agents', () => {
  async function openProject(name: string, auth = new FakeAuth(creds)) {
    const { t, screen } = await start(auth);
    await screen('jump back in');
    t.mockInput.pressEnter();
    await screen(name);
    if (name === 'Classifier Live') t.mockInput.pressArrow('down');
    t.mockInput.pressArrow('down');
    t.mockInput.pressEnter();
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
    await t.mockInput.typeText('Sorter');
    t.mockInput.pressEnter();
    await screen('What should Sorter do?');
    await t.mockInput.typeText('Label incoming tickets.');
    t.mockInput.pressEnter();

    await screen('Classifier Live / Sorter');
    expect(auth.server.createdAgents).toEqual([
      { projectId: 'p2', name: 'Sorter', instructions: 'Label incoming tickets.' },
    ]);
  });

  it('creates another agent from the agent list, and esc steps back', async () => {
    const { t, screen } = await openProject('Support Agents');
    await screen('Billing Bot');
    t.mockInput.pressEnter();
    await screen('What should we call your agent?');
    await t.mockInput.typeText('Refunds');
    t.mockInput.pressEnter();
    await screen('What should Refunds do?');
    t.mockInput.pressEscape();
    await screen('What should we call your agent?');
    t.mockInput.pressEscape();
    await screen('Billing Bot');
  });
});
