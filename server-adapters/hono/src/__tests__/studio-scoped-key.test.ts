import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpenAI } from '@ai-sdk/openai';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MastraAuthStudio, MastraRBACStudio } from '../../../../auth/studio/src/index';
import { MastraServer } from '../index';

const keyScope = { projects: ['project-x'], permissions: ['agents:execute'] };
const verifier = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' }).end(
    JSON.stringify({
      user: { id: 'docs-key', firstName: 'Docs' },
      authType: 'api-key',
      organizationId: 'org-1',
      memberOrgIds: ['org-1'],
      role: 'admin',
      apiKey: { id: 'docs-key', scope: keyScope },
    }),
  );
});
const llm = new LLMock({ port: 0 });
let sharedApiUrl: string;

beforeAll(async () => {
  await new Promise<void>(resolve => verifier.listen(0, '127.0.0.1', resolve));
  sharedApiUrl = `http://127.0.0.1:${(verifier.address() as AddressInfo).port}/v1`;
  await llm.start();
  llm.on({ endpoint: 'chat' }, { content: 'Docs answer' });
});
afterAll(async () => {
  await llm.stop();
  await new Promise<void>(resolve => verifier.close(() => resolve()));
});

async function start(projectId: string) {
  const memory = new Memory({ storage: new InMemoryStore() });
  const mastra = new Mastra({
    logger: false,
    agents: {
      docs: new Agent({
        id: 'docs',
        name: 'Docs',
        instructions: 'Answer documentation questions.',
        memory,
        model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url}/v1` })('gpt-4o-mini'),
      }),
    },
    server: {
      auth: new MastraAuthStudio({ sharedApiUrl, organizationId: 'org-1', projectId }),
      rbac: new MastraRBACStudio({ roleMapping: { admin: ['*'] } }),
    },
  });
  const app = new Hono();
  await new MastraServer({ app, mastra }).init();
  return {
    mastra,
    request: (path: string, body: unknown) =>
      app.request(path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer sk_docs_test',
          'content-type': 'application/json',
          'x-project-id': 'project-x',
        },
        body: JSON.stringify(body),
      }),
  };
}

describe('Studio scoped keys through the real Hono routes', () => {
  it('executes the docs agent but denies memory writes and workflow execution', async () => {
    const { mastra, request } = await start('project-x');
    try {
      const generated = await request('/api/agents/docs/generate', { messages: 'How does this work?' });
      expect(generated.status).toBe(200);
      expect(await generated.json()).toMatchObject({ text: 'Docs answer' });
      expect((await request('/api/memory/threads?agentId=docs', { resourceId: 'docs' })).status).toBe(403);
      expect((await request('/api/workflows/unknown/start?runId=docs-run', {})).status).toBe(403);
    } finally {
      await mastra.shutdown();
    }
  });

  it('denies agent execution on a different project despite a forged project header', async () => {
    const { mastra, request } = await start('project-y');
    try {
      expect((await request('/api/agents/docs/generate', { messages: 'How does this work?' })).status).toBe(401);
    } finally {
      await mastra.shutdown();
    }
  });
});
