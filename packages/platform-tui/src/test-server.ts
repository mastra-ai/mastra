import { serve } from '@hono/node-server';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { MastraServer } from '@mastra/hono';
import { Memory } from '@mastra/memory';
import { MastraPlatform } from '@mastra/platform';
import { Hono } from 'hono';

export const reply = 'The managed agent is connected.';
export const resourceId = 'local-user';
export const projectId = 'local-project';

// Only the paid model and Platform provisioning API are stand-ins. Conversations use
// the real Mastra server, agent, storage, background execution and SSE subscriptions.
export async function startTestPlatform() {
  const storage = new InMemoryStore();
  let release = () => {};
  let approved = 0;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const model = (needsApproval: boolean) =>
    new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        if (JSON.stringify(prompt).includes('wait-for-release')) await waiting;
        const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
        if (needsApproval && prompt.at(-1)?.role !== 'tool')
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: 'approve-publish', toolName: 'publish', input: '{}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]),
          };
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'reply' },
            { type: 'text-delta', id: 'reply', delta: reply },
            { type: 'text-end', id: 'reply' },
            { type: 'finish', finishReason: 'stop', usage },
          ]),
        };
      },
    });
  const agents = {
    support: new Agent({
      id: 'support',
      name: 'Support',
      instructions: 'Help the user.',
      model: model(false),
      memory: new Memory({ storage }),
    }),
    publisher: new Agent({
      id: 'publisher',
      name: 'Publisher',
      instructions: 'Publish only with approval.',
      model: model(true),
      memory: new Memory({ storage }),
      tools: {
        publish: createTool({
          id: 'publish',
          description: 'Publish a document',
          requireApproval: true,
          execute: async () => {
            approved++;
            return { published: true };
          },
        }),
      },
    }),
  };
  const mastra = new Mastra({ agents, storage, logger: false });
  const app = new Hono();
  app.get('/v1/server/projects', c => c.json({ projects: [{ id: projectId, name: 'Local project' }] }));
  const prefix = `/v1/server/projects/${projectId}`;
  app.get(`${prefix}/agents/setup`, c => c.json({ status: 'ready' }));
  await new MastraServer({ app, mastra, prefix }).init();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Demo server did not bind a TCP port.');
  const apiUrl = `http://127.0.0.1:${address.port}`;
  return {
    platform: new MastraPlatform({ accessToken: 'local-demo', apiUrl, organizationId: 'local-org' }),
    release,
    approved: () => approved,
    close: async () => {
      release();
      if ('closeAllConnections' in server) server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
