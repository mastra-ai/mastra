import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { startConnectStandIn } from './connect-test-service';
import type { StandInConnection } from './connect-test-service';
import { MastraProject } from './index';

const PROJECT_ID = 'proj_conn';
const USER = 'user-session';
const OTHER_USER = 'other-user-session';
const PROJECT_TOKEN = 'project-token';

const seed = (): StandInConnection[] => [
  { id: 'conn_global', integrationId: 'linear', status: 'active', accountLabel: 'Acme workspace', resourceId: null },
  { id: 'conn_me', integrationId: 'slack', status: 'active', accountLabel: 'me@acme.test', resourceId: 'user_1' },
  { id: 'conn_a', integrationId: 'github', status: 'needs_reauth', accountLabel: 'bot-a', resourceId: 'agent:agent_a' },
  { id: 'conn_b', integrationId: 'github', status: 'active', accountLabel: 'bot-b', resourceId: 'agent:agent_b' },
  { id: 'conn_u2', integrationId: 'linear', status: 'active', accountLabel: 'other@acme.test', resourceId: 'user_2' },
];

let platform: Awaited<ReturnType<typeof startConnectStandIn>>;
beforeEach(async () => {
  await platform?.close();
  platform = await startConnectStandIn({
    projectId: PROJECT_ID,
    tokens: { [USER]: 'user_1', [OTHER_USER]: 'user_2', [PROJECT_TOKEN]: null },
    connections: seed(),
  });
});
afterAll(() => platform.close());

const project = (accessToken = USER, fetchImpl?: typeof fetch) =>
  new MastraProject({
    accessToken,
    projectId: PROJECT_ID,
    apiUrl: platform.url,
    ...(fetchImpl && { fetch: fetchImpl }),
  });

/** Opens a launch link the way the hosted connect SDK does, as the given caller. */
const open = (launchUrl: string, token: string) =>
  fetch(launchUrl, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });

