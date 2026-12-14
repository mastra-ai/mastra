import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Agent } from '@mastra/core/agent';
import { Group } from '@mastra/core/conversation';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { MastraServer } from './dist/index.js';

// Usage: node groups-demo.mjs <gateway.env> [.env.slack]
const env = parseEnv(readFileSync(process.argv[2], 'utf8'));
for (const key of ['MASTRA_GATEWAY_URL', 'MASTRA_GATEWAY_API_KEY']) process.env[key] = env[key];
const slackEnvFile = process.argv[3] ?? '.env.slack';
if (existsSync(slackEnvFile)) Object.assign(process.env, parseEnv(readFileSync(slackEnvFile, 'utf8')));

const model = 'mastra/openai/gpt-4.1-mini';
const agent = (id, instructions) => new Agent({ id, name: id[0].toUpperCase() + id.slice(1), instructions, model });
const writer = agent('writer', 'You write crisp product launch copy. Keep it short.');
const scout = agent('scout', 'You research facts and constraints about the product. Be precise and brief.');
const reviewer = agent(
  'reviewer',
  'You review claims against decisions already made in the conversation. If the latest message contradicts an earlier decision, name both claims and ask for a fix. Otherwise stay quiet.',
);

let channels;
if (process.env.MASTRA_PROJECT_ID) {
  const { channels: connectChannels } = await import('../../packages/connect/dist/index.js');
  channels = await connectChannels({ providers: { slack: true } });
} else {
  console.log('MASTRA_PROJECT_ID not set; starting without channels');
}

const mastra = new Mastra({
  storage: new LibSQLStore({ id: 'groups-demo', url: 'file:./groups-demo.db' }),
  agents: { writer, scout, reviewer },
  groups: {
    launchTeam: new Group({
      id: 'launchTeam',
      name: 'Launch team',
      participants: { writer, scout, reviewer: { agent: reviewer, participation: 'observe' } },
    }),
  },
  ...(channels ? { channels } : {}),
});
const app = new Hono();
app.use('*', cors());
const server = new MastraServer({ app, mastra, prefix: '/api' });
await server.init();
serve({ fetch: app.fetch, port: 4111 }, () => console.log('ready on 4111'));
