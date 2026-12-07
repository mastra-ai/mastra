import { MastraPlatform } from '@mastra/platform';
import type { PlatformProject } from '@mastra/platform';

import { PlatformAuth } from './auth';
import type { Credentials } from './auth';

export const testCredentials: Credentials = {
  token: 'tok',
  user: { id: 'user-1', email: 'ada@example.com', firstName: 'Ada', lastName: null },
  organizationId: 'org-1',
};
const seed = (): PlatformProject[] => [
  { id: 'p1', name: 'Support Agents', slug: 'support-agents', organizationId: 'org-1' },
  { id: 'p2', name: 'Classifier Live', slug: 'classifier-live', organizationId: 'org-1' },
];

/** A Platform that keeps projects in memory, reached through the real MastraPlatform client. */
export interface FakePlatformServer {
  fetch: typeof globalThis.fetch;
  created: unknown[];
  createdAgents: unknown[];
  agentsSetUp: string[];
  threadQueries: Record<string, string>[];
  subscribed: (string | null)[];
}

export function fakePlatformServer(): FakePlatformServer {
  const projects = seed();
  const created: unknown[] = [];
  const agents: Record<string, Record<string, { name: string; instructions: string }>> = {
    p1: { 'agent-1': { name: 'Billing Bot', instructions: 'Help with billing.' } },
  };
  const createdAgents: unknown[] = [];
  const agentsSetUp: string[] = [];
  const threadQueries: Record<string, string>[] = [];
  const subscribed: (string | null)[] = [];
  const now = Date.now();
  const threads = [
    {
      id: 'thread-old',
      title: 'Invoice copy',
      resourceId: 'user-1',
      createdAt: new Date(now - 3 * 86400_000).toISOString(),
      updatedAt: new Date(now - 3 * 86400_000).toISOString(),
    },
    {
      id: 'thread-new',
      title: 'Refund question',
      resourceId: 'user-1',
      createdAt: new Date(now - 300_000).toISOString(),
      updatedAt: new Date(now - 300_000).toISOString(),
    },
  ];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const fetch: typeof globalThis.fetch = async (input, init) => {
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
    const envPath = url.pathname.match(/^\/v1\/projects\/([^/]+)\/environments$/);
    if (envPath && method === 'GET') {
      return json({ environments: [{ id: `env-${envPath[1]}`, name: 'production', type: 'production' }] });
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
    if (url.pathname.endsWith('/memory/threads') && method === 'GET') {
      threadQueries.push(Object.fromEntries(url.searchParams));
      const forAgent = url.searchParams.get('agentId') === 'agent-1' ? threads : [];
      return json({ threads: forAgent, total: forAgent.length, page: 0, perPage: 50, hasMore: false });
    }
    if (url.pathname.endsWith('/threads/subscribe')) {
      subscribed.push(JSON.parse(String(init?.body ?? '{}')).threadId ?? url.searchParams.get('threadId'));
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
  return { fetch, created, createdAgents, agentsSetUp, threadQueries, subscribed };
}

/** Stands in for the browser and ~/.mastra/credentials.json; projects go through the real Platform client. */
export class FakeAuth extends PlatformAuth {
  readonly server: FakePlatformServer = fakePlatformServer();
  loginCount = 0;
  override async startLogin() {
    this.loginCount++;
    return {
      url: 'http://login.test',
      browserOpened: false,
      credentials: Promise.resolve(testCredentials),
      complete: () => false,
      cancel() {},
    };
  }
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
