import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, reply, resourceId, startTestPlatform } from './test-server.js';
import { renderApp } from './test-terminal.js';
import type { TestApp } from './test-terminal.js';

const apps: TestApp[] = [];
const track = (app: TestApp) => (apps.push(app), app);

let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
});

async function openAgent(name: string) {
  server = await startTestPlatform();
  const app = track(renderApp({ platform: server.platform, resourceId }));
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await vi.waitFor(() => expect(app.lastFrame()).toContain("doesn't say how to start Mastra Code"));
  app.stdin.write('\x01');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Support'));
  app.stdin.write(name);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('1 of 2'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Ready'));
  return app;
}

async function submit(app: TestApp, text: string) {
  app.stdin.write(text);
  await vi.waitFor(() => expect(app.lastFrame()).toContain(text));
  app.stdin.write('\r');
}

describe('Managed agent workspace', () => {
  it('opens projects and agents, sends a message, and restores the persisted conversation after switching threads', async () => {
    const app = await openAgent('Support');
    await submit(app, 'Hello from the terminal');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(reply));
    expect(app.lastFrame()?.match(/Hello from the terminal/g)).toHaveLength(1);
    const agent = await server!.platform.getProject(projectId).getAgent('support');
    const { threads } = await agent.listThreads({ resourceId });
    expect(threads).toHaveLength(1);
    const history = await agent.listMessages(threads[0]!.id, { resourceId });
    expect(JSON.stringify(history)).toContain('Hello from the terminal');
    expect(JSON.stringify(history)).toContain(reply);
    app.stdin.write('\x0e'); // Ctrl+N
    await vi.waitFor(() => {
      expect(app.lastFrame()).toContain('Ready');
      expect(app.lastFrame()).not.toContain(reply);
    });
    app.stdin.write('\t');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('▸ + New thread'));
    app.stdin.write('\x1b[B');
    await vi.waitFor(() => expect(app.lastFrame()).not.toContain('▸ + New thread'));
    app.stdin.write('\r');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(reply));
    expect(app.lastFrame()?.match(/Hello from the terminal/g)).toHaveLength(1);
    // Stored sends come back as user signals; they restore as the user's own message, not a "signal" entry.
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).not.toMatch(/\bsignal\b/i);
  });

  it('does not cancel a background turn when leaving the agent workspace', async () => {
    const app = await openAgent('Support');
    await submit(app, 'wait-for-release');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Running'));
    const agent = await server!.platform.getProject(projectId).getAgent('support');
    const { threads } = await agent.listThreads({ resourceId });
    app.stdin.write('\x01'); // Ctrl+A
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Managed agents'));
    server!.release();
    await vi.waitFor(async () =>
      expect(JSON.stringify(await agent.listMessages(threads[0]!.id, { resourceId }))).toContain(reply),
    );
    expect(app.lastFrame()).not.toContain(reply);
  });

  // The approval card renders under the pending tool row, as in Mastra Code.
  const pendingApproval = (app: TestApp) => {
    const frame = app.lastFrame();
    expect(frame).toContain('▐publish▌');
    expect(frame).toContain('Allow?');
    expect(frame.indexOf('Allow?')).toBeGreaterThan(frame.indexOf('▐publish▌'));
  };

  it.each([
    { answer: '/approve approve-publish', executions: 1 },
    { answer: '/decline approve-publish', executions: 0 },
    { answer: 'y', executions: 1 },
    { answer: 'n', executions: 0 },
    { answer: 'click Approve', executions: 1 },
    { answer: 'click Decline', executions: 0 },
  ])(
    'recovers pending approvals and honors $answer without executing unapproved tools',
    async ({ answer, executions }) => {
      const app = await openAgent('Publisher');
      await submit(app, 'Publish the document');
      await vi.waitFor(() => pendingApproval(app));
      expect(server!.approved()).toBe(0);
      await submit(app, '/reconnect');
      await vi.waitFor(() => pendingApproval(app));
      expect(server!.approved()).toBe(0);
      if (answer.startsWith('/')) await submit(app, answer);
      else if (answer.startsWith('click ')) {
        // The pending tool's buttons lead the row under the conversation.
        const label = answer.slice('click '.length);
        const lines = app.lastFrame().split('\n');
        const row = lines.findIndex(line => /Approve y {3}Decline n/.test(line));
        const col = lines[row]!.indexOf(` ${label}`) + 1;
        app.stdin.write(`\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`);
      } else app.stdin.write(answer);
      await vi.waitFor(() => expect(app.lastFrame()).toContain(reply));
      expect(server!.approved()).toBe(executions);
      expect(app.lastFrame()).not.toContain('Allow?');
      if (!executions) expect(app.lastFrame()).toContain('▐publish▌ ✗');
      if (!executions) expect(app.lastFrame()).toContain('│ Declined');
      else expect(app.lastFrame()).toContain('│ published: true');
    },
  );

  it('types y and n into the prompt instead of answering once a message is started', async () => {
    const app = await openAgent('Publisher');
    await submit(app, 'Publish the document');
    await vi.waitFor(() => pendingApproval(app));
    app.stdin.write('only ');
    app.stdin.write('y');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('→ only y'));
    expect(server!.approved()).toBe(0);
    pendingApproval(app);
  });
});
