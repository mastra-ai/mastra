import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = { escape: '\x1b', up: '\x1b[A', down: '\x1b[B', backspace: '\x7f' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');
/** The section's list (after the rail), one entry per row. */
const list = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.split('│')[1] ?? '');
/** The section's text with layout removed, so a link wrapped over rows reads whole. */
const flat = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.split('│').slice(1).join(''))
    .join('')
    .replace(/\s+/g, '');

async function see(app: TestApp, check: () => void) {
  try {
    await vi.waitFor(check);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function press(app: TestApp, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected));
}

/** Moves the list cursor onto the row whose name matches `name` (a regex fragment). */
async function select(app: TestApp, name: string) {
  const row = new RegExp(`(▸|\\s)● ${name}`);
  await see(app, () => expect(frame(app)).toMatch(row));
  const lines = frame(app).split('\n');
  const target = lines.findIndex(line => row.test(line));
  const cursor = lines.findIndex(line => /▸●/.test(line));
  const step = target > cursor ? keys.down : keys.up;
  for (let i = 0; i < Math.abs(target - cursor); i++) app.stdin.write(step);
  await see(app, () => expect(frame(app)).toMatch(new RegExp(`▸● ${name}`)));
}

async function openConnections(platform?: 'project-token') {
  server = await startTestPlatform();
  const app = renderApp(
    { platform: platform ? server.projectTokenPlatform() : server.platform, resourceId },
    { columns: 120, rows: 40 },
  );
  apps.push(app);
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, '\x01', 'Managed agents');
  await press(app, keys.escape, '↑↓ move');
  await press(app, '6', 'Project, personal and agent-owned');
  await press(app, '\r', /Connect · 4 scopes/);
  server.connections.clearRequests();
  return { app, connections: server.connections };
}

/** Opens a scope's accounts from the scope list. */
async function openScope(app: TestApp, name: string, expected: RegExp) {
  await select(app, name);
  await press(app, '\r', expected);
}

