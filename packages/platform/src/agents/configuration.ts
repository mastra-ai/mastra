import type { MastraClient } from '@mastra/client-js';
import { getErrorFromUnknown } from '@mastra/core/error';
import { z } from 'zod';
import { MastraPlatformError } from '../provisioning/index';

/**
 * Conditions that decide when an instruction block applies. Workstation and this SDK keep them
 * exactly as stored; edit them in Mastra Platform.
 */
export type PlatformInstructionRules = Record<string, unknown>;

/**
 * One ordered block of a managed agent's stored instructions: literal text, an inline prompt
 * block, or a reference to a stored prompt block by ID.
 */
export type PlatformInstructionBlock =
  | { type: 'text'; content: string }
  | { type: 'prompt_block'; content: string; rules?: PlatformInstructionRules }
  | { type: 'prompt_block_ref'; id: string; rules?: PlatformInstructionRules };

/** A stored block of a kind this SDK doesn't know. It is sent back exactly as it was read. */
export interface PlatformUnknownInstructionBlock {
  type: string;
  [key: string]: unknown;
}

/** Instructions as the Platform stores them: plain text or ordered blocks, references intact. */
export type PlatformStoredInstructions = string | Array<PlatformInstructionBlock | PlatformUnknownInstructionBlock>;

const KNOWN_BLOCKS = new Set(['text', 'prompt_block', 'prompt_block_ref']);

/** Whether a stored block is one this SDK can edit; unknown kinds should be kept as they are. */
export function isKnownInstructionBlock(
  block: PlatformInstructionBlock | PlatformUnknownInstructionBlock,
): block is PlatformInstructionBlock {
  if (!KNOWN_BLOCKS.has(block.type)) return false;
  const fields = block as { id?: unknown; content?: unknown };
  return block.type === 'prompt_block_ref' ? typeof fields.id === 'string' : typeof fields.content === 'string';
}

/**
 * `PlatformAgent.update` published the change, but reloading the agent's instructions or tools
 * afterwards failed. `body` is the published agent. Don't repeat the update; refresh to recover.
 */
export class PlatformAgentReloadError extends MastraPlatformError {
  readonly published = true;
  constructor(message: string, agent: unknown, options?: { cause?: unknown }) {
    super(message, undefined, agent, options);
    this.name = 'PlatformAgentReloadError';
  }
}

/** A managed agent's saved configuration, as the Platform stores it. */
export interface PlatformAgentStoredConfig {
  id: string;
  name: string;
  description?: string;
  /** The instructions as stored: what an editor changes. */
  instructions: PlatformStoredInstructions;
  /** The instructions the agent runs with, prompt blocks resolved. Read-only. */
  resolvedInstructions?: string;
  /**
   * `true` when the Platform returned only the resolved instructions, not the stored ones. Then
   * `instructions` holds the resolution, and `update` refuses to change it: saving the resolution
   * would replace any prompt-block references with their current text.
   */
  instructionsReadOnly?: true;
  /** Gateway model as `provider/model`, e.g. `openai/gpt-5-mini`. */
  model?: string;
  /** Project Connect connections attached to the agent, as stored, including any no longer usable. */
  connectionIds: string[];
  /** The attached connections the agent can use now; the rest are inactive or gone. */
  usableConnectionIds: string[];
  /** Attached stored skills. `label` is the skill's name, or its ID when the skill is gone. */
  skills: Array<{ id: string; label: string }>;
  /** The chosen built-in tools, or `undefined` when the agent uses the Platform's defaults. */
  builtinTools?: string[];
  /** The names of the tools the agent has now, built-in ones included. */
  tools: string[];
  /** Whether tools are exposed through code mode. */
  codeMode: boolean;
}

/** Fields to change in an agent's configuration. Only the fields you pass are sent. */
export interface PlatformAgentConfigChanges {
  name?: string;
  description?: string;
  instructions?: PlatformStoredInstructions;
  model?: string;
  connectionIds?: string[];
  skillIds?: string[];
  builtinTools?: string[];
  codeMode?: boolean;
}

/** What a save published, read back from the Platform. */
export interface PlatformAgentConfigSaved {
  config: PlatformAgentStoredConfig;
  /** The fields the save sent; unchanged fields are left out. */
  changed: Array<keyof PlatformAgentConfigChanges>;
  /**
   * Why the local agent's resolved instructions or tools may be behind the saved configuration,
   * when reloading them after the save failed. Call `agent.refreshInstructions()` or
   * `agent.refreshTools()` to retry; the save itself is done and is not repeated.
   */
  runtimeWarning?: string;
}

/** A Gateway model a managed agent can run on. */
export interface PlatformAgentModelChoice {
  id: string;
  releaseDate?: string;
}

/** A group of the Platform's built-in tools. */
export interface PlatformBuiltinToolGroup {
  id: string;
  name: string;
  tools: Array<{ id: string; name: string; description?: string }>;
}

