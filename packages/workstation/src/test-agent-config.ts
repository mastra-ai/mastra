import type { Agent } from '@mastra/core/agent';
import type { Hono } from 'hono';
import type { ConnectionRow } from './test-connections.js';

type Block = { type: string; [key: string]: unknown };

/** An agent as managed agents store it: the edit source, apart from the agent the fixture runs. */
export interface StoredAgent {
  name: string;
  description?: string;
  instructions: string | Block[];
  model: { provider: 'mastra'; name: string };
  skillIds: string[];
  metadata: { connectConnectionIds?: string[]; builtinTools?: string[]; codeMode?: boolean };
  /** Answers without `storedInstructions`, as the Platform does when it returns only their resolution. */
  resolvedOnly?: boolean;
}

export interface AgentConfigControls {
  stored: Map<string, StoredAgent>;
  /** Every PATCH body, in order. */
  patches(): { agentId: string; body: Record<string, unknown> }[];
  /** Changes an agent on the Platform behind the workspace's back, as another editor would. */
  edit(agentId: string, change: Partial<StoredAgent>): void;
  /** Makes the next PATCH answer with this status. */
  failNextPatch(status: number): void;
  /** Delays every PATCH until the returned function is called. */
  holdPatches(): () => void;
  /**
   * Holds every details read that arrives until `stop()`, then until `release()`; each answers with
   * the agent as it was when asked. `held` resolves once a read is being held.
   */
  holdReads(): { held: Promise<void>; stop: () => void; release: () => void };
}

/** Shared prompt blocks a stored instruction can reference. */
const promptBlocks: Record<string, string> = { pb_tone: 'Be warm and concise.' };

export const skillCatalog = [
  { id: 'sk_triage', name: 'Triage', description: 'Sort incoming requests' },
  { id: 'sk_refunds', name: 'Refunds', description: 'Refund policy and steps' },
  { id: 'sk_escalate', name: 'Escalation' },
  // Named by its own id, as skills created from a slug are.
  { id: 'release-notes', name: 'release-notes' },
];

const builtinGroups = [
  {
    id: 'agents',
    name: 'Agents',
    tools: [
      { id: 'list_agents', name: 'List agents', description: 'See the project agents' },
      { id: 'delegate', name: 'Delegate', description: 'Hand a task to another agent' },
    ],
  },
  {
    id: 'web',
    name: 'Web',
    tools: [
      { id: 'web_search', name: 'Web search' },
      { id: 'web_fetch', name: 'Fetch page' },
    ],
  },
];
const DEFAULT_BUILTIN = ['list_agents'];

export const modelCatalog = [
  { id: 'openai/gpt-5-mini', releaseDate: '2025-08-07' },
  { id: 'anthropic/claude-sonnet-4-5', releaseDate: '2025-09-29' },
  { id: 'google/gemini-2.5-flash' },
];