describe('Connections', () => {
  it('keeps project, personal and each agent’s accounts apart, without reading credentials', async () => {
    const { app, connections } = await openConnections();
    expect(frame(app)).toMatch(/● Project\s/);
    expect(frame(app)).toMatch(/● Me\s/);

    await openScope(app, 'Project', /Project · 2 accounts/);
    const project = list(app).join('\n');
    expect(project).toMatch(/Acme Linear\s+linear\s+active/);
    expect(project).toMatch(/Acme Slack\s+slack\s+reauthorize/);
    // Not linked to the project, another user's, or another owner's: none of them belong here.
    for (const hidden of ['acme-org', 'me@acme.test', 'support-bot', 'publisher-bot', 'other@acme.test'])
      expect(project).not.toContain(hidden);
    await select(app, 'Acme Slack');
    expect(frame(app)).toContain('Sign in again with c');

    await press(app, keys.escape, /Connect · 4 scopes/);
    await openScope(app, 'Me', /Me · 1 account\b/);
    expect(list(app).join('\n')).toMatch(/me@acme\.test\s+gmail\s+active/);
    expect(list(app).join('\n')).not.toMatch(/Acme Linear|other@acme|support-bot/);

    await press(app, keys.escape, /Connect · 4 scopes/);
    await openScope(app, 'Agent · Support', /Agent · Support · 1 account/);
    expect(list(app).join('\n')).toMatch(/support-bot\s+github\s+active/);
    expect(list(app).join('\n')).not.toMatch(/publisher-bot|me@acme|Acme Linear/);
    expect(frame(app)).toContain('Project connections it uses are attached in its configuration');

    await press(app, keys.escape, /Connect · 4 scopes/);
    await openScope(app, 'Agent · Publisher', /Agent · Publisher · 1 account/);
    expect(list(app).join('\n')).toMatch(/publisher-bot\s+slack\s+active/);
    expect(list(app).join('\n')).not.toMatch(/support-bot/);

    const requests = connections.requests();
    expect(requests.some(request => request.includes('/credentials'))).toBe(false);
    expect(requests.every(request => request.startsWith('GET '))).toBe(true);
    expect(requests).toContain(`GET /v1/server/projects/${projectId}/connect/connections?agent=support`);
    expect(requests).toContain(`GET /v1/server/projects/${projectId}/connect/connections?agent=publisher`);
    expect(requests).toContain(`GET /v1/server/projects/${projectId}/connect/connections`);
  });

  it('connects an account for an agent through one session, shows its link and follows it to connected', async () => {
    const { app, connections } = await openConnections();
    await openScope(app, 'Agent · Support', /Agent · Support · 1 account/);
    await select(app, '\\+ Connect account');
    await press(app, '\r', /Connect account · \d+ providers/);
    await select(app, 'Linear');

    const release = connections.holdSessions();
    await press(app, '\r', 'Starting a linear connection for Agent · Support');
    // Pressing Enter again, or trying to leave, while the session is being created does nothing.
    app.stdin.write('\r');
    app.stdin.write(keys.escape);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(frame(app)).toContain('Starting a linear connection');
    release();

    await see(app, () => expect(frame(app)).toContain('Connect linear for Agent · Support'));
    const sessions = connections.requests().filter(request => request.startsWith('POST'));
    expect(sessions).toEqual([`POST /v1/server/projects/${projectId}/connect/linear/sessions?agent=support`]);
    const id = [...connections.rows.values()].find(
      row => row.resourceId === 'agent:support' && row.integrationId === 'linear',
    )!.id;
    // The link opens the launch gate on the same API, bound to the agent; nothing opens it for us.
    expect(flat(app)).toContain(`/v1/server/projects/${projectId}/connect/connections/${id}/launch?agent=support`);
    expect(frame(app)).toContain('Nothing is opened for you');
    expect(frame(app)).toContain('waiting for sign-in');

    connections.complete(id, 'support-linear');
    await press(app, 'r', 'Connected. Esc goes back to the accounts.');
    await press(app, keys.escape, /Connect account · \d+ providers/);
    await press(app, keys.escape, /Agent · Support · 2 accounts/);
    expect(list(app).join('\n')).toMatch(/support-linear\s+linear\s+active/);
    expect(connections.rows.get(id)?.resourceId).toBe('agent:support');

    // The other agent's accounts are untouched by Support's new one.
    await press(app, keys.escape, /Connect · 4 scopes/);
    await openScope(app, 'Agent · Publisher', /Agent · Publisher · 1 account/);
    expect(list(app).join('\n')).not.toContain('support-linear');
  });

  it('reconnects a project account that needs reauthorization and shows its outcome', async () => {
    const { app, connections } = await openConnections();
    await openScope(app, 'Project', /Project · 2 accounts/);
    await select(app, 'Acme Slack');
    await press(app, 'c', 'Connect slack for Project');
    expect(flat(app)).toContain('https://connect.example.test/oauth?session_token=tok_conn-slack');
    expect(frame(app)).toContain('waiting for sign-in');
    expect(connections.requests().filter(request => request.startsWith('POST'))).toEqual([
      'POST /v2/connections/conn-slack/reconnect-session',
    ]);
    connections.complete('conn-slack', 'Acme Slack');
    await press(app, 'r', 'Connected.');
    await press(app, keys.escape, /Project · 2 accounts/);
    expect(list(app).join('\n')).toMatch(/Acme Slack\s+slack\s+active/);
  });

  it('disconnects only after the account ID is typed, defaulting to cancel', async () => {
    const { app, connections } = await openConnections();
    await openScope(app, 'Agent · Support', /Agent · Support · 1 account/);
    await select(app, 'support-bot');

    await press(app, 'x', 'type conn-support-github to disconnect');
    expect(frame(app)).toContain('Removes this account from Agent · Support');
    app.stdin.write(keys.escape);
    await see(app, () => expect(frame(app)).not.toContain('to disconnect'));

    await press(app, 'x', 'type conn-support-github to disconnect');
    await press(app, 'conn-support\r', 'Not disconnected: you typed something other than conn-support-github.');

    await press(app, 'x', 'type conn-support-github to disconnect');
    await press(app, 'conn-support-github\r', 'Disconnected conn-support-github from Agent · Support.');
    await see(app, () => expect(frame(app)).toMatch(/Agent · Support · 0 accounts/));
    expect(connections.requests().filter(request => !request.startsWith('GET'))).toEqual([
      `DELETE /v1/server/projects/${projectId}/connect/connections/conn-support-github?agent=support`,
    ]);
    expect(connections.rows.has('conn-support-github')).toBe(false);
    for (const other of ['conn-publisher-slack', 'conn-me-gmail', 'conn-linear'])
      expect(connections.rows.has(other)).toBe(true);
  });

  it('warns that a project disconnect affects the whole project, and links an organization connection by ID', async () => {
    const { app, connections } = await openConnections();
    await openScope(app, 'Project', /Project · 2 accounts/);
    await select(app, 'Acme Linear');
    await press(app, 'x', 'type conn-linear to disconnect');
    expect(frame(app)).toContain('Removes this shared account for every agent and deployment in the project');
    app.stdin.write(keys.escape);
    await see(app, () => expect(frame(app)).not.toContain('to disconnect'));

    await select(app, '\\+ Link connection');
    await press(app, '\r', 'organization connection ID to link');
    await press(app, '\r', 'Not linked: no connection ID was typed.');
    await press(app, '\r', 'organization connection ID to link');
    await press(app, 'conn-github-org\r', 'Linked conn-github-org; it is now a project connection.');
    await see(app, () => expect(frame(app)).toMatch(/Project · 3 accounts/));
    expect(list(app).join('\n')).toMatch(/acme-org\s+github\s+active/);
    expect(connections.requests().filter(request => !request.startsWith('GET'))).toEqual([
      `POST /v2/projects/${projectId}/connections/conn-github-org`,
    ]);
    expect(connections.rows.has('conn-linear')).toBe(true);
  });

  it('a project token cannot act as a user or an agent, and still reads project connections', async () => {
    const { app, connections } = await openConnections('project-token');
    await openScope(app, 'Me', /Me/);
    await see(app, () => expect(frame(app)).toContain('needs a signed-in Platform user'));
    expect(frame(app)).not.toContain('me@acme.test');
    await press(app, keys.escape, /Connect · 4 scopes/);
    await openScope(app, 'Agent · Support', /Agent · Support/);
    await see(app, () => expect(frame(app)).toContain('needs a signed-in Platform user'));
    expect(frame(app)).not.toContain('support-bot');
    await press(app, keys.escape, /Connect · 4 scopes/);
    await openScope(app, 'Project', /Project · 2 accounts/);
    // The bridge refused before any account was listed for a user or an agent.
    expect(
      connections.requests().filter(request => request.includes('/v2/') && request.includes('resourceId')),
    ).toEqual([]);
  });
});