/** A stored skill that can be attached to an agent. */
export interface PlatformSkillChoice {
  id: string;
  name: string;
  description?: string;
}

/** Thrown when a field changed on the Platform after the configuration being edited was read. */
export class PlatformAgentConfigConflictError extends MastraPlatformError {
  constructor(
    readonly fields: Array<keyof PlatformAgentConfigChanges>,
    readonly current: PlatformAgentStoredConfig,
  ) {
    super(
      `Agent ${current.id} changed on the Platform since it was read (${fields.join(', ')}). Reload it and apply your changes again.`,
      409,
      current,
    );
    this.name = 'PlatformAgentConfigConflictError';
  }
}

const unknownBlock = z.object({ type: z.string() }).passthrough();
const storedInstructions = z.union([z.string(), z.array(unknownBlock)]);
const detailsSchema = z
  .object({
    name: z.string(),
    description: z.string().nullish(),
    instructions: z.unknown().optional(),
    storedInstructions: storedInstructions.nullish(),
    provider: z.string().nullish(),
    modelId: z.string().nullish(),
    tools: z.record(z.string(), z.unknown()).nullish(),
    metadata: z.object({}).passthrough().nullish(),
    attachedSkills: z.array(z.object({ id: z.string(), label: z.string().nullish() })).nullish(),
    attachedConnections: z.array(z.object({ id: z.string() }).passthrough()).nullish(),
  })
  .passthrough();
const stringList = z.array(z.string());

const ids = (list: z.ZodArray<z.ZodString>) =>
  list.refine(items => new Set(items).size === items.length, { message: 'IDs must not repeat' });
const nonEmptyIds = ids(z.array(z.string().trim().min(1)));
const changesSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(200),
    description: z.string().max(2_000),
    instructions: z.union([
      z.string().trim().min(1, 'Instructions are required'),
      z.array(unknownBlock).min(1, 'Instructions need at least one block'),
    ]),
    model: z.string().regex(/^[^/\s]+\/\S+$/, 'Model must be provider/model, e.g. openai/gpt-5-mini'),
    // The Platform attaches at most 100 connections to an agent.
    connectionIds: ids(z.array(z.string().trim().min(1)).max(100, 'An agent can have at most 100 connections')),
    skillIds: nonEmptyIds,
    builtinTools: nonEmptyIds,
    codeMode: z.boolean(),
  })
  .partial()
  .strict();

const FIELDS = [
  'name',
  'description',
  'instructions',
  'model',
  'connectionIds',
  'skillIds',
  'builtinTools',
  'codeMode',
] as const satisfies ReadonlyArray<keyof PlatformAgentConfigChanges>;

/** The stored value of a field, as `PlatformAgentConfigChanges` names it. */
function fieldOf(config: PlatformAgentStoredConfig, field: keyof PlatformAgentConfigChanges): unknown {
  if (field === 'skillIds') return config.skills.map(skill => skill.id);
  if (field === 'description') return config.description ?? '';
  return config[field];
}

/** JSON with object keys sorted, so equal values compare equal whatever order the Platform sends keys in. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** Saving an agent's configuration: the update itself, kept on `PlatformAgent`. */
export interface ConfigurableAgent {
  readonly id: string;
  update(input: PlatformAgentConfigChanges): Promise<unknown>;
}

/**
 * A managed agent's stored configuration: read it as saved, see the choices for each field, and
 * save changes against the version you read.
 *
 * The Platform has no conditional update, so `update` reads the agent again just before saving and
 * refuses when a field you change was changed by someone else since your read. A write landing
 * between that check and the save is not detected.
 */
export class PlatformAgentConfiguration {
  readonly #client: MastraClient;
  readonly #agent: ConfigurableAgent;

  constructor(client: MastraClient, agent: ConfigurableAgent) {
    this.#client = client;
    this.#agent = agent;
  }