describe('accounts owned by the signed-in user and by agents', () => {
  it("lists each owner's own accounts and never another owner's or the project's", async () => {
    const ids = async (connections: { id: string }[]) => connections.map(connection => connection.id);

    expect(await ids(await project().getUserConnections().listConnections())).toEqual(['conn_me']);
    expect(await project().getAgentConnections('agent_a').listConnections()).toEqual([
      { id: 'conn_a', integrationId: 'github', displayName: 'GitHub', status: 'needs_reauth', accountLabel: 'bot-a' },
    ]);
    expect(await ids(await project().getAgentConnections('agent_b').listConnections())).toEqual(['conn_b']);
    expect(await ids(await project(OTHER_USER).getUserConnections().listConnections())).toEqual(['conn_u2']);
    expect((await project().getUserConnections().listProviders()).map(provider => provider.id)).toEqual([
      'linear',
      'slack',
      'github',
    ]);
  });

  it("starts an agent's connection whose launch link names the agent and opens only for its owner", async () => {
    const agentA = project().getAgentConnections('agent_a');

    const launch = await agentA.connect('linear');

    const url = new URL(launch.launchUrl);
    expect(url.origin).toBe(platform.url);
    expect(url.pathname).toBe(`/v1/server/projects/${PROJECT_ID}/connect/connections/${launch.connectionId}/launch`);
    expect(url.searchParams.get('agent')).toBe('agent_a');
    expect(platform.connections.get(launch.connectionId)).toMatchObject({
      resourceId: 'agent:agent_a',
      status: 'pending',
    });
    expect(await agentA.getStatus(launch.connectionId)).toEqual({ id: launch.connectionId, status: 'pending' });
    // Only the session's owner can open it: agent A, not agent B. Agent accounts belong to the agent,
    // so any project member acting for agent A may open it, as on the Platform.
    const owner = await open(launch.launchUrl, USER);
    expect(owner.status).toBe(200);
    expect(await owner.json()).toMatchObject({ sessionToken: `tok_${launch.connectionId}` });
    const otherAgent = new URL(launch.launchUrl);
    otherAgent.searchParams.set('agent', 'agent_b');
    expect((await open(otherAgent.href, USER)).status).toBe(404);
    expect((await open(launch.launchUrl, OTHER_USER)).status).toBe(200);

    // Consent finishes in the browser; the next read sees it.
    platform.complete(launch.connectionId, 'bot-a-linear');
    expect(await agentA.getStatus(launch.connectionId)).toEqual({ id: launch.connectionId, status: 'active' });
    expect((await agentA.listConnections()).map(connection => connection.id)).toEqual(['conn_a', launch.connectionId]);
    expect((await project().getUserConnections().listConnections()).map(connection => connection.id)).toEqual([
      'conn_me',
    ]);
  });

  it("connects the signed-in user's own account without naming an agent", async () => {
    const launch = await project().getUserConnections().connect('github');

    expect(new URL(launch.launchUrl).searchParams.has('agent')).toBe(false);
    expect(platform.connections.get(launch.connectionId)!.resourceId).toBe('user_1');
    // A personal link opens only for that user.
    expect((await open(launch.launchUrl, USER)).status).toBe(200);
    expect((await open(launch.launchUrl, OTHER_USER)).status).toBe(404);
    const asAgent = new URL(launch.launchUrl);
    asAgent.searchParams.set('agent', 'agent_a');
    expect((await open(asAgent.href, USER)).status).toBe(404);
  });

  it('refuses to act for a user or agent with a project token, before the Platform reads any connection', async () => {
    for (const owned of [
      project(PROJECT_TOKEN).getUserConnections(),
      project(PROJECT_TOKEN).getAgentConnections('agent_a'),
    ]) {
      await expect(owned.listConnections()).rejects.toThrow(/needs a signed-in Platform user/);
      await expect(owned.connect('linear')).rejects.toThrow(/needs a signed-in Platform user/);
    }
    expect(platform.requests.filter(request => request.includes('/v2/'))).toEqual([]);
    expect(platform.connections.size).toBe(5);
  });

  it("disconnects only the owner's account: another agent's and the project's stay", async () => {
    await expect(project().getAgentConnections('agent_b').disconnect('conn_a')).rejects.toThrow(/404/);
    await expect(project().getUserConnections().disconnect('conn_global')).rejects.toThrow(/403/);
    expect([...platform.connections.keys()]).toEqual(['conn_global', 'conn_me', 'conn_a', 'conn_b', 'conn_u2']);

    await project().getAgentConnections('agent_a').disconnect('conn_a');

    expect([...platform.connections.keys()]).toEqual(['conn_global', 'conn_me', 'conn_b', 'conn_u2']);
    expect(platform.requests.filter(request => request.startsWith('DELETE'))).toEqual([
      `DELETE /v1/server/projects/${PROJECT_ID}/connect/connections/conn_a?agent=agent_b`,
      `DELETE /v1/server/projects/${PROJECT_ID}/connect/connections/conn_global`,
      `DELETE /v1/server/projects/${PROJECT_ID}/connect/connections/conn_a?agent=agent_a`,
      'DELETE /v2/connections/conn_a',
    ]);
  });

  it('reconnects by starting a new connection for the same provider, leaving the old one until removed', async () => {
    const agentA = project().getAgentConnections('agent_a');

    const launch = await agentA.reconnect('conn_a');

    expect(launch.integrationId).toBe('github');
    expect(launch.connectionId).not.toBe('conn_a');
    expect(platform.connections.get('conn_a')!.status).toBe('needs_reauth');
    await expect(agentA.reconnect('conn_b')).rejects.toThrow(/not found/);
  });

  it('refuses a launch link that points anywhere but this project’s launch route', async () => {
    for (const launchUrl of [
      'https://evil.test/connect/connections/ID/launch',
      '/connect/connections/OTHER/launch',
      '/../../v2/connections/ID/connect-url',
    ]) {
      const rewrite: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method !== 'POST') return response;
        const body = (await response.json()) as { connectionId: string };
        return Response.json({ ...body, launchUrl: launchUrl.replace('ID', body.connectionId) }, { status: 201 });
      };
      await expect(project(USER, rewrite).getUserConnections().connect('linear')).rejects.toThrow(
        /unexpected launch link/,
      );
    }
  });

  it('keeps the API URL’s own path in the launch link, as for a Platform behind a path prefix', async () => {
    const prefixed = new MastraProject({
      accessToken: USER,
      projectId: PROJECT_ID,
      apiUrl: `${platform.url}/gateway`,
      // The proxy in front of the Platform: strips its prefix before forwarding.
      fetch: (input, init) => fetch(String(input).replace(`${platform.url}/gateway`, platform.url), init),
    });

    const launch = await prefixed.getAgentConnections('agent_a').connect('linear');

    const url = new URL(launch.launchUrl);
    expect(url.pathname).toBe(
      `/gateway/v1/server/projects/${PROJECT_ID}/connect/connections/${launch.connectionId}/launch`,
    );
    expect(url.searchParams.get('agent')).toBe('agent_a');
  });

  it('validates ids before sending anything', async () => {
    expect(() => project().getAgentConnections(' ')).toThrow();
    await expect(project().getUserConnections().disconnect('')).rejects.toThrow();
    expect(platform.requests).toEqual([]);
  });
});
