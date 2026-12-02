/**
 * Call-time toolsets cannot survive a cross-process durable run (#25852).
 *
 * Toolset tools carry `execute` closures that cannot be serialized, so a worker
 * in another process cannot rebuild them. Their names ride on the workflow
 * options so the worker fails loudly instead of silently dropping them.
 */
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../../../mastra';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { MessageList } from '../../message-list';
import type { ToolsInput } from '../../types';
import { globalRunRegistry } from '../run-registry';
import { rebuildRunToolsFromMastra, resolveRuntimeDependencies } from './resolve-runtime';
import { serializeDurableOptions, serializeToolsetToolNames } from './serialize-state';

const RUN_ID = 'run-toolsets-xproc';

const echo = createTool({
  id: 'echo',
  description: 'Echo',
  inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }) => text,
});
const shout = createTool({
  id: 'shout',
  description: 'Shout',
  inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }) => text.toUpperCase(),
});
// A tool whose raw key `Agent.formatTools` renames to `tickets_lookup-ticket`.
const lookupTicket = createTool({
  id: 'tickets.lookup-ticket',
  description: 'Look up a ticket',
  inputSchema: z.object({ id: z.string() }),
  execute: async ({ id }) => id,
});
// A *different* worker tool whose raw key canonicalizes to the same execution
// name as `tickets.lookup-ticket`: both become `tickets_lookup-ticket`.
const slashLookupTicket = createTool({
  id: 'tickets/lookup-ticket',
  description: 'Look up a ticket (slash variant)',
  inputSchema: z.object({ id: z.string() }),
  execute: async ({ id }) => id,
});

function setup(tools: ToolsInput = { echo }) {
  const agent = new Agent({
    id: 'toolsets-agent',
    name: 'toolsets-agent',
    instructions: 'test',
    model: new MockLanguageModelV2(),
    tools,
  });
  return new Mastra({ agents: { agent }, logger: false });
}

function rebuild(mastra: Mastra, toolsets: Record<string, Record<string, unknown>> | undefined) {
  const options = JSON.parse(
    JSON.stringify(serializeDurableOptions({ toolsetToolNames: serializeToolsetToolNames(toolsets) })),
  );
  return rebuildRunToolsFromMastra({
    mastra,
    runId: RUN_ID,
    agentId: 'toolsets-agent',
    state: { threadId: undefined, resourceId: undefined } as any,
    options,
  });
}

function resolve(mastra: Mastra, toolsets: Record<string, Record<string, unknown>> | undefined) {
  return resolveRuntimeDependencies({
    mastra,
    runId: RUN_ID,
    agentId: 'toolsets-agent',
    input: {
      messageListState: new MessageList().serialize(),
      state: { threadId: undefined, resourceId: undefined },
      options: JSON.parse(
        JSON.stringify(serializeDurableOptions({ toolsetToolNames: serializeToolsetToolNames(toolsets) })),
      ),
      modelConfig: { provider: 'mock', modelId: 'mock' },
    } as any,
  });
}

/** A worker that registered the dotted tool, so it rebuilds under `tickets_lookup-ticket`. */
function workerWithLookupTicket() {
  return setup({ echo, 'tickets.lookup-ticket': lookupTicket });
}

/** A worker that registered only the differently-named slash tool. */
function workerWithOnlySlashTicket() {
  return setup({ echo, 'tickets/lookup-ticket': slashLookupTicket });
}

/**
 * Make recovery see a copy of the agent's execution tools map — the same tool
 * values, a new object — to prove raw-name provenance does not depend on the
 * map's identity. `entries` additionally drops the symbol-keyed provenance, and
 * `drop` removes one canonical execution key from the copy, as a copy that
 * filters tools out would.
 */
function withExecutionToolsCopy(mastra: Mastra, copy: 'spread' | 'entries' = 'spread', drop?: string) {
  const agent = mastra.getAgentById('toolsets-agent');
  const original = agent.getToolsForExecution.bind(agent);
  agent.getToolsForExecution = (async (options: Parameters<typeof original>[0]) => {
    const tools = await original(options);
    const copied: Record<string, unknown> =
      copy === 'spread' ? { ...tools } : Object.fromEntries(Object.entries(tools));
    if (drop) delete copied[drop];
    return copied;
  }) as typeof agent.getToolsForExecution;
  return mastra;
}

