import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MastraProject, MastraPlatformError, PlatformAgentConfigConflictError } from '../index';
import type { PlatformInstructionBlock, PlatformStoredInstructions } from '../index';

const PROJECT_ID = 'proj_cfg';
const TOKEN = 'cfg-token';
const PREFIX = `/v1/server/projects/${PROJECT_ID}`;

type Stored = {
  name: string;
  description?: string;
  instructions: PlatformStoredInstructions;
  model: { provider: string; name: string };
  skills: Record<string, Record<string, never>>;
  metadata: Record<string, unknown>;
};

// A newer Platform's block kind this SDK doesn't know: the stand-in resolves it, the SDK keeps it.
const SNIPPET = { type: 'snippet', snippetId: 'snip_1', tone: 'warm' };
const RULES = { operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: 'pro' }] };
const BLOCKS = [
  { type: 'text', content: 'You answer billing questions.' },
  { type: 'prompt_block_ref', id: 'pb_tone', rules: RULES },
  { type: 'prompt_block', content: 'Never promise refunds.' },
  SNIPPET,
] as const;

/**
 * A stand-in for the Managed Agents API behind `/v1/server/projects/:projectId/agents`: agent
 * details with stored and resolved instructions, partial updates validated as the service does,
 * and the model, built-in tool and skill catalogs.
 */
