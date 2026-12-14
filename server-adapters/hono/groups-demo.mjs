import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraServer } from './dist/index.js';
const env = parseEnv(readFileSync(process.argv[2], 'utf8'));
for (const key of ['MASTRA_GATEWAY_URL', 'MASTRA_GATEWAY_API_KEY']) process.env[key] = env[key];
const model = 'mastra/openai/gpt-4.1-mini';
const agent = (id, instructions) => new Agent({ id, name: id[0].toUpperCase() + id.slice(1), instructions, model });
const mastra = new Mastra({
  storage: new InMemoryStore(),
  agents: {
    writer: agent('writer', 'You write crisp product launch copy. Keep it short.'),
    scout: agent('scout', 'You research facts and constraints about the product. Be precise and brief.'),
    reviewer: agent('reviewer', 'You review claims against decisions already made in the conversation. If the latest message contradicts an earlier decision, name both claims and ask for a fix. Otherwise stay quiet.'),
  },
});
const app = new Hono();
app.use('*', cors());
const server = new MastraServer({ app, mastra, prefix: '/api' });
await server.init();
serve({ fetch: app.fetch, port: 4111 }, () => console.log('ready on 4111'));