  get #path() {
    return `/agents/${encodeURIComponent(this.#agent.id)}`;
  }

  /** The agent's configuration as stored on the Platform. */
  async read(options: { signal?: AbortSignal } = {}): Promise<PlatformAgentStoredConfig> {
    const raw = await this.#client.request<unknown>(this.#path, { signal: options.signal });
    const details = detailsSchema.parse(raw);
    const metadata = details.metadata ?? {};
    const connectionIds = stringList.safeParse(metadata.connectConnectionIds);
    const builtinTools = stringList.safeParse(metadata.builtinTools);
    const resolved = typeof details.instructions === 'string' ? details.instructions : undefined;
    return {
      id: this.#agent.id,
      name: details.name,
      ...(details.description ? { description: details.description } : {}),
      instructions: (details.storedInstructions ?? resolved ?? '') as PlatformStoredInstructions,
      ...(resolved !== undefined && { resolvedInstructions: resolved }),
      ...(details.storedInstructions == null && { instructionsReadOnly: true as const }),
      ...(details.modelId && { model: details.modelId }),
      connectionIds: connectionIds.success ? connectionIds.data : [],
      usableConnectionIds: (details.attachedConnections ?? []).map(connection => connection.id),
      skills: (details.attachedSkills ?? []).map(skill => ({ id: skill.id, label: skill.label || skill.id })),
      ...(builtinTools.success && { builtinTools: builtinTools.data }),
      tools: Object.keys(details.tools ?? {}),
      codeMode: metadata.codeMode !== false,
    };
  }

  /**
   * Saves the fields of `changes` that differ from the stored configuration, then reads it back.
   * `baseline` is the configuration the changes were made against: a field that has changed on
   * the Platform since then is a conflict, and nothing is saved.
   */
  async update(
    baseline: PlatformAgentStoredConfig,
    changes: PlatformAgentConfigChanges,
    options: { signal?: AbortSignal } = {},
  ): Promise<PlatformAgentConfigSaved> {
    const parsed = changesSchema.safeParse(changes);
    if (!parsed.success) {
      throw new MastraPlatformError(
        `Invalid configuration: ${parsed.error.issues.map(issue => issue.message).join('; ')}`,
        400,
        undefined,
      );
    }
    const touched = FIELDS.filter(field => changes[field] !== undefined);
    const current = await this.read(options);
    if (touched.includes('instructions') && current.instructionsReadOnly) {
      throw new MastraPlatformError(
        `Agent ${this.#agent.id}'s stored instructions were not returned, so they can't be changed here without replacing prompt-block references with their text`,
        400,
        undefined,
      );
    }
    const conflicts = touched.filter(field => !same(fieldOf(current, field), fieldOf(baseline, field)));
    if (conflicts.length) throw new PlatformAgentConfigConflictError(conflicts, current);
    const changed = touched.filter(field => !same(changes[field], fieldOf(current, field)));
    if (!changed.length) return { config: current, changed };
    const input = Object.fromEntries(changed.map(field => [field, changes[field]])) as PlatformAgentConfigChanges;
    let runtimeWarning: string | undefined;
    try {
      await this.#agent.update(input);
    } catch (error) {
      // Published, but the local agent's reload failed: report it; the save must not be repeated.
      if (!(error instanceof PlatformAgentReloadError)) throw error;
      runtimeWarning = error.message;
    }
    try {
      return { config: await this.read(), changed, ...(runtimeWarning && { runtimeWarning }) };
    } catch (error) {
      throw new MastraPlatformError(
        `Saved agent ${this.#agent.id}, but reading its configuration back failed: ${getErrorFromUnknown(error).message}. Reload to see it; the save is not repeated.`,
        undefined,
        { published: true, changed },
        { cause: error },
      );
    }
  }

  /** The Gateway models the agent can run on. */
  async listModels(options: { signal?: AbortSignal } = {}): Promise<PlatformAgentModelChoice[]> {
    const raw = await this.#client.request<unknown>(`${this.#path}/models`, { signal: options.signal });
    return z
      .object({ models: z.array(z.object({ id: z.string(), releaseDate: z.string().nullish() })) })
      .parse(raw)
      .models.map(({ id, releaseDate }) => ({ id, ...(releaseDate && { releaseDate }) }));
  }

  /** The built-in tools the Platform offers this project's agents, in groups. */
  async listBuiltinTools(options: { signal?: AbortSignal } = {}): Promise<PlatformBuiltinToolGroup[]> {
    const raw = await this.#client.request<unknown>('/agents/builtin-tools', { signal: options.signal });
    return z
      .object({
        groups: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            tools: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().nullish() })),
          }),
        ),
      })
      .parse(raw)
      .groups.map(group => ({
        id: group.id,
        name: group.name,
        tools: group.tools.map(({ description, ...tool }) => ({ ...tool, ...(description && { description }) })),
      }));
  }

  /** One page of the project's stored skills. Pages start at 0. */
  async listSkills(
    options: { page?: number; perPage?: number; signal?: AbortSignal } = {},
  ): Promise<{ skills: PlatformSkillChoice[]; page: number; perPage: number; total: number; hasMore: boolean }> {
    const { page, perPage } = z
      .object({ page: z.number().int().min(0).default(0), perPage: z.number().int().min(1).max(100).default(50) })
      .parse({ page: options.page, perPage: options.perPage });
    const raw = await this.#client.request<unknown>(`/agents/stored/skills?page=${page}&perPage=${perPage}`, {
      signal: options.signal,
    });
    const parsed = z
      .object({
        skills: z.array(
          z.object({ id: z.string(), name: z.string(), description: z.string().nullish() }).passthrough(),
        ),
        total: z.number(),
        page: z.number(),
        perPage: z.number().or(z.literal(false)),
        hasMore: z.boolean(),
      })
      .parse(raw);
    return {
      skills: parsed.skills.map(({ id, name, description }) => ({ id, name, ...(description && { description }) })),
      page: parsed.page,
      perPage: parsed.perPage === false ? parsed.total : parsed.perPage,
      total: parsed.total,
      hasMore: parsed.hasMore,
    };
  }
}