async function startManagedAgents() {
  const promptBlocks: Record<string, string> = { pb_tone: 'Be brief and kind.' };
  const connections = [
    { id: 'conn_linear', integrationId: 'linear', status: 'active' },
    { id: 'conn_slack', integrationId: 'slack', status: 'active' },
    { id: 'conn_old', integrationId: 'github', status: 'revoked' },
  ];
  const agents: Record<string, Stored> = {};
  const patches: Array<{ agentId: string; body: Record<string, unknown> }> = [];
  // Agents whose details omit `storedInstructions`, as the Platform's view does without a stored agent.
  const unstored = new Set<string>();
  // `detailsAfterPatch` makes that many detail reads fail once the next update lands.
  const failures: { details: number; patch: 0 | 403; detailsAfterPatch: number } = {
    details: 0,
    patch: 0,
    detailsAfterPatch: 0,
  };
  let holdDetails: Promise<void> | undefined;
  let heldReads = 0;
  const app = new Hono();
  const resolve = (instructions: PlatformStoredInstructions) =>
    typeof instructions === 'string'
      ? instructions
      : instructions
          .map(block =>
            block.type === 'prompt_block_ref'
              ? promptBlocks[String(block.id)]
              : block.type === 'snippet'
                ? `[snippet ${String(block.snippetId)}]`
                : String((block as { content?: unknown }).content),
          )
          .join('\n\n');
  const view = (id: string, agent: Stored) => {
    const ids = (agent.metadata.connectConnectionIds as string[] | undefined) ?? [];
    const usable = connections.filter(connection => connection.status === 'active' && ids.includes(connection.id));
    const builtin = (agent.metadata.builtinTools as string[] | undefined) ?? ['list_agents'];
    return {
      id,
      name: agent.name,
      ...(agent.description !== undefined && { description: agent.description }),
      instructions: resolve(agent.instructions),
      ...(!unstored.has(id) && { storedInstructions: agent.instructions }),
      provider: agent.model.provider,
      modelId: agent.model.name,
      tools: Object.fromEntries(
        [...builtin, ...usable.map(connection => `${connection.integrationId}_search`)].map(name => [
          name,
          { id: name, description: name },
        ]),
      ),
      metadata: agent.metadata,
      attachedSkills: Object.keys(agent.skills).map(skill => ({
        id: skill,
        label: skill === 'sk_gone' ? skill : `Skill ${skill}`,
      })),
      attachedConnections: usable.map(({ id: connectionId, integrationId }) => ({ id: connectionId, integrationId })),
    };
  };

  app.use(`${PREFIX}/*`, async (c, next) => {
    if (c.req.header('authorization') !== `Bearer ${TOKEN}`) return c.json({ error: 'Unauthorized' }, 401);
    return next();
  });
  app.get(`${PREFIX}/agents/builtin-tools`, c =>
    c.json({
      groups: [
        {
          id: 'agents',
          name: 'Agents',
          tools: [
            { id: 'list_agents', name: 'List agents', description: 'See the project agents' },
            { id: 'web_search', name: 'Web search' },
          ],
        },
      ],
    }),
  );
  app.get(`${PREFIX}/agents/stored/skills`, c => {
    const page = Number(c.req.query('page'));
    const perPage = Number(c.req.query('perPage'));
    const all = Array.from({ length: 5 }, (_, i) => ({
      id: `sk_${i + 1}`,
      name: `Skill ${i + 1}`,
      status: 'published',
    }));
    return c.json({
      skills: all.slice(page * perPage, (page + 1) * perPage),
      total: all.length,
      page,
      perPage,
      hasMore: (page + 1) * perPage < all.length,
    });
  });
  app.get(`${PREFIX}/agents/:agentId/models`, c =>
    c.json({ models: [{ id: 'openai/gpt-5-mini', releaseDate: '2025-08-07' }, { id: 'anthropic/claude-sonnet-4-5' }] }),
  );
  app.get(`${PREFIX}/agents/:agentId`, async c => {
    if (failures.details > 0) {
      failures.details--;
      return c.json({ error: 'busy' }, 503);
    }
    const id = c.req.param('agentId');
    const agent = agents[id];
    // A held read answers with the agent as it was when the read arrived.
    const answer = agent && structuredClone(view(id, agent));
    if (holdDetails) {
      heldReads++;
      await holdDetails;
    }
    return answer ? c.json(answer) : c.json({ error: `Agent ${id} not found` }, 404);
  });
  app.patch(`${PREFIX}/agents/:agentId`, async c => {
    const id = c.req.param('agentId');
    const agent = agents[id];
    if (!agent) return c.json({ error: 'not found' }, 404);
    if (failures.patch) return c.json({ error: 'Forbidden' }, failures.patch);
    const body = (await c.req.json()) as Record<string, unknown>;
    patches.push({ agentId: id, body });
    failures.details += failures.detailsAfterPatch;
    failures.detailsAfterPatch = 0;
    const { connectionIds, skillIds, builtinTools, codeMode, model, ...rest } = body;
    if (
      Array.isArray(connectionIds) &&
      connectionIds.some(cid => !connections.some(item => item.id === cid && item.status === 'active'))
    )
      return c.json({ error: 'Choose active tool connections linked to this project.' }, 400);
    if (
      rest.instructions !== undefined &&
      (rest.instructions === '' || (Array.isArray(rest.instructions) && !rest.instructions.length))
    )
      return c.json({ error: 'instructions are required' }, 400);
    Object.assign(agent, rest);
    if (model) agent.model = model as Stored['model'];
    if (skillIds) agent.skills = Object.fromEntries((skillIds as string[]).map(skill => [skill, {}]));
    agent.metadata = {
      ...agent.metadata,
      ...(connectionIds !== undefined && { connectConnectionIds: connectionIds }),
      ...(builtinTools !== undefined && { builtinTools }),
      ...(codeMode !== undefined && { codeMode }),
    };
    return c.json({ id, name: agent.name });
  });

  const server = await new Promise<ServerType>(done => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => done(s));
  });
  return {
    apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    agents,
    patches,
    failures,
    unstored,
    promptBlocks,
    heldReads: () => heldReads,
    hold() {
      let release = () => {};
      holdDetails = new Promise<void>(resolve => {
        release = resolve;
      });
      return () => {
        holdDetails = undefined;
        release();
      };
    },
    seed() {
      for (const key of Object.keys(agents)) delete agents[key];
      patches.length = 0;
      unstored.clear();
      failures.details = 0;
      failures.patch = 0;
      failures.detailsAfterPatch = 0;
      agents.billing = {
        name: 'Billing',
        description: 'Answers billing questions',
        instructions: structuredClone(BLOCKS) as unknown as PlatformStoredInstructions,
        model: { provider: 'mastra', name: 'openai/gpt-5-mini' },
        skills: { sk_1: {}, sk_gone: {} },
        // Unknown metadata a newer Platform keeps must survive every save.
        metadata: { connectConnectionIds: ['conn_linear', 'conn_old'], avatarRevision: 3 },
      };
      agents.plain = {
        name: 'Plain',
        instructions: 'Answer in one sentence.',
        model: { provider: 'mastra', name: 'openai/gpt-5-mini' },
        skills: {},
        metadata: { builtinTools: [], codeMode: false },
      };
    },
    close: () => new Promise<void>(done => server.close(() => done())),
  };
}

let api: Awaited<ReturnType<typeof startManagedAgents>>;
const project = () => new MastraProject({ accessToken: TOKEN, projectId: PROJECT_ID, apiUrl: api.apiUrl });

beforeAll(async () => {
  api = await startManagedAgents();
});
afterAll(() => api.close());
beforeEach(() => api.seed());