const dottedToolset = { tickets: { 'tickets.lookup-ticket': lookupTicket } };

afterEach(() => {
  globalRunRegistry.delete(RUN_ID);
});

describe('cross-process toolsets', () => {
  it('serializes toolset tool names into JSON-safe options', () => {
    expect(serializeToolsetToolNames({ extra: { shout }, more: { echo, shout } })).toEqual(['shout', 'echo']);
  });

  it('omits toolsetToolNames when no toolsets were provided', () => {
    expect(serializeToolsetToolNames(undefined)).toBeUndefined();
    expect(serializeToolsetToolNames({ empty: {} })).toBeUndefined();
  });

  it('throws a clear error when a worker cannot rebuild call-time toolset tools', async () => {
    await expect(rebuild(setup(), { extra: { shout } })).rejects.toThrow(/"shout".*register them on the agent/s);
    expect(globalRunRegistry.has(RUN_ID)).toBe(false);
  });

  it('propagates rebuild failures when toolset names are present', async () => {
    const mastra = setup();
    const agent = mastra.getAgentById('toolsets-agent');
    agent.getToolsForExecution = async () => {
      throw new Error('rebuild boom');
    };
    await expect(rebuild(mastra, { extra: { shout } })).rejects.toThrow('rebuild boom');
    await expect(rebuild(mastra, undefined)).resolves.toBeUndefined();
  });

  it('does not throw when toolset tools are also registered on the agent', async () => {
    const rebuilt = await rebuild(setup(), { extra: { echo } });
    expect(rebuilt?.tools.echo).toBeDefined();
  });

  // A raw dotted name is persisted as-is (#31272); the worker registers the same raw
  // key, which `formatTools` renames to `tickets_lookup-ticket` for execution.
  it('rebuilds through rebuildRunToolsFromMastra under the canonical execution name', async () => {
    const rebuilt = await rebuild(workerWithLookupTicket(), dottedToolset);

    expect(rebuilt?.tools['tickets_lookup-ticket']).toBeDefined();
    expect(rebuilt?.tools['tickets.lookup-ticket']).toBeUndefined();
  });

  it('resolves through resolveRuntimeDependencies under the canonical execution name', async () => {
    const resolved = await resolve(workerWithLookupTicket(), dottedToolset);

    expect(resolved.tools['tickets_lookup-ticket']).toBeDefined();
    expect(resolved.tools['tickets.lookup-ticket']).toBeUndefined();
  });

  it('still rejects a dotted toolset name the worker never registered (rebuildRunToolsFromMastra)', async () => {
    const promise = rebuild(setup(), dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toMatchObject({ field: 'tools', mode: 'R', details: { field: 'tools', mode: 'R' } });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
    expect(globalRunRegistry.has(RUN_ID)).toBe(false);
  });

  it('still rejects a dotted toolset name the worker never registered (resolveRuntimeDependencies)', async () => {
    const promise = resolve(setup(), dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
  });

  // The persisted raw name and the worker's raw name both canonicalize to
  // `tickets_lookup-ticket`. The unrelated slash tool must not satisfy the
  // dotted name — canonical-key membership alone is not proof of identity.
  it('rejects a colliding raw name the worker did not register (rebuildRunToolsFromMastra)', async () => {
    const promise = rebuild(workerWithOnlySlashTicket(), dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
    expect(globalRunRegistry.has(RUN_ID)).toBe(false);
  });

  it('rejects a colliding raw name the worker did not register (resolveRuntimeDependencies)', async () => {
    const promise = resolve(workerWithOnlySlashTicket(), dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
  });

  // A shallow copy of the execution tools map (new object, same tools) must keep
  // raw-name provenance, so the exact registered tool still resolves...
  it('rebuilds an exact raw name through a copied tools map (rebuildRunToolsFromMastra)', async () => {
    const rebuilt = await rebuild(withExecutionToolsCopy(workerWithLookupTicket()), dottedToolset);
    expect(rebuilt?.tools['tickets_lookup-ticket']).toBeDefined();
    expect(rebuilt?.tools['tickets.lookup-ticket']).toBeUndefined();
  });

  it('resolves an exact raw name through a copied tools map (resolveRuntimeDependencies)', async () => {
    const resolved = await resolve(withExecutionToolsCopy(workerWithLookupTicket()), dottedToolset);
    expect(resolved.tools['tickets_lookup-ticket']).toBeDefined();
  });

  // ...but provenance alone is not proof: a copy that keeps the symbol while
  // dropping the tool must not authorize the persisted name (#31272).
  it('rejects a persisted name whose canonical tool a copied map dropped (rebuildRunToolsFromMastra)', async () => {
    const mastra = withExecutionToolsCopy(workerWithLookupTicket(), 'spread', 'tickets_lookup-ticket');
    const promise = rebuild(mastra, dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
    expect(globalRunRegistry.has(RUN_ID)).toBe(false);
  });

  it('rejects a persisted name whose canonical tool a copied map dropped (resolveRuntimeDependencies)', async () => {
    const mastra = withExecutionToolsCopy(workerWithLookupTicket(), 'spread', 'tickets_lookup-ticket');
    const promise = resolve(mastra, dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
  });

  // A copy that drops a *different* tool must not affect the persisted one.
  it('still resolves when a copied map drops an unrelated tool', async () => {
    const rebuilt = await rebuild(withExecutionToolsCopy(workerWithLookupTicket(), 'spread', 'echo'), dottedToolset);
    expect(rebuilt?.tools['tickets_lookup-ticket']).toBeDefined();
    expect(rebuilt?.tools.echo).toBeUndefined();
  });

  // ...while a colliding raw name the worker never registered still rejects.
  it('rejects a colliding raw name through a copied tools map (rebuildRunToolsFromMastra)', async () => {
    const promise = rebuild(withExecutionToolsCopy(workerWithOnlySlashTicket()), dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
  });

  it('rejects a colliding raw name through a copied tools map (resolveRuntimeDependencies)', async () => {
    const promise = resolve(withExecutionToolsCopy(workerWithOnlySlashTicket()), dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
  });

  // A rebuild that drops provenance (not a plain shallow copy) cannot prove a
  // reformatted persisted name, so it fails closed rather than accept a colliding
  // tool...
  it('fails closed for a reformatted name with no provenance (rebuildRunToolsFromMastra)', async () => {
    const promise = rebuild(withExecutionToolsCopy(workerWithLookupTicket(), 'entries'), dottedToolset);
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets\.lookup-ticket".*register them on the agent/s);
  });

  // ...while an already-canonical persisted name still matches by key, because
  // its raw form is its own.
  it('matches an already-canonical name with no provenance', async () => {
    const worker = setup({ echo, 'tickets_lookup-ticket': lookupTicket });
    const rebuilt = await rebuild(withExecutionToolsCopy(worker, 'entries'), {
      tickets: { 'tickets_lookup-ticket': lookupTicket },
    });
    expect(rebuilt?.tools['tickets_lookup-ticket']).toBeDefined();
  });

  // The presence half of the check applies to already-canonical names too: with
  // provenance present, the raw name alone must not authorize a dropped tool.
  it('rejects an already-canonical name whose tool a copied map dropped', async () => {
    const worker = setup({ echo, 'tickets_lookup-ticket': lookupTicket });
    const mastra = withExecutionToolsCopy(worker, 'spread', 'tickets_lookup-ticket');
    const promise = rebuild(mastra, { tickets: { 'tickets_lookup-ticket': lookupTicket } });
    await expect(promise).rejects.toMatchObject({ id: 'DURABLE_AGENT_TOOLSETS_UNAVAILABLE' });
    await expect(promise).rejects.toThrow(/"tickets_lookup-ticket".*register them on the agent/s);
  });

  it('throws from resolveRuntimeDependencies on a fresh worker when toolset tools are missing', async () => {
    const mastra = setup();
    await expect(resolve(mastra, { extra: { shout } })).rejects.toThrow(/"shout".*register them on the agent/s);
    globalRunRegistry.delete(RUN_ID);
    const resolved = await resolve(mastra, undefined);
    expect(Object.keys(resolved.tools)).toEqual(['echo']);
  });

  it('rebuilds normally without toolsets', async () => {
    const rebuilt = await rebuild(setup(), undefined);
    expect(Object.keys(rebuilt?.tools ?? {})).toEqual(['echo']);
  });
});
