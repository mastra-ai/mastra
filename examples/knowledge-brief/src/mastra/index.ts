import { Agent } from '@mastra/core/agent';
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { knowledgeBrief } from '../brief';

const storage = new LibSQLStore({ id: 'brief-example', url: 'file:./knowledge.db' });
const knowledge = new Knowledge({
  storage,
  scopes: {
    ...knowledgeMemoryScopes(),
    'team:$teamId': { access: [{ principal: 'self', role: 'owner' }] },
  },
  tools: { read: true },
  pinnedContext: { maxPins: 5, maxTokens: 1000 },
});
await knowledge.upsertPage({
  scope: 'team:demo',
  path: 'welcome',
  name: 'Welcome',
  body: 'This team maintains an orchard. Harvest ripe apples in September.',
});

const agent = new Agent({
  id: 'brief-agent',
  name: 'Knowledge brief agent',
  instructions: 'Use the brief as reference material. Read more with Knowledge tools when needed.',
  model: 'openai/gpt-4.1-mini',
  memory: new Memory({ storage }),
  knowledge,
  scopes: ['team:demo'],
  inputProcessors: [knowledgeBrief({ refs: ['team:demo#welcome'], search: { limit: 3 }, budgetTokens: 1500 })],
});
export const mastra = new Mastra({ agents: { agent }, storage });
