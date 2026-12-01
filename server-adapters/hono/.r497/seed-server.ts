// r497 local demo for Tyler: a real Mastra server (Hono) with one InMemory Knowledge instance seeded
// with two sequences, so Studio's sequence viewer can be tried against the real route and storage.
// Scratch only; never committed.
import { serve } from '@hono/node-server';
import { Knowledge } from '@mastra/core/knowledge';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { KNOWLEDGE_ROUTES } from '@mastra/server/server-adapter';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { MastraServer } from '../src/index';

const port = Number(process.env.R497_PORT ?? 4611);
const provenance = { author: 'importer:demo' };
const writtenBy = 'importer:demo';
const people = {
  ana: { sourceId: 'U01ANA', name: 'Ana Ruiz' },
  ben: { sourceId: 'U02BEN', name: 'Ben Okafor' },
  cleo: { sourceId: 'U03CLEO', name: 'Cleo Martin' },
  ci: { sourceId: 'B07CI', name: 'release-bot' },
};

async function seed(knowledge: Knowledge) {
  const store = await knowledge.getStorage();
  const sequences = store.sequences!;
  const scope = (
    await store.materializeScope({ address: 'team:acme', declaration: 'team:$teamId', name: 'Acme team', provenance })
  ).scope;

  // 1. A timeline: release activity with three item types plus untyped notes.
  const releases = await store.createPage({
    parentId: scope.id,
    name: 'Release log',
    description: 'Deploys, incidents and notes from the release channel.',
    provenance,
  });
  await sequences.markSequence({
    pageId: releases.id,
    orderBy: 'timeline',
    itemTypes: {
      deploy: {
        label: 'Deploy',
        description: 'A version reached an environment.',
        propertiesSchema: {
          type: 'object',
          properties: {
            version: { type: 'string' },
            env: { type: 'string', enum: ['staging', 'production'] },
            durationSeconds: { type: 'number' },
          },
          required: ['version', 'env'],
        },
      },
      incident: {
        label: 'Incident',
        propertiesSchema: {
          type: 'object',
          properties: { severity: { type: 'string', enum: ['sev1', 'sev2', 'sev3'] }, resolved: { type: 'boolean' } },
        },
      },
      review: { label: 'Review', propertiesSchema: { type: 'object', properties: { pr: { type: 'number' } } } },
    },
  });
  const start = Date.UTC(2026, 10, 24, 16, 0);
  const at = (h: number) => new Date(start + h * 3600_000);
  const timeline: Array<Parameters<typeof sequences.upsertItem>[0]> = [];
  let n = 0;
  const add = (input: Omit<Parameters<typeof sequences.upsertItem>[0], 'sequenceId' | 'externalId' | 'writtenBy'>) =>
    timeline.push({ sequenceId: releases.id, externalId: `rel-${++n}`, writtenBy, ...input });
  for (const [i, v] of ['1.84.0', '1.85.0-alpha.1', '1.85.0-alpha.2', '1.85.0', '1.86.0-alpha.1'].entries()) {
    add({
      occurredAt: at(i * 14),
      author: people.ci,
      type: 'deploy',
      title: `Deployed ${v} to staging`,
      links: [{ url: `https://github.com/mastra-ai/mastra/releases`, title: 'Release notes' }],
      properties: { version: v, env: 'staging', durationSeconds: 300 + i * 37 },
    });
    add({
      occurredAt: at(i * 14 + 3),
      author: people.ci,
      type: 'deploy',
      title: `Deployed ${v} to production`,
      properties: { version: v, env: 'production', durationSeconds: 410 + i * 21 },
    });
    add({
      occurredAt: at(i * 14 + 1),
      author: i % 2 ? people.ben : people.ana,
      type: 'review',
      title: `Release review for ${v}`,
      body: 'Changesets checked, smoke run green.',
      properties: { pr: 31300 + i },
    });
  }
  add({
    occurredAt: at(17),
    author: people.cleo,
    type: 'incident',
    title: 'Gateway error rate at 2% after the canary',
    body: 'Rolled back the canary; p95 back under 300 ms.',
    properties: { severity: 'sev2', resolved: true },
  });
  add({
    occurredAt: at(45),
    author: people.ana,
    type: 'incident',
    title: 'Mongo vector shard flaking in smoke',
    properties: { severity: 'sev3', resolved: false },
  });
  add({ occurredAt: at(2), author: people.ben, body: 'Freeze for stable starts at 3pm PT.' });
  add({ occurredAt: at(30), author: people.cleo, body: 'Lunch, back in 30.' });
  add({ occurredAt: at(50), author: people.ana, title: 'Retro notes', body: 'Release took 40 minutes end to end.' });
  for (const item of timeline) await sequences.upsertItem(item);
  // A reply under the first incident, so "Show nested items" has something.
  await sequences.upsertItem({
    sequenceId: releases.id,
    externalId: 'rel-reply-1',
    externalParentId: 'rel-16',
    occurredAt: at(17.5),
    author: people.ben,
    body: 'Confirmed, error rate is back to baseline.',
    writtenBy,
  });

  // 2. A position-ordered runbook: typed steps, an untyped note and a child page as an item.
  const runbook = await store.createPage({
    parentId: scope.id,
    name: 'Refund runbook',
    description: 'How support handles a refund, in order.',
    provenance,
  });
  await sequences.markSequence({
    pageId: runbook.id,
    orderBy: 'position',
    itemTypes: {
      step: {
        label: 'Step',
        propertiesSchema: { type: 'object', properties: { owner: { type: 'string' }, slaMinutes: { type: 'number' } } },
      },
      check: { label: 'Check', propertiesSchema: { type: 'object', properties: { blocking: { type: 'boolean' } } } },
    },
  });
  const steps: Array<[string, string, string, Record<string, unknown>]> = [
    [
      'step',
      'Check the order and the payment',
      'Find the order in the admin and confirm the payment cleared.',
      { owner: 'Support', slaMinutes: 30 },
    ],
    ['check', 'Order is under 90 days old', 'Older orders go to finance.', { blocking: true }],
    ['step', 'Issue the refund', 'Refund to the original payment method.', { owner: 'Support', slaMinutes: 15 }],
    ['check', 'Refund shows as pending', '', { blocking: false }],
    ['step', 'Tell the customer', 'Use the refund email template.', { owner: 'Support', slaMinutes: 10 }],
  ];
  for (const [i, [type, title, body, properties]] of steps.entries()) {
    await sequences.upsertItem({
      sequenceId: runbook.id,
      externalId: `step-${i + 1}`,
      author: people.cleo,
      type,
      title,
      ...(body ? { body } : {}),
      properties,
      writtenBy,
    });
  }
  await sequences.upsertItem({
    sequenceId: runbook.id,
    externalId: 'note-1',
    author: people.ana,
    body: 'Escalate anything over $500 to a lead.',
    writtenBy,
  });
  await store.createPage({
    parentId: runbook.id,
    name: 'Approve the refund',
    body: 'A lead approves refunds over $500 in the finance channel.',
    provenance,
  });
  console.log(`seeded: Release log ${releases.id} (${timeline.length + 1} items), Refund runbook ${runbook.id}`);
}

const knowledge = new Knowledge({ id: 'kb', scopes: {}, storage: new InMemoryStore({ id: 'kb' }) });
await seed(knowledge);
const mastra = new Mastra({
  logger: false,
  knowledge: { main: knowledge },
  server: { apiRoutes: [...KNOWLEDGE_ROUTES] as any },
});
const app = new Hono();
app.use('*', cors());
const server = new MastraServer({ app: app as any, mastra, prefix: '/api' });
await server.init();
serve({ fetch: app.fetch, port });
console.log(`listening on ${port}`);
