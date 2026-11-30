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