/** The text an instruction resolves to; unknown block kinds resolve to a marker, as no prompt text. */
function resolve(instructions: string | Block[]) {
  if (typeof instructions === 'string') return instructions;
  return instructions
    .map(block =>
      block.type === 'prompt_block_ref'
        ? (promptBlocks[String(block.id)] ?? '')
        : block.type === 'text' || block.type === 'prompt_block'
          ? String(block.content)
          : '',
    )
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Managed agents' stored configuration over the real Mastra agents the fixture runs. Like the
 * Platform: the agent detail read carries the stored instructions beside their resolution, the
 * model, attached skills and the attached connections still usable; PATCH applies only the fields
 * it is sent, rejects unusable connections, missing skills, empty instructions and taken names,
 * and the running agent picks up the resolved instructions and new tools.
 */
export function mountAgentConfig(
  app: Hono,
  options: {
    prefix: string;
    agents: Record<string, Agent>;
    stored: Record<string, StoredAgent>;
    connections: Map<string, ConnectionRow>;
  },
): AgentConfigControls {
  const { prefix, agents } = options;
  const stored = new Map(Object.entries(structuredClone(options.stored)));
  const patches: { agentId: string; body: Record<string, unknown> }[] = [];
  let nextFailure: number | undefined;
  let patchHold: Promise<void> | undefined;
  let readHold: { wait: Promise<void>; reached: () => void } | undefined;
  const usable = () =>
    [...options.connections.values()].filter(
      row => row.resourceId === null && !row.unlinked && (row.status === 'active' || row.status === 'needs_reauth'),
    );
  const sync = (id: string) => {
    const agent = agents[id];
    const record = stored.get(id);
    if (!agent || !record) return;
    agent.name = record.name;
    agent.__updateInstructions(resolve(record.instructions));
  };
  for (const id of stored.keys()) sync(id);

  app.get(`${prefix}/agents/builtin-tools`, c => c.json({ groups: builtinGroups }));
  app.get(`${prefix}/agents/stored/skills`, c => {
    const page = Number(c.req.query('page') ?? 0);
    const perPage = Number(c.req.query('perPage') ?? 50);
    return c.json({
      skills: skillCatalog
        .slice(page * perPage, (page + 1) * perPage)
        .map(skill => ({ ...skill, status: 'published' })),
      total: skillCatalog.length,
      page,
      perPage,
      hasMore: (page + 1) * perPage < skillCatalog.length,
    });
  });
  app.get(`${prefix}/agents/:agentId/models`, c => c.json({ models: modelCatalog }));
  app.use(`${prefix}/agents/:agentId`, async (c, next) => {
    const id = c.req.param('agentId');
    const current = stored.get(id);
    if (c.req.method !== 'GET' || !current) return next();
    const hold = readHold;
    const record = hold ? structuredClone(current) : current;
    await next();
    if (hold) {
      hold.reached();
      await hold.wait;
    }
    if (!c.res.ok) return;
    const details = (await c.res.clone().json()) as Record<string, unknown>;
    const ids = record.metadata.connectConnectionIds ?? [];
    const attached = usable().filter(row => ids.includes(row.id));
    const builtin = record.metadata.builtinTools ?? DEFAULT_BUILTIN;
    const extra = [...builtin, ...attached.map(row => `${row.integrationId}_search`)];
    c.res = new Response(
      JSON.stringify({
        ...details,
        name: record.name,
        description: record.description ?? '',
        instructions: resolve(record.instructions),
        ...(!record.resolvedOnly && { storedInstructions: record.instructions }),
        provider: record.model.provider,
        modelId: record.model.name,
        tools: {
          ...(details.tools as Record<string, unknown>),
          ...Object.fromEntries(extra.map(name => [name, { id: name, description: `Built in: ${name}` }])),
        },
        metadata: record.metadata,
        attachedSkills: record.skillIds.map(skill => ({
          id: skill,
          label: skillCatalog.find(entry => entry.id === skill)?.name ?? null,
        })),
        attachedConnections: attached.map(row => ({ id: row.id, integrationId: row.integrationId })),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  app.patch(`${prefix}/agents/:agentId`, async c => {
    const id = c.req.param('agentId');
    const record = stored.get(id);
    if (!record) return c.json({ error: 'Agent not found' }, 404);
    const body = (await c.req.json()) as Record<string, unknown>;
    patches.push({ agentId: id, body });
    await patchHold;
    if (nextFailure) {
      const status = nextFailure;
      nextFailure = undefined;
      return c.json({ error: status === 403 ? 'You cannot edit this agent' : 'Update failed' }, status as 403);
    }
    const next = structuredClone(record);
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return c.json({ error: 'Name is required' }, 400);
      if ([...stored].some(([other, agent]) => other !== id && agent.name === name))
        return c.json({ error: `An agent named ${name} already exists` }, 409);
      next.name = name;
    }
    if (body.description !== undefined) next.description = String(body.description);
    if (body.instructions !== undefined) {
      const value = body.instructions as string | Block[];
      if (typeof value === 'string' ? !value.trim() : !value.length)
        return c.json({ error: 'Instructions are required' }, 400);
      next.instructions = value;
    }
    if (body.model !== undefined) {
      const model = body.model as { provider?: string; name?: string };
      if (model.provider !== 'mastra' || !modelCatalog.some(entry => entry.id === model.name))
        return c.json({ error: 'Choose a Gateway model' }, 400);
      next.model = { provider: 'mastra', name: model.name! };
    }
    if (body.connectionIds !== undefined) {
      const ids = body.connectionIds as string[];
      const allowed = new Set(usable().map(row => row.id));
      if (!ids.every(connection => allowed.has(connection)))
        return c.json({ error: 'Choose active tool connections linked to this project.' }, 400);
      next.metadata.connectConnectionIds = [...new Set(ids)];
    }
    if (body.skillIds !== undefined) {
      const ids = body.skillIds as string[];
      if (!ids.every(skill => skillCatalog.some(entry => entry.id === skill)))
        return c.json({ error: 'One or more skills no longer exist.' }, 400);
      next.skillIds = ids;
    }
    if (body.builtinTools !== undefined) next.metadata.builtinTools = body.builtinTools as string[];
    if (body.codeMode !== undefined) next.metadata.codeMode = Boolean(body.codeMode);
    stored.set(id, next);
    sync(id);
    return c.json({ id, name: next.name, ...(next.description !== undefined && { description: next.description }) });
  });

  return {
    stored,
    patches: () => structuredClone(patches),
    edit(agentId, change) {
      const record = stored.get(agentId);
      if (!record) return;
      stored.set(agentId, { ...record, ...structuredClone(change) });
      sync(agentId);
    },
    failNextPatch(status) {
      nextFailure = status;
    },
    holdReads() {
      let release = () => {};
      let reached = () => {};
      const wait = new Promise<void>(resolve => {
        release = resolve;
      });
      const held = new Promise<void>(resolve => {
        reached = resolve;
      });
      readHold = { wait, reached };
      return {
        held,
        stop: () => {
          readHold = undefined;
        },
        release,
      };
    },
    holdPatches() {
      let resume = () => {};
      patchHold = new Promise<void>(resolve => {
        resume = resolve;
      });
      return () => {
        patchHold = undefined;
        resume();
      };
    },
  };
}
