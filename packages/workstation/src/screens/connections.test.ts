import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';
import { BrowseScreen } from './browse.js';

const keys = { escape: '\x1b', up: '\x1b[A', down: '\x1b[B', backspace: '\x7f' };

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
const defaultPoll = BrowseScreen.pollInterval;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
  BrowseScreen.pollInterval = defaultPoll;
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

async function openConnections(platform?: 'project-token', openUrl?: (url: string) => void) {
  server = await startTestPlatform();
  const app = renderApp(
    { platform: platform ? server.projectTokenPlatform() : server.platform, resourceId, openUrl },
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
    // The panel over the list says how many accounts work and how many need a sign-in.
    expect(frame(app)).toMatch(/status\s+█+\s+● 1 working\s+● 1 to reauthorize/);
    expect(frame(app)).toContain('! 1 account needs you: c reconnects');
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

  it('keeps checking a new agent connection the Platform does not list yet, instead of failing', async () => {
    BrowseScreen.pollInterval = 40;
    const { app, connections } = await openConnections();
    connections.hidePending();
    await openScope(app, 'Agent · Support', /Agent · Support · 1 account/);
    await select(app, '\\+ Connect account');
    await press(app, '\r', /Connect account · \d+ providers/);
    await select(app, 'Linear');
    await press(app, '\r', 'The connection is not listed yet');
    expect(frame(app)).not.toContain('Failed');
    const id = [...connections.rows.values()].find(
      row => row.resourceId === 'agent:support' && row.integrationId === 'linear',
    )!.id;
    expect(connections.requests()).toContain(
      `GET /v1/server/projects/${projectId}/connect/connections/${id}/status?agent=support`,
    );

    connections.complete(id, 'support-linear');
    // Followed without a key press: the screen keeps polling while the connection is unlisted.
    await see(app, () => expect(frame(app)).toContain('Connected. Esc goes back to the accounts.'));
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
    await see(app, () => expect(frame(app)).toContain('✦ every account is working'));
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

  it('warns that a project disconnect affects the whole project', async () => {
    const { app, connections } = await openConnections();
    await openScope(app, 'Project', /Project · 2 accounts/);
    await select(app, 'Acme Linear');
    await press(app, 'x', 'type conn-linear to disconnect');
    expect(frame(app)).toContain('Removes this shared account for every agent and deployment in the project');
    app.stdin.write(keys.escape);
    await see(app, () => expect(frame(app)).not.toContain('to disconnect'));
    expect(connections.requests().filter(request => !request.startsWith('GET'))).toEqual([]);
    expect(connections.rows.has('conn-linear')).toBe(true);
  });

  it('searches providers, then links an account the organization already has instead of signing in again', async () => {
    const opened: string[] = [];
    const { app, connections } = await openConnections(undefined, url => opened.push(url));
    await openScope(app, 'Project', /Project · 2 accounts/);
    await select(app, '\\+ Connect account');
    await press(app, '\r', /Connect account · 4 providers/);
    // GitHub's organization account is not linked to the project yet; Linear's already is.
    expect(list(app).join('\n')).toMatch(/GitHub\s+oauth2\s+1 to link/);
    expect(list(app).join('\n')).not.toMatch(/Linear\s+oauth2\s+\d+ to link/);

    // Typing filters the list as you go; no prompt to open first.
    expect(frame(app)).toContain('search › type to filter providers');
    await press(app, 'zzz', 'No providers match “zzz”');
    await press(app, keys.escape, /Connect account · 4 providers/);
    await press(app, 'g', /Connect account · 2 of 4 providers/);
    expect(list(app).join('\n')).toMatch(/GitHub/);
    expect(list(app).join('\n')).toMatch(/Gmail/);
    await press(app, 'it', /Connect account · 1 of 4 providers/);
    expect(frame(app)).toContain('search › git');
    expect(list(app).join('\n')).not.toMatch(/Gmail|Linear/);
    await press(app, keys.backspace, /search › gi\b/);
    await press(app, 't', /1 of 4 providers/);

    // The only match is selected, so Enter opens it.
    await press(app, '\r', 'The organization already has this account');
    expect(list(app).join('\n')).toMatch(/acme-org\s+active/);
    expect(list(app).join('\n')).toContain('+ New GitHub account');
    await select(app, 'acme-org');
    // An old sign-in is refused for changes; the screen says how to get a recent one.
    connections.requireRecentSignIn(true);
    await press(app, '\r', 'The Platform wants a recent sign-in before connections change: Ctrl+K › Sign in');
    connections.requireRecentSignIn(false);
    expect(connections.requests()).toContain('GET /v2/connections');
    connections.clearRequests();
    await press(app, '\r', 'Linked acme-org (github); it is now a project connection.');
    await see(app, () => expect(frame(app)).toMatch(/Project · 3 accounts/));
    expect(list(app).join('\n')).toMatch(/acme-org\s+github\s+active/);
    expect(connections.requests().filter(request => !request.startsWith('GET'))).toEqual([
      `POST /v2/projects/${projectId}/connections/conn-github-org`,
    ]);
    // Linking signs nobody in, so nothing was opened.
    expect(opened).toEqual([]);
  });

  it('signs in to a new project account in the browser, offering the link again if it did not open', async () => {
    const opened: string[] = [];
    let fail = false;
    const { app, connections } = await openConnections(undefined, url => {
      if (fail) throw new Error('no browser');
      opened.push(url);
    });
    await openScope(app, 'Project', /Project · 2 accounts/);
    await select(app, '\\+ Connect account');
    await press(app, '\r', /Connect account · 4 providers/);

    // GitHub has an account to link, so its new sign-in is one step further in.
    await select(app, 'GitHub');
    await press(app, '\r', 'The organization already has this account');
    await select(app, '\\+ New GitHub account');
    await press(app, '\r', 'Opened in your browser; finish signing in there.');
    const id = [...connections.rows.values()].find(
      row => row.integrationId === 'github' && row.status === 'pending',
    )!.id;
    expect(opened).toEqual([`https://connect.example.test/oauth?session_token=tok_${id}`]);
    // The link stays on screen for a browser that did not come up.
    expect(flat(app)).toContain(`https://connect.example.test/oauth?session_token=tok_${id}`);

    fail = true;
    await press(app, 'o', 'Could not open a browser (no browser). Open this link and sign in:');
    fail = false;
    await press(app, 'o', 'Opened in your browser');
    expect(opened).toHaveLength(2);

    connections.complete(id, 'acme-github');
    await press(app, 'r', 'Connected.');
    expect(connections.requests().filter(request => request.startsWith('POST'))).toEqual([
      `POST /v2/projects/${projectId}/integrations/github/connect-sessions`,
    ]);

    // A provider with nothing to link signs in straight away.
    await press(app, keys.escape, 'The organization already has this account');
    await press(app, keys.escape, /Connect account · 4 providers/);
    await select(app, 'Gmail');
    await press(app, '\r', 'Connect gmail for Project');
    expect(opened).toHaveLength(3);
    expect(opened[2]).toMatch(/^https:\/\/connect\.example\.test\/oauth\?session_token=tok_conn-gmail-/);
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