describe('agent configuration', () => {
  it('reads instructions as stored, blocks and references intact, apart from the resolved text', async () => {
    const config = await (await project().getAgent('billing')).configuration.read();

    expect(config.instructions).toEqual(BLOCKS);
    expect(config.resolvedInstructions).toBe(
      'You answer billing questions.\n\nBe brief and kind.\n\nNever promise refunds.\n\n[snippet snip_1]',
    );
    expect(config).toMatchObject({
      name: 'Billing',
      description: 'Answers billing questions',
      model: 'openai/gpt-5-mini',
      // The revoked connection is still attached as stored, though the agent can't use it.
      connectionIds: ['conn_linear', 'conn_old'],
      usableConnectionIds: ['conn_linear'],
      skills: [
        { id: 'sk_1', label: 'Skill sk_1' },
        { id: 'sk_gone', label: 'sk_gone' },
      ],
      codeMode: true,
    });
    expect(config.builtinTools).toBeUndefined();
    expect(config.tools).toEqual(['list_agents', 'linear_search']);

    const plain = await (await project().getAgent('plain')).configuration.read();
    expect(plain).toMatchObject({ instructions: 'Answer in one sentence.', builtinTools: [], codeMode: false });
  });

  it('saves only the changed field, leaving stored blocks and unknown metadata exactly as they were', async () => {
    const agent = await project().getAgent('billing');
    const before = await agent.configuration.read();

    const saved = await agent.configuration.update(before, { description: 'Billing and invoices', name: 'Billing' });

    expect(saved.changed).toEqual(['description']);
    expect(api.patches).toEqual([{ agentId: 'billing', body: { description: 'Billing and invoices' } }]);
    // Read back through a separate client, not the one that saved.
    const after = await (await project().getAgent('billing')).configuration.read();
    expect(after).toEqual({ ...before, description: 'Billing and invoices' });
    expect(api.agents.billing!.instructions).toEqual(BLOCKS);
    expect(api.agents.billing!.metadata.avatarRevision).toBe(3);
  });

  it('refuses to save instructions it could only read resolved, so references are never flattened', async () => {
    api.unstored.add('billing');
    const agent = await project().getAgent('billing');
    const before = await agent.configuration.read();
    expect(before.instructionsReadOnly).toBe(true);
    expect(before.instructions).toBe(before.resolvedInstructions);

    await expect(agent.configuration.update(before, { instructions: 'Flattened' })).rejects.toThrow(
      /stored instructions were not returned/,
    );
    expect(api.patches).toEqual([]);
    expect(api.agents.billing!.instructions).toEqual(BLOCKS);

    await agent.configuration.update(before, { description: 'Still editable' });
    expect(api.patches).toEqual([{ agentId: 'billing', body: { description: 'Still editable' } }]);
  });

  it('edits and reorders blocks without flattening references, and runs with the resolved text', async () => {
    const agent = await project().getAgent('billing');
    const before = await agent.configuration.read();
    const blocks = structuredClone(before.instructions) as PlatformInstructionBlock[];
    blocks[0] = { type: 'text', content: 'You answer billing and invoice questions.' };
    // Move the reference first: its rules travel with it.
    const reordered = [blocks[1]!, blocks[0]!, ...blocks.slice(2)];

    const saved = await agent.configuration.update(before, { instructions: reordered });

    expect(api.patches.at(-1)!.body).toEqual({ instructions: reordered });
    expect(saved.config.instructions).toEqual([
      { type: 'prompt_block_ref', id: 'pb_tone', rules: RULES },
      { type: 'text', content: 'You answer billing and invoice questions.' },
      { type: 'prompt_block', content: 'Never promise refunds.' },
      SNIPPET,
    ]);
    expect(saved.runtimeWarning).toBeUndefined();
    expect(agent.instructionsStale).toBe(false);
    // The agent runs with the Platform's resolution, not the raw blocks.
    expect(await agent.getInstructions()).toBe(saved.config.resolvedInstructions);
    expect(await agent.getInstructions()).toContain('Be brief and kind.');
  });

  it('sends empty lists and false, and maps the model to a Gateway model', async () => {
    const agent = await project().getAgent('billing');
    const before = await agent.configuration.read();

    await agent.configuration.update(before, {
      connectionIds: [],
      skillIds: [],
      builtinTools: [],
      codeMode: false,
      model: 'anthropic/claude-sonnet-4-5',
    });

    expect(api.patches.at(-1)!.body).toEqual({
      model: { provider: 'mastra', name: 'anthropic/claude-sonnet-4-5' },
      connectionIds: [],
      skillIds: [],
      builtinTools: [],
      codeMode: false,
    });
    const after = await (await project().getAgent('billing')).configuration.read();
    expect(after).toMatchObject({
      model: 'anthropic/claude-sonnet-4-5',
      connectionIds: [],
      skills: [],
      builtinTools: [],
      codeMode: false,
      instructions: BLOCKS,
    });
    // The agent's tools were reloaded: the connection's tool is gone.
    expect(Object.keys(await agent.listTools())).toEqual([]);
  });

  it('refuses a save when a field it changes was changed elsewhere since the read, and sends nothing', async () => {
    const mine = await project().getAgent('billing');
    const theirs = await project().getAgent('billing');
    const baseline = await mine.configuration.read();
    await theirs.configuration.update(await theirs.configuration.read(), { name: 'Invoices' });
    const patches = api.patches.length;

    const error = await mine.configuration.update(baseline, { name: 'Billing desk' }).catch(e => e);

    expect(error).toBeInstanceOf(PlatformAgentConfigConflictError);
    expect(error.fields).toEqual(['name']);
    expect(error.current.name).toBe('Invoices');
    expect(api.patches.length).toBe(patches);
    expect(api.agents.billing!.name).toBe('Invoices');
    // A field nobody else changed still saves.
    await mine.configuration.update(baseline, { description: 'Desk' });
    expect(api.agents.billing).toMatchObject({ name: 'Invoices', description: 'Desk' });
  });

  it('rejects invalid input before sending, and leaves the agent unchanged when the Platform refuses', async () => {
    const agent = await project().getAgent('billing');
    const before = await agent.configuration.read();

    await expect(agent.configuration.update(before, { name: '  ' })).rejects.toThrow(/Name is required/);
    await expect(agent.configuration.update(before, { model: 'gpt' })).rejects.toThrow(/provider\/model/);
    await expect(agent.configuration.update(before, { instructions: [] })).rejects.toThrow(/at least one block/);
    expect(api.patches).toEqual([]);

    // Keeping the revoked connection is refused by the Platform, as Managed Agents does.
    await expect(
      agent.configuration.update(before, { connectionIds: ['conn_linear', 'conn_old', 'conn_slack'] }),
    ).rejects.toThrow(/400.*active tool connections/);
    api.failures.patch = 403;
    await expect(agent.configuration.update(before, { description: 'x' })).rejects.toThrow(/403/);
    expect(await agent.configuration.read()).toEqual(before);
  });

  it('reports a save whose resolved instructions could not be read back, and keeps the last good ones', async () => {
    const agent = await project().getAgent('billing');
    const before = await agent.configuration.read();
    const running = await agent.getInstructions();
    const blocks = [
      { type: 'text' as const, content: 'Only invoices.' },
      ...(before.instructions as PlatformInstructionBlock[]).slice(1),
    ];
    const patches = api.patches.length;

    // The read before the save succeeds; every read after it fails, retries included.
    api.failures.detailsAfterPatch = 100;
    const saved = await agent.configuration.update(before, { instructions: blocks }).catch(e => e);

    // The save itself happened once and is not repeated.
    expect(api.patches.length).toBe(patches + 1);
    expect(saved).toBeInstanceOf(MastraPlatformError);
    expect(saved.message).toMatch(/^Saved agent billing, but reading its configuration back failed/);
    expect(agent.instructionsStale).toBe(true);
    // Raw blocks are never installed; the agent keeps running with what it had.
    expect(await agent.getInstructions()).toBe(running);

    api.failures.details = 0;
    await agent.refreshInstructions();
    expect(agent.instructionsStale).toBe(false);
    expect(await agent.getInstructions()).toBe(
      'Only invoices.\n\nBe brief and kind.\n\nNever promise refunds.\n\n[snippet snip_1]',
    );
    expect(api.patches.length).toBe(patches + 1);
  });

  it('keeps a newer plain-text change when an earlier resolution answers last', async () => {
    const agent = await project().getAgent('billing');
    const before = await agent.configuration.read();
    const release = api.hold();
    const structured = agent.update({ instructions: before.instructions });
    // The PATCH lands and the resolution's read is in flight; meanwhile plain text is saved.
    const held = api.heldReads();
    while (api.heldReads() === held) await new Promise(resolve => setTimeout(resolve, 1));
    await agent.update({ instructions: 'Plain text wins.' });
    release();
    await structured;

    expect(await agent.getInstructions()).toBe('Plain text wins.');
    expect(agent.instructionsStale).toBe(false);
  });

  it('lists the models, built-in tools and skills to choose from, a page at a time', async () => {
    const configuration = (await project().getAgent('billing')).configuration;

    expect(await configuration.listModels()).toEqual([
      { id: 'openai/gpt-5-mini', releaseDate: '2025-08-07' },
      { id: 'anthropic/claude-sonnet-4-5' },
    ]);
    expect(await configuration.listBuiltinTools()).toEqual([
      {
        id: 'agents',
        name: 'Agents',
        tools: [
          { id: 'list_agents', name: 'List agents', description: 'See the project agents' },
          { id: 'web_search', name: 'Web search' },
        ],
      },
    ]);
    const first = await configuration.listSkills({ perPage: 2 });
    const second = await configuration.listSkills({ page: 1, perPage: 2 });
    expect(first).toMatchObject({ total: 5, page: 0, hasMore: true });
    expect([...first.skills, ...second.skills].map(skill => skill.id)).toEqual(['sk_1', 'sk_2', 'sk_3', 'sk_4']);
    await expect(configuration.listSkills({ perPage: 500 })).rejects.toThrow();
  });
});
