import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../agent';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { InMemoryKnowledgeStorage } from '../../storage/domains/knowledge/inmemory';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge, knowledgePersonaScopes } from '../index';
import type { KnowledgeScopeDeclarations } from '../index';

// Store calls an agent turn makes for pinned context, counted where Knowledge calls the store. With the
// batched reads, three pinned pages in three more scopes cost two more pin reads (the scopes, then
// every path at once) instead of one per path and one per pin tier.

const proto = InMemoryKnowledgeStorage.prototype as unknown as Record<string, unknown>;
const originals = new Map<string, unknown>();
afterEach(() => {
  for (const [name, fn] of originals) proto[name] = fn;
  originals.clear();
});

// Knowledge reads through the domain wrapper: without the methods there, it takes the fallback path.
const wrapper = proto;
const hidden = new Map<string, unknown>();
afterEach(() => {
  for (const [name, fn] of hidden) wrapper[name] = fn;
  hidden.clear();
});

function hide(name: 'getPagesAtPaths' | 'listPinsByTier') {
  hidden.set(name, wrapper[name]);
  wrapper[name] = undefined;
}

function model(prompts: string[]) {
  return new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: [{ type: 'text' as const, text: 'ok' }],
        warnings: [],
      };
    },
  });
}

async function turn(persona: boolean, scopes?: KnowledgeScopeDeclarations) {
  const calls: Record<string, number> = {};
  const prompts: string[] = [];
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    scopes: scopes ?? { ...knowledgeMemoryScopes(), ...(persona ? knowledgePersonaScopes() : {}) },
    tools: true,
    pinnedContext: true,
  });
  const agent = new Agent({
    id: 'sam',
    name: 'sam',
    instructions: 'x',
    model: model(prompts),
    knowledge,
    memory: new MockMemory(),
    metadata: { persona: { role: 'support', teamId: 'blue' } },
  });
  const options = { memory: { thread: 't1', resource: 'u1' } };
  await agent.generate('hi', options);
  const pages = (await storage.getStore('knowledge'))!;
  const provenance = { author: 'host' };
  for (const [address, declaration, key, body] of [
    ['agent:sam', 'agent:$agentId', 'persona', 'Sam answers billing questions.'],
    ['agent:persona:role:support', 'agent:persona:role:$role', 'rules', 'Support never promises refunds.'],
    ['agent:persona:team:blue', 'agent:persona:team:$teamId', 'rules', 'Team blue ships on Fridays.'],
  ] as const) {
    if (!persona) continue;
    const { scope } = await pages.materializeScope({ address, declaration, name: address, provenance });
    const existing = await pages.getPageByPath({ scopeId: scope.id, path: [key], read: 'all' });
    if (existing) await pages.updatePage({ id: existing.id, expectedVersion: existing.version, body, provenance });
    else await pages.createPage({ parentId: scope.id, key, name: key, body, provenance });
  }
  for (const name of Object.getOwnPropertyNames(proto)) {
    const fn = Object.getOwnPropertyDescriptor(proto, name)?.value;
    if (name === 'constructor' || typeof fn !== 'function') continue;
    originals.set(name, originals.get(name) ?? fn);
    proto[name] = function (this: unknown, ...args: unknown[]) {
      calls[name] = (calls[name] ?? 0) + 1;
      return (fn as (...a: unknown[]) => unknown).apply(this, args);
    };
  }
  await agent.generate('hi', options);
  // The pinned blocks the turn delivered, without the page ids that differ between stores.
  const prompt = (prompts.at(-1)!.match(/<pinned-knowledge count=[\s\S]*?<\/pinned-knowledge>/g) ?? [])
    .join('\n')
    .replace(/\{id: [^}]+\}/g, '{id}');
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (originals.has(name)) {
      proto[name] = originals.get(name);
      originals.delete(name);
    }
  }
  return { calls, prompt };
}

const pinReads = (calls: Record<string, number>) =>
  ['getScopesByAddress', 'listPins', 'listPinsByTier', 'getPageByPath', 'getPagesAtPaths'].reduce(
    (sum, name) => sum + (calls[name] ?? 0),
    0,
  );

describe('pinned context store reads', () => {
  it('reads every config pin path in one call and every pin tier in one call', async () => {
    const memoryOnly = await turn(false);
    const withPersona = await turn(true);
    for (const text of [
      'Sam answers billing questions.',
      'Support never promises refunds.',
      'Team blue ships on Fridays.',
    ]) {
      expect(withPersona.prompt).toContain(text);
    }
    expect(withPersona.calls).toMatchObject({ listPinsByTier: 1, getPagesAtPaths: 1 });
    expect(withPersona.calls.listPins ?? 0).toBe(0);
    expect(withPersona.calls.getPageByPath ?? 0).toBe(0);
    expect(pinReads(withPersona.calls) - pinReads(memoryOnly.calls)).toBe(2);
  });

  it('skips the path lookup when every config pin is a scope listing', async () => {
    const memory = knowledgeMemoryScopes();
    const memoryOnly = await turn(false);
    const { calls } = await turn(false, {
      ...memory,
      'resource:$resourceId': {
        ...memory['resource:$resourceId'],
        pinnedContext: [{ list: 'resource:$resourceId', depth: 1 }],
      },
    });
    // The listing pin is bound: its scope is read once more than in a memory-only turn.
    expect(calls.getScopesByAddress).toBe(memoryOnly.calls.getScopesByAddress + 1);
    expect(calls.getPagesAtPaths ?? 0).toBe(0);
    expect(calls.getPageByPath ?? 0).toBe(0);
  });

  it('falls back to per-tier and per-path reads on stores without the batched methods, delivering the same pins', async () => {
    const batched = await turn(true);
    hide('getPagesAtPaths');
    hide('listPinsByTier');
    const fallback = await turn(true);
    expect(fallback.calls.listPinsByTier ?? 0).toBe(0);
    expect(fallback.calls.getPagesAtPaths ?? 0).toBe(0);
    // One getPageByPath per pinned path and one listPins per pin tier (plus a count) instead.
    expect(fallback.calls.getPageByPath).toBe(3);
    expect(fallback.calls.listPins).toBeGreaterThan(1);
    expect(pinReads(fallback.calls)).toBeGreaterThan(pinReads(batched.calls));
    expect(fallback.prompt).toBe(batched.prompt);
  });

  it('counts pins with one listPins when a store lists tiers without a total', async () => {
    const batched = await turn(true);
    const listPinsByTier = wrapper.listPinsByTier as (input: unknown) => Promise<{ pins: unknown[]; total?: number }>;
    hidden.set('listPinsByTier', listPinsByTier);
    wrapper.listPinsByTier = async function (this: unknown, input: unknown) {
      const { pins } = await listPinsByTier.call(this, input);
      return { pins };
    };
    const untotalled = await turn(true);
    expect(untotalled.calls.listPinsByTier).toBe(1);
    expect(untotalled.calls.listPins).toBe(1);
    expect(untotalled.prompt).toBe(batched.prompt);
  });
});
