import { Memory } from '@mastra/memory';
import { Agent } from '@mastra/core/agent';
import type { AgentInstructions, ToolsInput } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core';
import { Workspace, CompositeVersionedSkillSource } from '@mastra/core/workspace';
import type { SkillSource, VersionedSkillEntry } from '@mastra/core/workspace';
import type { MastraMemory, MemoryConfig, SerializedMemoryConfig, SharedMemoryConfig } from '@mastra/core/memory';
import type { MastraVector as MastraVectorProvider } from '@mastra/core/vector';
import type { ToolAction } from '@mastra/core/tools';
import type { Workflow } from '@mastra/core/workflows';
import type { MastraScorers } from '@mastra/core/evals';
import type {
  StorageResolvedAgentType,
  StorageAgentSnapshotType,
  StorageScorerConfig,
  StorageToolConfig,
  StorageMCPClientToolsConfig,
  StorageSkillConfig,
  StorageCreateAgentInput,
  StorageUpdateAgentInput,
  StorageListAgentsInput,
  StorageListAgentsOutput,
  StorageListAgentsResolvedOutput,
  StorageConditionalVariant,
  StorageConditionalField,
  StorageDefaultOptions,
  StorageModelConfig,
  StorageResolvedPromptBlockType,
  StorageResolvedSkillType,
  AgentInstructionBlock,
  StoredProcessorGraph,
  StorageWorkspaceRef,
  StorageBrowserRef,
  StorageMemoryRef,
} from '@mastra/core/storage';
import { convertSchemaToZod } from '@mastra/schema-compat';

import type { AgentVersion, CreateVersionInput } from '@mastra/core/storage/domains/agents';
import type { MastraBrowser } from '@mastra/core/browser';
import type { EditorAgentListSummary } from '@mastra/core/editor';

import { RequestContext } from '@mastra/core/request-context';
import { resolveStoredToolProviders } from '@mastra/core/tool-provider';
import type { ToolProviders } from '@mastra/core/tool-provider';

import { evaluateRuleGroup } from '../rule-evaluator';
import { resolveInstructionBlocks } from '../instruction-builder';
import { hydrateProcessorGraph, selectFirstMatchingGraph } from '../processor-graph-hydrator';
import { CrudEditorNamespace } from './base';
import type { StorageAdapter } from './base';
import { EditorMCPNamespace } from './mcp';
import { createVersionFromSnapshotUpdate, getProvidedSnapshotFields } from './versioned-update';
import { computeInlineWorkspaceIdentity } from './workspace-identity';

type AgentEditorConfig =
  | false
  | {
      instructions?: boolean;
      tools?: boolean | { description?: boolean };
      model?: boolean;
    };

const AGENT_SNAPSHOT_CONFIG_FIELDS = [
  'name',
  'description',
  'instructions',
  'model',
  'modelList',
  'tools',
  'defaultOptions',
  'workflows',
  'agents',
  'integrationTools',
  'toolProviders',
  'inputProcessors',
  'outputProcessors',
  'memory',
  'scorers',
  'requestContextSchema',
  'mcpClients',
  'skills',
  'skillsFormat',
  'workspace',
  'browser',
  'durable',
] as const satisfies (keyof StorageAgentSnapshotType)[];

// ============================================================================
// Builder Defaults
// ============================================================================

/** Fields from builder.configuration.agent that can be applied as creation defaults */
const BUILDER_DEFAULT_FIELDS = ['memory', 'workspace', 'browser'] as const;

/**
 * Shape of `configuration.agent.models.default` entries (mirrors
 * `DefaultModelEntry` from `@mastra/core/agent-builder/ee` without the type-level
 * narrowing — this file only cares about the runtime shape).
 */
type DefaultModelEntryRuntime = {
  kind?: 'custom';
  provider: string;
  modelId: string;
};

/**
 * Convert the admin's `DefaultModelEntry` (`{ provider, modelId }`) into the
 * stored `StorageModelConfig` (`{ provider, name }`) used by every agent record.
 */
function defaultModelToStored(entry: DefaultModelEntryRuntime): StorageModelConfig {
  return { provider: entry.provider, name: entry.modelId };
}

/**
 * Built-in baseline defaults applied when the admin has not pinned a
 * `configuration.agent.<field>` value AND the user did not provide one on
 * the creation input. Explicit `null` on input still wins (opt-out).
 */
const BUILDER_BASELINE_DEFAULTS: Partial<Record<(typeof BUILDER_DEFAULT_FIELDS)[number], unknown>> = {
  memory: { observationalMemory: true } satisfies SerializedMemoryConfig,
};

/** Model used for observational memory when a builder agent stores `observationalMemory: true`. */
const BUILDER_DEFAULT_OM_MODEL = 'openai/gpt-5.4-mini';

/**
 * Apply builder defaults to agent creation input.
 * Only applies for fields where input is `undefined` (not `null` — null is explicit disable).
 *
 * Resolution order per field:
 *   1. `input[field]` — user intent always wins
 *   2. `builderAgentConfig[field]` — admin-pinned default
 *   3. `BUILDER_BASELINE_DEFAULTS[field]` — built-in default (e.g. observational memory on)
 *
 * `model` is special-cased: it is NOT in `BUILDER_DEFAULT_FIELDS` because the
 * stored shape (`{ provider, name }`) differs from the admin-config shape
 * (`{ provider, modelId }`). It also must never overwrite a conditional model
 * already present on `input`.
 */
function applyBuilderDefaults(
  input: StorageCreateAgentInput,
  builderAgentConfig: Record<string, unknown> | undefined,
): StorageCreateAgentInput {
  const defaults: Partial<StorageCreateAgentInput> = {};

  for (const field of BUILDER_DEFAULT_FIELDS) {
    if (input[field] !== undefined) continue;
    const adminValue = builderAgentConfig?.[field];
    if (adminValue !== undefined) {
      (defaults as Record<string, unknown>)[field] = adminValue;
      continue;
    }
    const baseline = BUILDER_BASELINE_DEFAULTS[field];
    if (baseline !== undefined) {
      (defaults as Record<string, unknown>)[field] = baseline;
    }
  }

  // Seed `model` from the admin's `models.default` only when input omits it.
  // Conditional models are preserved verbatim (they are objects but not the
  // admin-config shape, and the user's intent always wins).
  if (input.model === undefined && builderAgentConfig) {
    const models = (builderAgentConfig.models ?? undefined) as { default?: DefaultModelEntryRuntime } | undefined;
    const adminDefault = models?.default;
    if (adminDefault && typeof adminDefault.provider === 'string' && typeof adminDefault.modelId === 'string') {
      (defaults as Record<string, unknown>).model = defaultModelToStored(adminDefault);
    }
  }

  return Object.keys(defaults).length > 0 ? { ...input, ...defaults } : input;
}

function getProvidedAgentRecordFields(input: StorageUpdateAgentInput): StorageUpdateAgentInput | null {
  const { id, authorId, visibility, activeVersionId, metadata, status } = input;
  const recordFields: StorageUpdateAgentInput = { id };

  if (authorId !== undefined) recordFields.authorId = authorId;
  if (visibility !== undefined) recordFields.visibility = visibility;
  if (activeVersionId !== undefined) recordFields.activeVersionId = activeVersionId;
  if (metadata !== undefined) recordFields.metadata = metadata;
  if (status !== undefined) recordFields.status = status;

  return Object.keys(recordFields).length > 1 ? recordFields : null;
}

function isMemoryIdRef(ref: StorageMemoryRef | undefined): ref is { type: 'id'; memoryId: string } {
  return !!ref && 'type' in ref && ref.type === 'id';
}

/** Tagged inline refs and legacy untagged configs both resolve to the serialized config. */
function unwrapInlineMemory(ref: Exclude<StorageMemoryRef, { type: 'id' }>): SerializedMemoryConfig {
  return 'type' in ref && ref.type === 'inline' ? ref.config : (ref as SerializedMemoryConfig);
}

// ============================================================================
// EditorAgentNamespace
// ============================================================================

export class EditorAgentNamespace extends CrudEditorNamespace<
  StorageCreateAgentInput,
  StorageUpdateAgentInput,
  StorageListAgentsInput,
  StorageListAgentsOutput,
  StorageListAgentsResolvedOutput,
  StorageResolvedAgentType,
  Agent
> {
  /** IDs of stored agents this namespace registered with Mastra. */
  private _registeredStoredAgentIds = new Set<string>();

  protected async getStorageAdapter(): Promise<
    StorageAdapter<
      StorageCreateAgentInput,
      StorageUpdateAgentInput,
      StorageListAgentsInput,
      StorageListAgentsOutput,
      StorageListAgentsResolvedOutput,
      StorageResolvedAgentType
    >
  > {
    const storage = this.mastra?.getStorage();
    if (!storage) throw new Error('Storage is not configured');
    const store = await storage.getStore('agents');
    if (!store) throw new Error('Agents storage domain is not available');

    return {
      create: input => store.create({ agent: input }),
      getByIdResolved: async (id, options) => {
        if (options?.versionId || options?.versionNumber !== undefined) {
          // Fetch the agent metadata first
          const agent = await store.getById(id);
          if (!agent) return null;

          // Fetch the specific version
          const version = options.versionId
            ? await store.getVersion(options.versionId)
            : await store.getVersionByNumber(id, options.versionNumber!);

          if (!version) return null;
          if (version.agentId !== id) {
            throw new Error(`Version "${version.id}" does not belong to agent "${id}"`);
          }

          const {
            id: versionId,
            agentId: _aId,
            versionNumber: _vn,
            changedFields: _cf,
            changeMessage: _cm,
            createdAt: _ca,
            ...snapshotConfig
          } = version;
          return { ...agent, ...snapshotConfig, resolvedVersionId: versionId } as StorageResolvedAgentType;
        }
        return store.getByIdResolved(id, options?.status ? { status: options.status } : undefined);
      },
      update: input => store.update(input),
      delete: id => store.delete(id),
      list: args => store.list(args),
      listResolved: args => store.listResolved(args),
    };
  }

  /**
   * Hydrate a stored agent config into a runtime Agent instance.
   */
  protected async hydrate(storedAgent: StorageResolvedAgentType): Promise<Agent> {
    return this.createAgentFromStoredConfig(storedAgent);
  }

  /**
   * The stored agents a list reports, without building one: the stored rows, the latest version of
   * each row, and the prompt blocks and skills the list shares. Nothing here builds an agent, so no
   * agent's tools, workflows, memory or model list costs anything.
   *
   * The rows and their latest versions are read through the store's batched calls — one query each
   * on the PostgreSQL and LibSQL agent stores, a single pass in memory, and one version per row on
   * an adapter with no override. The skill and prompt-block versions behind `listResolved` are the
   * store's own: one query for skills on those two stores, one read per block for prompt blocks.
   */
  async listSummaries(
    args?: StorageListAgentsInput,
    options?: { requestContext?: RequestContext },
  ): Promise<EditorAgentListSummary[]> {
    const storage = this.mastra?.getStorage();
    if (!storage) return [];
    const agentStore = await storage.getStore('agents');
    if (!agentStore) return [];

    // Every row the caller asked for, whatever its status: an agent its author just published has to
    // be in the list, and asking for one status filters the rows down to that status and hides the
    // rest. Each row then resolves with its latest version — the version the agent runs, and the one
    // the route's own stored-agent path builds — from one call of the store's latest-version read
    // rather than a version read per row.
    const { agents } = await agentStore.listResolvedLatest({ ...args, perPage: false });
    if (agents.length === 0) return [];

    const context = options?.requestContext?.toJSON() ?? {};

    const wantedSkills = new Set<string>();
    const wantedBlocks = new Set<string>();
    for (const agent of agents) {
      for (const id of this.summarySkillIds(agent.skills, context)) wantedSkills.add(id);
      for (const id of this.summaryBlockIds(agent.instructions, context)) wantedBlocks.add(id);
    }

    // One read each, and only when an agent in the list actually uses one.
    const skillsById = new Map<string, StorageResolvedSkillType>();
    if (wantedSkills.size > 0) {
      const skillStore = await storage.getStore('skills');
      const { skills } = (await skillStore?.listResolved({ perPage: false })) ?? { skills: [] };
      for (const skill of skills) skillsById.set(skill.id, skill);
    }

    const blocksById = new Map<string, StorageResolvedPromptBlockType>();
    if (wantedBlocks.size > 0) {
      const blockStore = await storage.getStore('promptBlocks');
      const { promptBlocks } = (await blockStore?.listResolved({ perPage: false })) ?? { promptBlocks: [] };
      for (const block of promptBlocks) blocksById.set(block.id, block);
    }

    return await Promise.all(
      agents.map(async agent => {
        const instructions = await this.summarizeInstructions(agent.instructions, context, blocksById);
        const description = agent.description;
        const metadata = agent.metadata;
        const activeVersionId = agent.activeVersionId;

        return {
          id: agent.id,
          name: agent.name,
          ...(description !== undefined && { description }),
          ...(metadata !== undefined && { metadata }),
          ...(instructions !== undefined && { instructions }),
          // A skill the project has since deleted is left out rather than reported without a name.
          skills: this.summarySkillIds(agent.skills, context).flatMap(id => {
            const skill = skillsById.get(id);
            if (!skill) return [];
            const { license } = skill;
            return [{ name: skill.name, description: skill.description, ...(license !== undefined && { license }) }];
          }),
          status: agent.status,
          ...(activeVersionId !== undefined && { activeVersionId }),
          // Compared against the version this row resolved with, so a row that has an unpublished
          // edit says so rather than showing the edit without a word.
          hasDraft: Boolean(agent.resolvedVersionId && activeVersionId && agent.resolvedVersionId !== activeVersionId),
          authorId: agent.authorId ?? null,
          ...(agent.visibility !== undefined && { visibility: agent.visibility }),
        };
      }),
    );
  }

  /** The skill ids an agent's stored config asks for, with any rule-gated variants the context meets. */
  private summarySkillIds(skills: StorageResolvedAgentType['skills'], context: Record<string, unknown>): string[] {
    if (!skills) return [];
    const maps = this.isConditionalVariants(skills)
      ? skills.filter(variant => !variant.rules || evaluateRuleGroup(variant.rules, context)).map(({ value }) => value)
      : [skills];
    return [...new Set(maps.flatMap(map => Object.keys(map ?? {})))];
  }

  /** The prompt blocks an agent's instructions reference and this context keeps. */
  private summaryBlockIds(
    instructions: string | AgentInstructionBlock[] | undefined,
    context: Record<string, unknown>,
  ): string[] {
    if (!Array.isArray(instructions)) return [];
    const ids = instructions
      .filter(
        (block): block is Extract<AgentInstructionBlock, { type: 'prompt_block_ref' }> =>
          block.type === 'prompt_block_ref',
      )
      .filter(block => !block.rules || evaluateRuleGroup(block.rules, context))
      .map(block => block.id);
    return [...new Set(ids)];
  }

  /**
   * An agent's instructions as the list reports them: text stored as a string passes through,
   * blocks are rendered from the blocks the list already read.
   */
  private async summarizeInstructions(
    instructions: string | AgentInstructionBlock[] | undefined,
    context: Record<string, unknown>,
    blocks: Map<string, StorageResolvedPromptBlockType>,
  ): Promise<string | undefined> {
    if (instructions === undefined || instructions === null) return undefined;
    if (typeof instructions === 'string') return instructions;
    if (instructions.length === 0) return '';
    return resolveInstructionBlocks(instructions, context, {
      resolvePromptBlock: async id => blocks.get(id) ?? null,
      includePromptBlockLabels: true,
    });
  }

  override async update(input: StorageUpdateAgentInput): Promise<Agent> {
    this.ensureRegistered();
    const storage = this.mastra?.getStorage();
    if (!storage) throw new Error('Storage is not configured');
    const store = await storage.getStore('agents');
    if (!store) throw new Error('Agents storage domain is not available');

    const existing = await store.getById(input.id);
    if (!existing) {
      throw new Error(`Agent with id ${input.id} not found`);
    }

    const providedConfig = getProvidedSnapshotFields<StorageAgentSnapshotType>(
      input as Record<string, unknown>,
      AGENT_SNAPSHOT_CONFIG_FIELDS,
    );
    if ('workspace' in providedConfig) {
      await this.ensureStoredWorkspaceRefs(providedConfig.workspace);
    }

    if (Object.keys(providedConfig).length > 0) {
      await createVersionFromSnapshotUpdate<AgentVersion, CreateVersionInput, StorageAgentSnapshotType>({
        store,
        parentId: input.id,
        parentIdField: 'agentId',
        snapshotFields: AGENT_SNAPSHOT_CONFIG_FIELDS,
        providedConfig,
      });
    }

    const recordFields = getProvidedAgentRecordFields(input);
    if (recordFields) {
      await store.update(recordFields);
    }

    this._cache.delete(input.id);
    this.onCacheEvict(input.id);

    const existingCodeAgent = this.getCodeDefinedAgent(input.id);
    if (existingCodeAgent) {
      const hydrated = await this.applyStoredOverrides(existingCodeAgent, { status: 'draft' });
      this._cache.set(input.id, hydrated);
      return hydrated;
    }

    const resolved = await store.getByIdResolved(input.id, { status: 'draft' });
    if (!resolved) {
      throw new Error(`Failed to resolve entity ${input.id} after update`);
    }

    const hydrated = await this.hydrate(resolved);
    this._cache.set(input.id, hydrated);
    return hydrated;
  }

  /**
   * Create a new agent, applying builder defaults for fields not specified in input.
   * Also ensures the referenced workspace (if any) is persisted as a stored workspace.
   */
  async create(input: StorageCreateAgentInput): Promise<Agent> {
    let finalInput = input;

    if (this.editor.hasEnabledBuilderConfig()) {
      const builder = await this.editor.resolveBuilder();
      const agentConfig = builder?.getConfiguration()?.agent;
      finalInput = applyBuilderDefaults(input, agentConfig);
    }

    // Ensure the workspace referenced by the agent exists in stored workspaces
    await this.ensureStoredWorkspace(finalInput.workspace as StorageWorkspaceRef | undefined);

    // When creating a stored override for an agent that is already defined in
    // code, the stored snapshot is an intentionally partial override (e.g.
    // descriptions-only agents carry no instructions/model/name). Hydrating it
    // as a standalone agent would fail because Agent requires a model. Persist
    // the override and return the existing code-defined runtime agent instead.
    const existingCodeAgent = this.getCodeDefinedAgent(finalInput.id);
    if (existingCodeAgent) {
      const adapter = await this.getStorageAdapter();
      await adapter.create(finalInput);
      this._cache.set(finalInput.id, existingCodeAgent);
      return existingCodeAgent;
    }

    return super.create(finalInput);
  }

  /**
   * Returns the registered agent when it is defined by the project, either in code (`'code'`) or in an
   * `agents/<name>/` folder (`'fs'`). Stored records for these agents are overrides layered on top.
   */
  private getCodeDefinedAgent(id: string): Agent | undefined {
    let agent: Agent | undefined;
    try {
      agent = this.mastra?.getAgentById(id);
    } catch {
      return undefined;
    }
    return agent?.source === 'code' || agent?.source === 'fs' ? agent : undefined;
  }

  private async ensureStoredWorkspaceRefs(
    workspace: StorageAgentSnapshotType['workspace'] | null | undefined,
  ): Promise<void> {
    if (!workspace) return;

    if (this.isConditionalVariants(workspace)) {
      for (const variant of workspace) {
        await this.ensureStoredWorkspace(variant.value);
      }
      return;
    }

    await this.ensureStoredWorkspace(workspace);
  }

  /**
   * Ensure a workspace reference is persisted in the DB.
   *
   * For `type: 'id'`: looks up the runtime workspace, serializes its config,
   * and creates a stored workspace record if one doesn't already exist.
   *
   * For `type: 'inline'`: derives a deterministic ID from the config and
   * persists it as a stored workspace if one doesn't already exist.
   */
  private async ensureStoredWorkspace(workspaceRef: StorageWorkspaceRef | undefined): Promise<void> {
    if (!workspaceRef) return;

    const workspaceNs = this.editor.workspace;
    if (!workspaceNs) return;

    try {
      if (workspaceRef.type === 'id') {
        // Check if already stored in DB
        const existing = await workspaceNs.getById(workspaceRef.workspaceId);
        if (existing) return;

        // Not in DB — look up the runtime workspace and serialize it
        const runtimeWorkspace = this.mastra?.getWorkspaceById(workspaceRef.workspaceId);
        if (!runtimeWorkspace) {
          this.logger?.warn(
            `[ensureStoredWorkspace] Workspace '${workspaceRef.workspaceId}' not found in runtime registry, cannot persist`,
          );
          return;
        }

        const snapshot = await workspaceNs.snapshotFromWorkspace(runtimeWorkspace);
        await workspaceNs.create({
          id: workspaceRef.workspaceId,
          metadata: { source: 'builder', builderWorkspaceId: workspaceRef.workspaceId },
          ...snapshot,
        });
        this.logger?.debug(`[ensureStoredWorkspace] Persisted runtime workspace '${workspaceRef.workspaceId}' to DB`);
      } else if (workspaceRef.type === 'inline') {
        // Derive a deterministic, key-order-independent ID from the inline config
        const { workspaceId, configHash } = computeInlineWorkspaceIdentity(workspaceRef.config);

        // Check if already stored in DB
        const existing = await workspaceNs.getById(workspaceId);
        if (existing) return;

        await workspaceNs.create({
          id: workspaceId,
          metadata: { source: 'builder', builderConfigHash: configHash },
          ...workspaceRef.config,
        });
        this.logger?.debug(`[ensureStoredWorkspace] Persisted inline workspace '${workspaceId}' to DB`);
      } else if (workspaceRef.type === 'provider') {
        // Provider-based workspaces are resolved at hydration time via the editor's
        // workspace provider registry. The provider ref is stored directly in the
        // agent snapshot — no separate workspace record needed.
      }
    } catch (error) {
      // Don't fail agent creation if workspace persistence fails
      this.logger?.warn('[ensureStoredWorkspace] Failed to persist workspace', { error });
    }
  }

  protected override onCacheEvict(id: string): void {
    // Drop ownership tracking regardless of the registry outcome so the set
    // never leaks stale IDs.
    this._registeredStoredAgentIds.delete(id);
    // Only remove stored agents from the Mastra registry.
    // Code-defined agents must survive cache eviction because they live
    // in code and may only have a stored config overlay.
    try {
      const existing = this.mastra?.getAgentById(id);
      if (existing?.source === 'stored') {
        this.mastra?.removeAgent(id);
      }
    } catch {
      // Agent not found in registry — nothing to remove
    }
  }

  /**
   * Clear cached agents. Extends the base clear-all to also evict stored agents
   * that were registered with Mastra via version-specific requests, which skip
   * the value cache and would otherwise survive a no-ID clearCache().
   */
  override clearCache(id?: string): void {
    super.clearCache(id);
    // Targeted clears already ran onCacheEvict(id) (which pruned the set) via
    // the base implementation; only clear-all needs to mop up untracked-in-cache
    // registrations.
    if (id) return;
    for (const registeredId of Array.from(this._registeredStoredAgentIds)) {
      this.onCacheEvict(registeredId);
    }
  }

  /**
   * Evict all cached agents that reference a given skill ID.
   * Called by EditorSkillNamespace after a skill is published so that
   * subsequent agent.getById() calls re-hydrate with the updated skill version.
   */
  invalidateAgentsReferencingSkill(skillId: string): void {
    for (const [agentId, agent] of this._cache.entries()) {
      const raw = (agent as Agent).toRawConfig?.();
      if (!raw?.skills) continue;

      const skillsField = raw.skills;
      let found = false;

      if (Array.isArray(skillsField)) {
        // StorageConditionalVariant<Record<string, StorageSkillConfig>>[]
        found = skillsField.some(
          (variant: { value?: Record<string, unknown> }) => variant?.value && skillId in variant.value,
        );
      } else if (typeof skillsField === 'object' && skillsField !== null) {
        // Plain Record<string, StorageSkillConfig>
        found = skillId in (skillsField as Record<string, unknown>);
      }

      if (found) {
        this.logger?.debug(
          `[invalidateAgentsReferencingSkill] Evicting agent "${agentId}" (references skill "${skillId}")`,
        );
        this._cache.delete(agentId);
        this.onCacheEvict(agentId);
      }
    }
  }

  /**
   * Apply stored configuration overrides to a code-defined agent.
   *
   * When a stored config exists for the given agent's ID, the following fields
   * from the stored config override the code agent's values (if explicitly set):
   * - `instructions` — system prompt
   * - `tools` — tool selection with description overrides (merged on top of code tools)
   * - `modelList` — ordered serializable fallback settings matched to code entries by ID
   *
   * Fields that are absent or undefined in the stored config are left untouched.
   * Workspace, memory, and other code-defined fields are never overridden because they
   * may contain SDK instances or dynamic functions that cannot be safely serialized.
   * Returns the (possibly mutated) agent.
   */
  async applyStoredOverrides(
    agent: Agent,
    options?: { status?: 'draft' | 'published' } | { versionId: string },
    requestContext?: RequestContext,
  ): Promise<Agent> {
    const editorConfig = (
      agent as Agent & { __getEditorConfig?: () => AgentEditorConfig | undefined }
    ).__getEditorConfig?.();
    if (editorConfig === false) {
      return agent;
    }

    const instructionsEditable = editorConfig === undefined ? true : editorConfig.instructions === true;
    const modelEditable = editorConfig !== undefined && editorConfig.model === true;
    const toolsConfig = editorConfig === undefined ? true : editorConfig.tools;
    const toolsEditable = toolsConfig === true;
    const toolDescriptionsEditable =
      typeof toolsConfig === 'object' && toolsConfig !== null && toolsConfig.description === true;
    // Instructions are exclusively owned by the editor only when `editor: { instructions: true }`
    // is set explicitly — code is then forbidden from providing instructions at all (see
    // `EditorOwnsInstructions` in `@mastra/core/agent/types`). When `editor` is omitted, code still
    // carries real instructions as a fallback, so there is nothing to fail closed on.
    const instructionsOwnedByEditor = editorConfig !== undefined && editorConfig.instructions === true;
    const requestedStatus = options && !('versionId' in options) ? (options.status ?? 'draft') : undefined;

    const failClosed = (reason: string): never => {
      throw new Error(
        `Agent "${agent.id}" delegates instructions to the editor ("editor: { instructions: true }") but ${reason}. ` +
          `Publish a version in Studio before running this agent${requestedStatus === 'published' ? ", or request status: 'draft' instead" : ''}.`,
      );
    };

    let storedConfig: StorageResolvedAgentType | null = null;
    try {
      this.ensureRegistered();
      const adapter = await this.getStorageAdapter();
      const resolvedOptions: { versionId: string } | { status: 'draft' | 'published' | 'archived' } =
        options && 'versionId' in options
          ? { versionId: options.versionId }
          : { status: (options as { status?: 'draft' | 'published' } | undefined)?.status ?? 'draft' };
      storedConfig = await adapter.getByIdResolved(agent.id, resolvedOptions);
    } catch (error) {
      // If a specific versionId was requested, don't fail open — propagate the error
      if (options && 'versionId' in options) {
        throw error;
      }
      if (instructionsOwnedByEditor) {
        throw new Error(
          `Agent "${agent.id}" delegates instructions to the editor ("editor: { instructions: true }") but the stored configuration could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Editor not registered, storage not available, or agent not found — return unchanged
      return agent;
    }

    if (!storedConfig) {
      if (instructionsOwnedByEditor) {
        failClosed('no stored agent configuration exists yet');
      }
      return agent;
    }

    // If requesting published status but no version has been published, don't override the code-defined agent
    const requestedPublished = options && !('versionId' in options) && options.status === 'published';
    if (requestedPublished && !storedConfig.activeVersionId) {
      if (instructionsOwnedByEditor) {
        failClosed('no version has been published');
      }
      return agent;
    }

    // A resolved record can still carry no instructions (e.g. a version published before any
    // were written). That leaves an editor-owned agent with its empty code default just like the
    // unresolved cases above, so it must fail closed here too.
    if (instructionsOwnedByEditor && (storedConfig.instructions === undefined || storedConfig.instructions === null)) {
      failClosed('the stored agent configuration has no instructions');
    }

    // Fork the agent so overrides don't mutate the singleton instance
    const fork = agent.__fork();

    this.logger?.debug(`[applyStoredOverrides] Applying stored overrides to code agent "${agent.id}"`);

    // --- Instructions ---
    if (instructionsEditable && storedConfig.instructions !== undefined && storedConfig.instructions !== null) {
      const resolved = this.resolveStoredInstructions(storedConfig.instructions);
      if (resolved !== undefined) {
        fork.__updateInstructions(this.mergeInstructionEnvelope(agent, resolved));
      }
    }

    // --- Model list ---
    if (modelEditable && storedConfig.modelList) {
      const codeModel = fork.__getOverridableFields().model;
      if (!Array.isArray(codeModel)) {
        throw new Error(
          `Agent "${agent.id}" delegates its model list to the editor but its code-defined model is not a static fallback list.`,
        );
      }

      const codeModelsById = new Map(codeModel.map(model => [model.id, model]));
      const appliedModelIds = new Set<string>();
      const modelList = storedConfig.modelList.flatMap(storedModel => {
        const codeModelEntry = codeModelsById.get(storedModel.id);
        if (!codeModelEntry) {
          this.logger?.warn(
            `[applyStoredOverrides] Ignoring stale stored model-list entry "${storedModel.id}" for agent "${agent.id}"`,
          );
          return [];
        }
        appliedModelIds.add(storedModel.id);

        const codeModelRef =
          typeof codeModelEntry.model === 'string'
            ? codeModelEntry.model
            : 'id' in codeModelEntry.model && typeof codeModelEntry.model.id === 'string'
              ? codeModelEntry.model.id
              : 'provider' in codeModelEntry.model &&
                  'modelId' in codeModelEntry.model &&
                  typeof codeModelEntry.model.provider === 'string' &&
                  typeof codeModelEntry.model.modelId === 'string'
                ? `${codeModelEntry.model.provider}/${codeModelEntry.model.modelId}`
                : undefined;
        const storedModelRef = `${storedModel.provider}/${storedModel.modelId}`;

        return [
          {
            ...codeModelEntry,
            id: storedModel.id,
            model: codeModelRef === storedModelRef ? codeModelEntry.model : storedModelRef,
            enabled: storedModel.enabled,
            maxRetries: storedModel.maxRetries,
            maxRetriesConfigured: true,
          },
        ];
      });
      modelList.push(
        ...codeModel.flatMap(model =>
          model.id && !appliedModelIds.has(model.id)
            ? [
                {
                  ...model,
                  id: model.id,
                  enabled: model.enabled ?? true,
                  maxRetries: model.maxRetries ?? 0,
                  maxRetriesConfigured: 'maxRetriesConfigured' in model ? (model.maxRetriesConfigured ?? false) : false,
                },
              ]
            : [],
        ),
      );
      fork.__updateModel({ model: modelList });
    }

    // --- Tools (merge: stored tools override code tools, code tools not in stored config are preserved) ---
    const hasStoredTools = storedConfig.tools != null;
    const hasStoredMCPClients = storedConfig.mcpClients != null;
    const hasStoredIntegrationTools = storedConfig.integrationTools != null;
    const hasStoredToolProviders =
      storedConfig.toolProviders != null && Object.keys(storedConfig.toolProviders as object).length > 0;

    if (
      toolsEditable &&
      (hasStoredTools || hasStoredMCPClients || hasStoredIntegrationTools || hasStoredToolProviders)
    ) {
      const hasConditionalTools = this.isConditionalVariants(storedConfig.tools);
      const hasConditionalMCPClients =
        storedConfig.mcpClients != null && this.isConditionalVariants(storedConfig.mcpClients);
      const hasConditionalIntegrationTools =
        storedConfig.integrationTools != null && this.isConditionalVariants(storedConfig.integrationTools);
      const hasConditionalToolProviders =
        storedConfig.toolProviders != null && this.isConditionalVariants(storedConfig.toolProviders);
      // toolProviders need request-time context for `caller-supplied` scope, so they
      // always force the dynamic branch (mirrors the create-stored-agent path).
      const isDynamicTools =
        hasConditionalTools ||
        hasConditionalMCPClients ||
        hasConditionalIntegrationTools ||
        hasStoredIntegrationTools ||
        hasConditionalToolProviders ||
        hasStoredToolProviders;

      if (isDynamicTools) {
        // Wrap in a dynamic function that merges at request time
        const originalTools = agent.listTools.bind(agent);
        const toolsFn = async ({ requestContext }: { requestContext: RequestContext }): Promise<ToolsInput> => {
          const codeTools = await originalTools({ requestContext });
          const ctx = requestContext.toJSON();

          const resolvedToolsConfig = hasConditionalTools
            ? this.accumulateObjectVariants(
                storedConfig!.tools as StorageConditionalVariant<Record<string, StorageToolConfig>>[],
                ctx,
              )
            : (storedConfig!.tools as Record<string, StorageToolConfig> | undefined);
          const registryTools = this.resolveStoredTools(resolvedToolsConfig);

          const resolvedMCPClientsConfig = hasConditionalMCPClients
            ? this.accumulateObjectVariants(
                storedConfig!.mcpClients as StorageConditionalVariant<Record<string, StorageMCPClientToolsConfig>>[],
                ctx,
              )
            : (storedConfig!.mcpClients as Record<string, StorageMCPClientToolsConfig> | undefined);
          const mcpTools = await this.resolveStoredMCPTools(resolvedMCPClientsConfig, requestContext);

          const resolvedIntegrationToolsConfig = hasConditionalIntegrationTools
            ? this.accumulateObjectVariants(
                storedConfig!.integrationTools as StorageConditionalVariant<
                  Record<string, StorageMCPClientToolsConfig>
                >[],
                ctx,
              )
            : (storedConfig!.integrationTools as Record<string, StorageMCPClientToolsConfig> | undefined);
          const integrationTools = await this.resolveStoredIntegrationTools(
            resolvedIntegrationToolsConfig,
            requestContext,
          );

          // Resolve tool providers (v1 toolProviders)
          const resolvedToolProvidersConfig = hasConditionalToolProviders
            ? this.accumulateObjectVariants(
                storedConfig!.toolProviders as StorageConditionalVariant<ToolProviders>[],
                ctx,
              )
            : (storedConfig!.toolProviders as ToolProviders | undefined);
          const providerTools = await resolveStoredToolProviders(
            resolvedToolProvidersConfig,
            (providerId: string) => this.editor.getToolProviderOrThrow(providerId),
            {
              requestContext,
              authorId: storedConfig!.authorId,
              logger: this.logger,
            },
          );

          return { ...codeTools, ...registryTools, ...mcpTools, ...integrationTools, ...providerTools };
        };
        fork.__setTools(toolsFn);
      } else {
        // Static tools — resolve once and merge
        const codeTools = await fork.listTools();
        const registryTools = this.resolveStoredTools(
          storedConfig.tools as Record<string, StorageToolConfig> | undefined,
        );
        const mcpTools = await this.resolveStoredMCPTools(
          storedConfig.mcpClients as Record<string, StorageMCPClientToolsConfig> | undefined,
          requestContext,
        );
        const integrationTools = await this.resolveStoredIntegrationTools(
          storedConfig.integrationTools as Record<string, StorageMCPClientToolsConfig> | undefined,
        );
        fork.__setTools({ ...codeTools, ...registryTools, ...mcpTools, ...integrationTools });
      }
    } else if (toolDescriptionsEditable && hasStoredTools) {
      const hasConditionalTools = this.isConditionalVariants(storedConfig.tools);

      if (hasConditionalTools) {
        const originalTools = agent.listTools.bind(agent);
        const toolsFn = async ({ requestContext }: { requestContext: RequestContext }): Promise<ToolsInput> => {
          const codeTools = await originalTools({ requestContext });
          const resolvedToolsConfig = this.accumulateObjectVariants(
            storedConfig!.tools as StorageConditionalVariant<Record<string, StorageToolConfig>>[],
            requestContext.toJSON(),
          );

          return this.applyStoredToolDescriptions(codeTools, resolvedToolsConfig);
        };
        fork.__setTools(toolsFn);
      } else {
        const codeTools = await fork.listTools();
        fork.__setTools(
          this.applyStoredToolDescriptions(
            codeTools,
            storedConfig.tools as Record<string, StorageToolConfig> | string[] | undefined,
          ),
        );
      }
    }

    // Persist the resolved version ID so it can be read by span attributes / handlers
    if (storedConfig.resolvedVersionId) {
      const existing = fork.toRawConfig() ?? {};
      fork.__setRawConfig({ ...existing, resolvedVersionId: storedConfig.resolvedVersionId });
    }

    return fork;
  }

  // ============================================================================
  // Private helpers
  // ============================================================================

  /**
   * Detect whether a StorageConditionalField value is a conditional variant array
   * (as opposed to the plain static value T).
   */
  private isConditionalVariants<T>(field: StorageConditionalField<T>): field is StorageConditionalVariant<T>[] {
    return (
      Array.isArray(field) &&
      field.length > 0 &&
      typeof field[0] === 'object' &&
      field[0] !== null &&
      'value' in field[0]
    );
  }

  /**
   * Accumulate all matching variants for an array-typed field.
   * Each matching variant's value (an array) is concatenated in order.
   * Variants with no rules are treated as unconditional (always included).
   */
  private accumulateArrayVariants<T>(
    variants: StorageConditionalVariant<T[]>[],
    context: Record<string, unknown>,
  ): T[] {
    const result: T[] = [];
    for (const variant of variants) {
      if (!variant.rules || evaluateRuleGroup(variant.rules, context)) {
        result.push(...variant.value);
      }
    }
    return result;
  }

  /**
   * Accumulate all matching variants for an object/record-typed field.
   * Each matching variant's value is shallow-merged in order, so later
   * matches override keys from earlier ones.
   * Variants with no rules are treated as unconditional (always included).
   */
  private accumulateObjectVariants<T extends Record<string, unknown>>(
    variants: StorageConditionalVariant<T>[],
    context: Record<string, unknown>,
  ): T | undefined {
    let result: T | undefined;
    for (const variant of variants) {
      if (!variant.rules || evaluateRuleGroup(variant.rules, context)) {
        result = result ? { ...result, ...variant.value } : { ...variant.value };
      }
    }
    return result;
  }

  /**
   * Accumulate matching memory variants. Inline configs shallow-merge like
   * other object fields, but a registered-memory reference replaces whatever
   * has accumulated (and a later inline variant replaces a reference), so the
   * result is never a hybrid of a reference and inline config.
   */
  private accumulateMemoryVariants(
    variants: StorageConditionalVariant<StorageMemoryRef>[],
    context: Record<string, unknown>,
  ): StorageMemoryRef | undefined {
    let result: StorageMemoryRef | undefined;
    for (const variant of variants) {
      if (variant.rules && !evaluateRuleGroup(variant.rules, context)) continue;
      if (isMemoryIdRef(variant.value)) {
        result = variant.value;
        continue;
      }
      const inline = unwrapInlineMemory(variant.value);
      result = result && !isMemoryIdRef(result) ? { ...unwrapInlineMemory(result), ...inline } : { ...inline };
    }
    return result;
  }

  private resolveConditionalMemory(variants: StorageConditionalVariant<StorageMemoryRef>[]) {
    const registeredMemory = new Map<string, MastraMemory>();
    const usableVariants = variants.filter(variant => {
      if (!isMemoryIdRef(variant.value)) return true;
      const registered = this.resolveRegisteredMemory(variant.value.memoryId);
      if (registered) registeredMemory.set(variant.value.memoryId, registered);
      return Boolean(registered);
    });

    return ({ requestContext }: { requestContext: RequestContext }) => {
      const resolved = this.accumulateMemoryVariants(usableVariants, requestContext.toJSON());
      return isMemoryIdRef(resolved) ? registeredMemory.get(resolved.memoryId) : this.resolveStoredMemory(resolved);
    };
  }

  private async createAgentFromStoredConfig(storedAgent: StorageResolvedAgentType): Promise<Agent> {
    if (!this.mastra) {
      throw new Error('MastraEditor is not registered with a Mastra instance');
    }

    this.logger?.debug(`[createAgentFromStoredConfig] Creating agent from stored config "${storedAgent.id}"`);

    const instructions = this.resolveStoredInstructions(storedAgent.instructions);

    // Determine if any conditional fields exist that require dynamic resolution
    const hasConditionalTools = storedAgent.tools != null && this.isConditionalVariants(storedAgent.tools);
    const hasConditionalMCPClients =
      storedAgent.mcpClients != null && this.isConditionalVariants(storedAgent.mcpClients);
    const hasConditionalIntegrationTools =
      storedAgent.integrationTools != null && this.isConditionalVariants(storedAgent.integrationTools);
    const hasToolProviders =
      storedAgent.toolProviders != null && Object.keys(storedAgent.toolProviders as object).length > 0;
    const hasConditionalToolProviders =
      storedAgent.toolProviders != null && this.isConditionalVariants(storedAgent.toolProviders);
    const hasConditionalWorkflows = storedAgent.workflows != null && this.isConditionalVariants(storedAgent.workflows);
    const hasConditionalAgents = storedAgent.agents != null && this.isConditionalVariants(storedAgent.agents);
    const hasConditionalMemory = storedAgent.memory != null && this.isConditionalVariants(storedAgent.memory);
    const hasConditionalScorers = storedAgent.scorers != null && this.isConditionalVariants(storedAgent.scorers);
    const hasConditionalInputProcessors =
      storedAgent.inputProcessors != null && this.isConditionalVariants(storedAgent.inputProcessors);
    const hasConditionalOutputProcessors =
      storedAgent.outputProcessors != null && this.isConditionalVariants(storedAgent.outputProcessors);
    const hasConditionalDefaultOptions =
      storedAgent.defaultOptions != null && this.isConditionalVariants(storedAgent.defaultOptions);
    const hasConditionalModel = this.isConditionalVariants(storedAgent.model);
    const hasConditionalWorkspace = storedAgent.workspace != null && this.isConditionalVariants(storedAgent.workspace);
    const hasConditionalBrowser = storedAgent.browser != null && this.isConditionalVariants(storedAgent.browser);

    // --- Resolve fields: conditional fields accumulate all matching variants ---

    // Tools: registry tools, MCP client tools, and integration tools can each be conditional.
    // If any is conditional, the combined result must be a dynamic function.
    const hasIntegrationTools = storedAgent.integrationTools != null;
    const isDynamicTools =
      hasConditionalTools ||
      hasConditionalMCPClients ||
      hasConditionalIntegrationTools ||
      hasIntegrationTools ||
      hasConditionalToolProviders ||
      hasToolProviders;

    let tools:
      | Record<string, ToolAction<any, any, any, any, any, any>>
      | (({
          requestContext,
        }: {
          requestContext: RequestContext;
        }) => Promise<Record<string, ToolAction<any, any, any, any, any, any>>>);

    if (isDynamicTools) {
      // At least one tool source is conditional — resolve all at request time
      tools = async ({ requestContext }: { requestContext: RequestContext }) => {
        const ctx = requestContext.toJSON();

        // Resolve registry tools
        const resolvedToolsConfig = hasConditionalTools
          ? this.accumulateObjectVariants(
              storedAgent.tools as StorageConditionalVariant<Record<string, StorageToolConfig>>[],
              ctx,
            )
          : (storedAgent.tools as Record<string, StorageToolConfig> | undefined);
        const registryTools = this.resolveStoredTools(resolvedToolsConfig);

        // Resolve MCP client tools
        const resolvedMCPClientsConfig = hasConditionalMCPClients
          ? this.accumulateObjectVariants(
              storedAgent.mcpClients as StorageConditionalVariant<Record<string, StorageMCPClientToolsConfig>>[],
              ctx,
            )
          : (storedAgent.mcpClients as Record<string, StorageMCPClientToolsConfig> | undefined);
        const mcpTools = await this.resolveStoredMCPTools(resolvedMCPClientsConfig, requestContext);

        // Resolve integration tools (tool providers)
        const resolvedIntegrationToolsConfig = hasConditionalIntegrationTools
          ? this.accumulateObjectVariants(
              storedAgent.integrationTools as StorageConditionalVariant<Record<string, StorageMCPClientToolsConfig>>[],
              ctx,
            )
          : (storedAgent.integrationTools as Record<string, StorageMCPClientToolsConfig> | undefined);
        const integrationTools = await this.resolveStoredIntegrationTools(
          resolvedIntegrationToolsConfig,
          requestContext,
        );

        // Resolve tool providers (v1 toolProviders)
        const resolvedToolProvidersConfig = hasConditionalToolProviders
          ? this.accumulateObjectVariants(storedAgent.toolProviders as StorageConditionalVariant<ToolProviders>[], ctx)
          : (storedAgent.toolProviders as ToolProviders | undefined);
        const providerTools = await resolveStoredToolProviders(
          resolvedToolProvidersConfig,
          (providerId: string) => this.editor.getToolProviderOrThrow(providerId),
          {
            requestContext,
            authorId: storedAgent.authorId,
            logger: this.logger,
          },
        );

        return { ...registryTools, ...mcpTools, ...integrationTools, ...providerTools };
      };
    } else {
      // All are static — resolve once at agent creation time (no requestContext available).
      // Note: `hasToolProviders` is part of `isDynamicTools` above, so the v1 toolProviders
      // path is always handled in the dynamic branch (where `requestContext` is available
      // for `caller-supplied` scope). Nothing to resolve here.
      const registryTools = this.resolveStoredTools(storedAgent.tools as Record<string, StorageToolConfig> | undefined);
      const mcpTools = await this.resolveStoredMCPTools(
        storedAgent.mcpClients as Record<string, StorageMCPClientToolsConfig> | undefined,
      );
      const integrationTools = await this.resolveStoredIntegrationTools(
        storedAgent.integrationTools as Record<string, StorageMCPClientToolsConfig> | undefined,
      );
      tools = { ...registryTools, ...mcpTools, ...integrationTools };
    }

    // Workflows: variant values may be string[] or Record<string, StorageToolConfig>
    const workflows = hasConditionalWorkflows
      ? ({ requestContext }: { requestContext: RequestContext }) => {
          const ctx = requestContext.toJSON();
          const variants = storedAgent.workflows as StorageConditionalVariant<
            Record<string, StorageToolConfig> | string[]
          >[];
          const isArrayVariant = Array.isArray(variants[0]?.value);
          const resolved = isArrayVariant
            ? this.accumulateArrayVariants(variants as StorageConditionalVariant<string[]>[], ctx)
            : this.accumulateObjectVariants(
                variants as StorageConditionalVariant<Record<string, StorageToolConfig>>[],
                ctx,
              );
          return this.resolveStoredWorkflows(resolved);
        }
      : this.resolveStoredWorkflows(storedAgent.workflows as Record<string, StorageToolConfig> | string[] | undefined);

    // Agents: variant values may be string[] or Record<string, StorageToolConfig>
    const agents = hasConditionalAgents
      ? ({ requestContext }: { requestContext: RequestContext }) => {
          const ctx = requestContext.toJSON();
          const variants = storedAgent.agents as StorageConditionalVariant<
            Record<string, StorageToolConfig> | string[]
          >[];
          const isArrayVariant = Array.isArray(variants[0]?.value);
          const resolved = isArrayVariant
            ? this.accumulateArrayVariants(variants as StorageConditionalVariant<string[]>[], ctx)
            : this.accumulateObjectVariants(
                variants as StorageConditionalVariant<Record<string, StorageToolConfig>>[],
                ctx,
              );
          return this.resolveStoredAgents(resolved);
        }
      : this.resolveStoredAgents(storedAgent.agents as Record<string, StorageToolConfig> | string[] | undefined);

    // Memory: inline variants merge; a registered-memory reference replaces the accumulated value.
    // References are looked up once here. A conditional variant whose reference is not registered
    // is skipped (with a warning), as if it were absent.
    const memory = hasConditionalMemory
      ? this.resolveConditionalMemory(storedAgent.memory as StorageConditionalVariant<StorageMemoryRef>[])
      : this.resolveStoredMemory(storedAgent.memory as StorageMemoryRef | undefined);

    // Scorers (Record): accumulate by merging objects from all matching variants
    const scorers = hasConditionalScorers
      ? async ({ requestContext }: { requestContext: RequestContext }) => {
          const ctx = requestContext.toJSON();
          const resolved = this.accumulateObjectVariants(
            storedAgent.scorers as StorageConditionalVariant<Record<string, StorageScorerConfig>>[],
            ctx,
          );
          return this.resolveStoredScorers(resolved);
        }
      : await this.resolveStoredScorers(storedAgent.scorers as Record<string, StorageScorerConfig> | undefined);

    // Input processors (graph): first-match from conditional variants, then hydrate
    const processorProviders = this.editor.getProcessorProviders();
    const hydrationCtx = { providers: processorProviders, mastra: this.mastra, logger: this.logger };

    const inputProcessors = hasConditionalInputProcessors
      ? ({ requestContext }: { requestContext: RequestContext }) => {
          const ctx = requestContext.toJSON();
          const graph = selectFirstMatchingGraph(
            storedAgent.inputProcessors as StorageConditionalVariant<StoredProcessorGraph>[],
            ctx,
          );
          return hydrateProcessorGraph(graph, 'input', hydrationCtx);
        }
      : hydrateProcessorGraph(storedAgent.inputProcessors as StoredProcessorGraph | undefined, 'input', hydrationCtx);

    // Output processors (graph): first-match from conditional variants, then hydrate
    const outputProcessors = hasConditionalOutputProcessors
      ? ({ requestContext }: { requestContext: RequestContext }) => {
          const ctx = requestContext.toJSON();
          const graph = selectFirstMatchingGraph(
            storedAgent.outputProcessors as StorageConditionalVariant<StoredProcessorGraph>[],
            ctx,
          );
          return hydrateProcessorGraph(graph, 'output', hydrationCtx);
        }
      : hydrateProcessorGraph(storedAgent.outputProcessors as StoredProcessorGraph | undefined, 'output', hydrationCtx);

    // Model (object): accumulate by merging config from all matching variants
    let model: string | (({ requestContext }: { requestContext: RequestContext }) => string);
    let staticModelConfig: StorageModelConfig | undefined;

    /** Extract model-level settings into the shape expected by defaultOptions.modelSettings */
    const modelSettingsFrom = (cfg: StorageModelConfig) => ({
      temperature: cfg.temperature,
      topP: cfg.topP,
      frequencyPenalty: cfg.frequencyPenalty,
      presencePenalty: cfg.presencePenalty,
      maxOutputTokens: cfg.maxCompletionTokens,
    });

    if (hasConditionalModel) {
      model = ({ requestContext }: { requestContext: RequestContext }) => {
        const ctx = requestContext.toJSON();
        const resolved = this.accumulateObjectVariants(
          storedAgent.model as StorageConditionalVariant<StorageModelConfig>[],
          ctx,
        );
        if (!resolved || !resolved.provider || !resolved.name) {
          throw new Error(
            `Stored agent "${storedAgent.id}" conditional model resolved to invalid configuration. Both provider and name are required.`,
          );
        }
        return `${resolved.provider}/${resolved.name}`;
      };
    } else {
      staticModelConfig = storedAgent.model as StorageModelConfig;
      if (!staticModelConfig || !staticModelConfig.provider || !staticModelConfig.name) {
        throw new Error(
          `Stored agent "${storedAgent.id}" has no active version or invalid model configuration. Both provider and name are required.`,
        );
      }
      model = `${staticModelConfig.provider}/${staticModelConfig.name}`;
    }

    // Default options (object): accumulate by merging from all matching variants.
    // When the model is conditional, defaultOptions must also be dynamic so that
    // model-level settings (temperature, topP, etc.) are forwarded at request time.
    const staticDefaultOptions =
      hasConditionalDefaultOptions || hasConditionalModel
        ? undefined
        : (storedAgent.defaultOptions as StorageDefaultOptions | undefined);

    const resolveModelSettings = (ctx: Record<string, unknown>) => {
      const resolved = this.accumulateObjectVariants(
        storedAgent.model as StorageConditionalVariant<StorageModelConfig>[],
        ctx,
      );
      return resolved ? modelSettingsFrom(resolved) : {};
    };

    let defaultOptions;
    if (hasConditionalDefaultOptions || hasConditionalModel) {
      defaultOptions = ({ requestContext }: { requestContext: RequestContext }) => {
        const ctx = requestContext.toJSON();

        const baseOptions = hasConditionalDefaultOptions
          ? (this.accumulateObjectVariants(
              storedAgent.defaultOptions as StorageConditionalVariant<StorageDefaultOptions>[],
              ctx,
            ) ?? {})
          : ((storedAgent.defaultOptions as StorageDefaultOptions | undefined) ?? {});

        const mSettings = hasConditionalModel
          ? resolveModelSettings(ctx)
          : staticModelConfig
            ? modelSettingsFrom(staticModelConfig)
            : {};

        return {
          ...baseOptions,
          modelSettings: {
            ...((baseOptions as Record<string, unknown>).modelSettings as Record<string, unknown> | undefined),
            ...mSettings,
          },
        };
      };
    } else {
      defaultOptions = {
        ...staticDefaultOptions,
        modelSettings: {
          ...staticDefaultOptions?.modelSettings,
          ...(staticModelConfig ? modelSettingsFrom(staticModelConfig) : undefined),
        },
      };
    }

    // Convert requestContextSchema from JSON Schema to ZodSchema if present
    const requestContextSchema = storedAgent.requestContextSchema
      ? convertSchemaToZod(storedAgent.requestContextSchema as Record<string, unknown>)
      : undefined;

    // Resolve agent-level skill source for versioned skills (pin/latest strategy).
    // This creates a CompositeVersionedSkillSource that reads from the blob store
    // instead of the live filesystem, enabling draft/publish/rollback semantics.
    const skillSource = await this.resolveAgentSkillSource(storedAgent.skills);

    // Workspace: resolve stored workspace reference (ID or inline) to a runtime Workspace.
    // When conditional, wrapped in a DynamicArgument function resolved at request time.
    const workspace = hasConditionalWorkspace
      ? async ({ requestContext }: { requestContext: RequestContext }) => {
          const ctx = requestContext.toJSON();
          const resolvedRef = this.accumulateObjectVariants(
            storedAgent.workspace as StorageConditionalVariant<StorageWorkspaceRef>[],
            ctx,
          );
          return this.resolveStoredWorkspace(resolvedRef, skillSource);
        }
      : await this.resolveStoredWorkspace(storedAgent.workspace as StorageWorkspaceRef | undefined, skillSource);

    // Browser: resolve stored browser config to a runtime MastraBrowser instance.
    // When conditional, wrapped in a DynamicArgument function resolved at request time.
    const browser = hasConditionalBrowser
      ? async ({ requestContext }: { requestContext: RequestContext }) => {
          const ctx = requestContext.toJSON();
          const resolvedRef = this.accumulateObjectVariants(
            storedAgent.browser as StorageConditionalVariant<StorageBrowserRef>[],
            ctx,
          );
          return this.resolveStoredBrowser(resolvedRef);
        }
      : await this.resolveStoredBrowser(storedAgent.browser as StorageBrowserRef | undefined);

    const skillsFormat = storedAgent.skillsFormat;

    // Stored durable options configure resumable streams on the plain Agent.
    // Runtime cache and pubsub are inherited from Mastra when the stream bus is used.
    const durable = storedAgent.durable;

    // Cast to `any` to avoid TS2589 "excessively deep" errors caused by the
    // complex generic inference of Agent<TTools, TRequestContext, …>.  The
    // individual field values have already been validated above.
    const agent = new Agent({
      id: storedAgent.id,
      name: storedAgent.name,
      description: storedAgent.description,
      metadata: storedAgent.metadata,
      instructions: instructions ?? '',
      model,
      memory,
      tools,
      workflows,
      agents,
      scorers,
      mastra: this.mastra,
      inputProcessors,
      outputProcessors,
      rawConfig: storedAgent as unknown as Record<string, unknown>,
      defaultOptions,
      requestContextSchema,
      workspace,
      browser,
      ...(skillsFormat && { skillsFormat }),
      ...(durable !== undefined && { durable }),
    } as any);

    // Only register in Mastra if no code-defined agent with this ID already exists.
    // When a stored config is an override for a code agent, adding it would create a
    // duplicate entry under a different key (agent.id vs config key), causing the list
    // endpoint to show the agent as "stored" instead of "code".
    if (!this.getCodeDefinedAgent(storedAgent.id)) {
      // A concurrent or versioned load of an already registered stored agent skips addAgent, which would leave
      // `source` at its 'code' default. Callers rely on `source` to apply stored-agent visibility, so set it here.
      agent.source = 'stored';
      if (this.mastra?.listAgents()[storedAgent.id]?.source !== 'stored') {
        this.mastra?.addAgent(agent, storedAgent.id, { source: 'stored' });
        this._registeredStoredAgentIds.add(storedAgent.id);
      }
    }
    this.logger?.debug(`[createAgentFromStoredConfig] Successfully created agent "${storedAgent.id}"`);

    return agent;
  }

  private resolveStoredInstructions(
    instructions: string | AgentInstructionBlock[] | undefined,
  ):
    | string
    | (({ requestContext, mastra }: { requestContext: RequestContext; mastra?: Mastra }) => Promise<string>)
    | undefined {
    if (instructions === undefined || instructions === null) return undefined;
    if (typeof instructions === 'string') return instructions;

    const blocks = instructions;
    return async ({ requestContext }: { requestContext: RequestContext; mastra?: Mastra }) => {
      const storage = this.editor.__mastra!.getStorage();
      if (!storage) throw new Error('Storage is not configured');
      const promptBlocksStore = await storage.getStore('promptBlocks');
      if (!promptBlocksStore) throw new Error('Prompt blocks storage domain is not available');
      const context = requestContext.toJSON();
      return resolveInstructionBlocks(blocks, context, {
        promptBlocksStorage: promptBlocksStore,
        includePromptBlockLabels: true,
      });
    };
  }

  /**
   * Wrap stored instruction text in the code-defined agent's message envelope.
   *
   * Stored overrides can only carry plain text (`string | AgentInstructionBlock[]`),
   * but code-defined instructions may be structured system messages carrying
   * `providerOptions` (e.g. `anthropic.cacheControl` prompt-cache breakpoints).
   * Studio owns the wording; code keeps the envelope, so publishing an edit
   * can't silently drop provider options.
   *
   * When the code instructions are plain text (or absent, e.g. editor-owned
   * agents), the stored value is returned unchanged. When code instructions are
   * an array of messages, the last message's envelope is kept: an Anthropic
   * cache breakpoint on the last system block covers everything before it, so
   * it is the one worth preserving when Studio flattens the array into one text.
   */
  private mergeInstructionEnvelope(
    agent: Agent,
    stored:
      | string
      | (({ requestContext, mastra }: { requestContext: RequestContext; mastra?: Mastra }) => Promise<string>),
  ):
    | AgentInstructions
    | (({
        requestContext,
        mastra,
      }: {
        requestContext: RequestContext;
        mastra?: Mastra;
      }) => Promise<AgentInstructions>) {
    const raw = (
      agent as Agent & { __getOverridableFields?: () => { instructions?: unknown } }
    ).__getOverridableFields?.()?.instructions;

    type Envelope = Record<string, unknown> & { content: unknown };
    const pickEnvelope = (value: unknown): Envelope | undefined => {
      const candidate = Array.isArray(value) ? value[value.length - 1] : value;
      return typeof candidate === 'object' && candidate !== null && 'content' in candidate
        ? (candidate as Envelope)
        : undefined;
    };
    const wrap = (envelope: Envelope, text: string): AgentInstructions =>
      ({ ...envelope, content: text }) as AgentInstructions;

    // Plain-text code instructions (or none at all) — nothing to preserve.
    if (
      raw == null ||
      typeof raw === 'string' ||
      (Array.isArray(raw) && raw.every(entry => typeof entry === 'string'))
    ) {
      return stored;
    }

    if (typeof raw !== 'function') {
      const envelope = pickEnvelope(raw);
      if (!envelope) return stored;
      if (typeof stored === 'string') return wrap(envelope, stored);
      return async args => wrap(envelope, await stored(args));
    }

    // Dynamic code instructions: resolve the original at request time (same
    // pattern as the tools merge above) and re-attach whatever envelope it produced.
    const getOriginal = agent.getInstructions.bind(agent);
    return async args => {
      const text = typeof stored === 'string' ? stored : await stored(args);
      let original: unknown;
      try {
        original = await getOriginal({ requestContext: args.requestContext });
      } catch {
        // Dynamic instructions may require context this request can't provide;
        // fall back to the stored text rather than failing the run.
        return text;
      }
      const envelope = pickEnvelope(original);
      return envelope ? wrap(envelope, text) : text;
    };
  }

  private applyStoredToolDescriptions(
    codeTools: ToolsInput,
    storedTools?: Record<string, StorageToolConfig> | string[],
  ): ToolsInput {
    if (!storedTools || Array.isArray(storedTools)) {
      return codeTools;
    }

    let nextTools: ToolsInput | undefined;
    for (const [toolKey, toolConfig] of Object.entries(storedTools)) {
      const codeTool = codeTools[toolKey];
      if (toolConfig.description === undefined || !codeTool) {
        continue;
      }

      nextTools ??= { ...codeTools };
      nextTools[toolKey] = { ...codeTool, description: toolConfig.description };
    }

    return nextTools ?? codeTools;
  }

  /**
   * Resolve stored tool IDs to actual tool instances from Mastra's registry.
   * Applies description overrides from per-tool config when present.
   */
  private resolveStoredTools(
    storedTools?: Record<string, StorageToolConfig> | string[],
  ): Record<string, ToolAction<any, any, any, any, any, any>> {
    if (
      !storedTools ||
      (Array.isArray(storedTools) ? storedTools.length === 0 : Object.keys(storedTools).length === 0)
    ) {
      return {};
    }

    if (!this.mastra) {
      return {};
    }

    // Normalize legacy string[] format to Record
    const normalized: Record<string, StorageToolConfig> = Array.isArray(storedTools)
      ? Object.fromEntries(storedTools.map(key => [key, {}]))
      : storedTools;

    const resolvedTools: Record<string, ToolAction<any, any, any, any, any, any>> = {};

    for (const [toolKey, toolConfig] of Object.entries(normalized)) {
      try {
        const tool = this.mastra.getToolById(toolKey);

        if (toolConfig.description) {
          resolvedTools[toolKey] = { ...tool, description: toolConfig.description };
        } else {
          resolvedTools[toolKey] = tool;
        }
      } catch {
        this.logger?.warn(`Tool "${toolKey}" referenced in stored agent but not registered in Mastra`);
      }
    }

    return resolvedTools;
  }

  /**
   * Resolve MCP client/server references to tools.
   *
   * For each entry in `mcpClients`, resolution checks two sources in order:
   * 1. Stored MCP clients (from DB) — creates an MCPClient to fetch remote tools
   * 2. Code-defined MCP servers on the Mastra instance — uses `server.tools()` directly
   *
   * When `clientToolsConfig.tools` is absent, no tools are included (client registered but nothing selected).
   * When `clientToolsConfig.tools` is an empty object `{}`, all tools from the source are included.
   * When specified with keys, only listed tools are included with optional description overrides.
   */
  private async resolveStoredMCPTools(
    mcpClients?: Record<string, StorageMCPClientToolsConfig>,
    requestContext?: RequestContext,
  ): Promise<Record<string, ToolAction<any, any, any, any, any, any>>> {
    if (!mcpClients || Object.keys(mcpClients).length === 0) return {};
    if (!this.mastra) return {};

    const allTools: Record<string, ToolAction<any, any, any, any, any, any>> = {};

    // Build auth headers from request context when available.
    // This allows stored MCP clients to connect to auth-protected MCP servers
    // (e.g., the Mastra server's own MCP endpoints).
    const authToken = requestContext?.get('mastra__authToken') as string | undefined;
    const authRequestInit = authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : undefined;

    // Lazily loaded — only needed when stored MCP clients are found
    let MCPClient: any;

    for (const [clientId, clientToolsConfig] of Object.entries(mcpClients)) {
      try {
        // No `tools` key = client registered but no tools selected yet
        if (!clientToolsConfig.tools) continue;

        let tools: Record<string, any> | undefined;

        // 1. Check stored MCP clients (remote servers from DB)
        const storedClient = await this.editor.mcp.getById(clientId);
        if (storedClient) {
          if (!MCPClient) {
            try {
              const mcpModule = await import('@mastra/mcp');
              MCPClient = mcpModule.MCPClient;
            } catch {
              this.logger?.warn(
                'Stored MCP client references found but @mastra/mcp is not installed. ' +
                  'Install @mastra/mcp to use remote MCP tools.',
              );
              continue;
            }
          }
          const clientOptions = EditorMCPNamespace.toMCPClientOptions(storedClient, authRequestInit);
          const client = new MCPClient(clientOptions);
          tools = await client.listTools();
          this.logger?.debug(`[resolveStoredMCPTools] Loaded tools from stored MCP client "${clientId}"`);
        } else {
          // 2. Fallback to code-defined MCP server on the Mastra instance
          //    Check by registration key first, then by server ID
          const mcpServer = this.mastra.getMCPServer(clientId) ?? this.mastra.getMCPServerById(clientId);
          if (mcpServer) {
            tools = mcpServer.tools() as Record<string, any>;
            this.logger?.debug(`[resolveStoredMCPTools] Loaded tools from code-defined MCP server "${clientId}"`);
          }
        }

        if (!tools) {
          this.logger?.warn(`MCP client/server "${clientId}" referenced in stored agent but not found`);
          continue;
        }

        // Two-layer filtering:
        //   1. Client-level (per-server): storedClient.servers[serverName].tools — narrows tools exposed by each server
        //   2. Agent-level: clientToolsConfig.tools — further narrows from the client set
        // Agent-level description overrides take precedence over client-level.
        //
        // Tools from MCPClient.listTools() are namespaced as `serverName_toolName`.
        // Per-server tool configs use the non-namespaced `toolName`.
        const clientServers = storedClient?.servers;
        const agentAllowedTools = clientToolsConfig.tools;

        for (const [namespacedToolName, tool] of Object.entries(tools)) {
          // Parse the server name and bare tool name from the namespaced key
          const underscoreIdx = namespacedToolName.indexOf('_');
          const serverName = underscoreIdx > -1 ? namespacedToolName.slice(0, underscoreIdx) : undefined;
          const bareToolName = underscoreIdx > -1 ? namespacedToolName.slice(underscoreIdx + 1) : namespacedToolName;

          // Client-level per-server filter: if a server has tools defined, only include listed tools
          if (serverName && clientServers?.[serverName]?.tools) {
            if (!(bareToolName in clientServers[serverName].tools!)) continue;
          }

          // Agent-level filter: `tools: {}` = all tools; `tools: { slug: ... }` = specific tools
          // The UI may store tools under their bare name (e.g., "searchKnowledgeBase") while
          // MCPClient returns them namespaced (e.g., "support_searchKnowledgeBase"), so check both.
          const hasAgentFilter = agentAllowedTools && Object.keys(agentAllowedTools).length > 0;
          if (hasAgentFilter && !(namespacedToolName in agentAllowedTools) && !(bareToolName in agentAllowedTools))
            continue;

          // Description override: agent-level (namespaced or bare key) takes precedence over client-level (bare key)
          const serverToolConfig = serverName ? clientServers?.[serverName]?.tools?.[bareToolName] : undefined;
          const description =
            agentAllowedTools?.[namespacedToolName]?.description ??
            agentAllowedTools?.[bareToolName]?.description ??
            serverToolConfig?.description;

          if (description) {
            allTools[namespacedToolName] = { ...(tool as ToolAction<any, any, any, any, any, any>), description };
          } else {
            allTools[namespacedToolName] = tool as ToolAction<any, any, any, any, any, any>;
          }
        }
      } catch (error) {
        this.logger?.warn(`Failed to resolve MCP tools from "${clientId}"`, { error });
      }
    }

    return allTools;
  }

  /**
   * Resolve integration tool references from tool providers.
   *
   * For each entry in `integrationTools`, looks up the tool provider by ID
   * from the editor's registered tool providers and calls `getTools()` on it.
   *
   * When `providerConfig.tools` is absent, no tools are included (provider registered but nothing selected).
   * When `providerConfig.tools` is an empty object `{}`, all tools from the provider are included.
   * When `providerConfig.tools` has specific keys, only those tools are included with optional overrides.
   */
  private async resolveStoredIntegrationTools(
    integrationTools?: Record<string, StorageMCPClientToolsConfig>,
    requestContext?: RequestContext,
  ): Promise<Record<string, ToolAction<any, any, any, any, any, any>>> {
    if (!integrationTools || Object.keys(integrationTools).length === 0) return {};

    const allTools: Record<string, ToolAction<any, any, any, any, any, any>> = {};

    const providerOptions = { requestContext: requestContext?.toJSON() };

    for (const [providerId, providerConfig] of Object.entries(integrationTools)) {
      try {
        // No `tools` key = provider registered but no tools selected yet
        if (!providerConfig.tools) continue;

        const provider = this.editor.getToolProvider(providerId);
        if (!provider) {
          this.logger?.warn(
            `Tool provider "${providerId}" referenced in stored agent but not registered in the editor`,
          );
          continue;
        }

        // `tools: {}` = all tools; `tools: { slug: ... }` = specific tools
        const wantedSlugs = Object.keys(providerConfig.tools);

        let slugsToResolve: string[];
        if (wantedSlugs.length === 0) {
          // "All tools" — ask the provider for its full catalog
          const allAvailable = await provider.listTools();
          slugsToResolve = allAvailable.data.map(t => t.slug);
        } else {
          slugsToResolve = wantedSlugs;
        }

        // Fetch tools from the provider — pass slugs, configs, and request context
        const providerTools = await provider.resolveTools(slugsToResolve, providerConfig.tools, providerOptions);

        for (const [toolId, tool] of Object.entries(providerTools)) {
          // Apply description override if configured at the agent level
          const description = providerConfig.tools?.[toolId]?.description;
          if (description) {
            allTools[toolId] = { ...tool, description };
          } else {
            allTools[toolId] = tool;
          }
        }

        this.logger?.debug(
          `[resolveStoredIntegrationTools] Loaded ${Object.keys(providerTools).length} tools from provider "${providerId}"`,
        );
      } catch (error) {
        this.logger?.warn(`Failed to resolve integration tools from provider "${providerId}"`, { error });
      }
    }

    return allTools;
  }

  private resolveStoredWorkflows(
    storedWorkflows?: Record<string, StorageToolConfig> | string[],
  ): Record<string, Workflow<any, any, any, any, any, any, any>> {
    if (
      !storedWorkflows ||
      (Array.isArray(storedWorkflows) ? storedWorkflows.length === 0 : Object.keys(storedWorkflows).length === 0)
    ) {
      return {};
    }
    if (!this.mastra) return {};

    // Normalize legacy string[] format to Record
    const normalized: Record<string, StorageToolConfig> = Array.isArray(storedWorkflows)
      ? Object.fromEntries(storedWorkflows.map(key => [key, {}]))
      : storedWorkflows;

    const resolvedWorkflows: Record<string, Workflow<any, any, any, any, any, any, any>> = {};
    for (const workflowKey of Object.keys(normalized)) {
      try {
        resolvedWorkflows[workflowKey] = this.mastra.getWorkflow(workflowKey);
      } catch {
        try {
          resolvedWorkflows[workflowKey] = this.mastra.getWorkflowById(workflowKey);
        } catch {
          this.logger?.warn(`Workflow "${workflowKey}" referenced in stored agent but not registered in Mastra`);
        }
      }
    }
    return resolvedWorkflows;
  }

  private resolveStoredAgents(storedAgents?: Record<string, StorageToolConfig> | string[]): Record<string, Agent<any>> {
    if (
      !storedAgents ||
      (Array.isArray(storedAgents) ? storedAgents.length === 0 : Object.keys(storedAgents).length === 0)
    ) {
      return {};
    }
    if (!this.mastra) return {};

    // Normalize legacy string[] format to Record
    const normalized: Record<string, StorageToolConfig> = Array.isArray(storedAgents)
      ? Object.fromEntries(storedAgents.map(key => [key, {}]))
      : storedAgents;

    const resolvedAgents: Record<string, Agent<any>> = {};
    for (const agentKey of Object.keys(normalized)) {
      try {
        resolvedAgents[agentKey] = this.mastra.getAgent(agentKey);
      } catch {
        try {
          resolvedAgents[agentKey] = this.mastra.getAgentById(agentKey);
        } catch {
          this.logger?.warn(`Agent "${agentKey}" referenced in stored agent but not registered in Mastra`);
        }
      }
    }
    return resolvedAgents;
  }

  private resolveStoredMemory(memoryRef?: StorageMemoryRef): MastraMemory | undefined {
    if (!memoryRef) {
      this.logger?.debug(`[resolveStoredMemory] No memory config provided`);
      return undefined;
    }
    if (!this.mastra) {
      this.logger?.warn('MastraEditor not registered with Mastra instance. Cannot instantiate memory.');
      return undefined;
    }

    if (isMemoryIdRef(memoryRef)) {
      return this.resolveRegisteredMemory(memoryRef.memoryId);
    }

    return this.buildInlineMemory(unwrapInlineMemory(memoryRef));
  }

  /**
   * Look up a Memory instance registered on Mastra, by registry key first and
   * then by the instance's own id. A missing reference is not fatal: the agent
   * runs without memory and stored threads/messages are left untouched.
   */
  private resolveRegisteredMemory(memoryId: string): MastraMemory | undefined {
    const registry = (this.mastra?.listMemory() ?? {}) as Record<string, MastraMemory>;
    const memory = registry[memoryId] ?? Object.values(registry).find(m => m.id === memoryId);
    if (!memory) {
      this.logger?.warn(
        `Memory "${memoryId}" referenced in stored agent but not registered in Mastra. The agent will run without memory.`,
      );
    }
    return memory;
  }

  private buildInlineMemory(memoryConfig: SerializedMemoryConfig): MastraMemory | undefined {
    if (!this.mastra) return undefined;

    try {
      let vector: MastraVectorProvider | undefined;
      if (memoryConfig.vector) {
        const vectors = this.mastra.listVectors();
        vector = vectors?.[memoryConfig.vector];
        if (!vector) {
          this.logger?.warn(`Vector provider "${memoryConfig.vector}" not found in Mastra instance`);
        }
      }

      // Build options, merging observationalMemory from serialized config
      let options: MemoryConfig | undefined = memoryConfig.options ? { ...memoryConfig.options } : undefined;
      if (memoryConfig.observationalMemory) {
        options = {
          ...options,
          // A literal `true` means "use the builder default OM model"; an explicit
          // object (user/admin choice) passes through untouched.
          observationalMemory:
            memoryConfig.observationalMemory === true
              ? { model: BUILDER_DEFAULT_OM_MODEL }
              : memoryConfig.observationalMemory,
        };
      }

      if (options?.semanticRecall && (!vector || !memoryConfig.embedder)) {
        this.logger?.warn(
          'Semantic recall is enabled but no vector store or embedder are configured. ' +
            'Creating memory without semantic recall. ' +
            'To use semantic recall, configure a vector store and embedder in your Mastra instance.',
        );

        const adjustedOptions = { ...options, semanticRecall: false };
        const sharedConfig: SharedMemoryConfig = {
          storage: this.mastra.getStorage(),
          vector,
          options: adjustedOptions,
          embedder: memoryConfig.embedder,
          embedderOptions: memoryConfig.embedderOptions,
        };
        return new Memory(sharedConfig);
      }

      const sharedConfig: SharedMemoryConfig = {
        storage: this.mastra.getStorage(),
        vector,
        options,
        embedder: memoryConfig.embedder,
        embedderOptions: memoryConfig.embedderOptions,
      };
      return new Memory(sharedConfig);
    } catch (error) {
      this.logger?.error('Failed to resolve memory from config', { error });
      return undefined;
    }
  }

  private async resolveStoredScorers(
    storedScorers?: Record<string, StorageScorerConfig>,
  ): Promise<MastraScorers | undefined> {
    if (!storedScorers || Object.keys(storedScorers).length === 0) return undefined;
    if (!this.mastra) return undefined;

    const resolvedScorers: MastraScorers = {};
    const storage = this.mastra.getStorage();
    const scorerStore = storage ? await storage.getStore('scorerDefinitions') : null;

    for (const [scorerKey, scorerConfig] of Object.entries(storedScorers)) {
      // DB takes priority: try stored scorer definitions first
      if (scorerStore) {
        try {
          const storedDef = await scorerStore.getByIdResolved(scorerKey);
          if (storedDef) {
            const scorer = this.editor.scorer.resolve(storedDef);
            if (scorer) {
              resolvedScorers[scorerKey] = { scorer, sampling: scorerConfig.sampling };
              continue;
            }
          }
        } catch {
          // Fall through to registry lookup
        }
      }

      // Fall back to registry scorers
      try {
        const scorer = this.mastra.getScorer(scorerKey);
        resolvedScorers[scorerKey] = { scorer, sampling: scorerConfig.sampling };
      } catch {
        try {
          const scorer = this.mastra.getScorerById(scorerKey);
          resolvedScorers[scorerKey] = { scorer, sampling: scorerConfig.sampling };
        } catch {
          this.logger?.warn(`Scorer "${scorerKey}" referenced in stored agent but not found in registry or storage`);
        }
      }
    }

    return Object.keys(resolvedScorers).length > 0 ? resolvedScorers : undefined;
  }

  // ============================================================================
  // Clone
  // ============================================================================

  /**
   * Clone a runtime Agent instance into storage, creating a new stored agent
   * with the resolved configuration of the source agent.
   */
  async clone(
    agent: Agent,
    options: {
      newId: string;
      newName?: string;
      metadata?: Record<string, unknown>;
      authorId?: string;
      visibility?: 'private' | 'public';
      requestContext?: RequestContext;
    },
  ): Promise<StorageResolvedAgentType> {
    const requestContext = options.requestContext ?? new RequestContext();

    // 1. Extract model config
    const llm = await agent.getLLM({ requestContext });
    const provider = llm.getProvider();
    const modelId = llm.getModelId();

    const defaultOptions = await agent.getDefaultOptions({ requestContext });
    const modelSettings = (defaultOptions as Record<string, any>)?.modelSettings;

    const model: StorageModelConfig = {
      provider,
      name: modelId,
      ...(modelSettings?.temperature !== undefined && { temperature: modelSettings.temperature }),
      ...(modelSettings?.topP !== undefined && { topP: modelSettings.topP }),
      ...(modelSettings?.frequencyPenalty !== undefined && { frequencyPenalty: modelSettings.frequencyPenalty }),
      ...(modelSettings?.presencePenalty !== undefined && { presencePenalty: modelSettings.presencePenalty }),
      ...(modelSettings?.maxOutputTokens !== undefined && { maxCompletionTokens: modelSettings.maxOutputTokens }),
    };

    // 2. Extract instructions
    const instructions = await agent.getInstructions({ requestContext });
    let instructionsStr: string;
    if (typeof instructions === 'string') {
      instructionsStr = instructions;
    } else if (Array.isArray(instructions)) {
      instructionsStr = instructions
        .map(msg => {
          if (typeof msg === 'string') {
            return msg;
          }
          return typeof msg.content === 'string' ? msg.content : '';
        })
        .filter(Boolean)
        .join('\n\n');
    } else if (instructions && typeof instructions === 'object' && 'content' in instructions) {
      instructionsStr = typeof instructions.content === 'string' ? instructions.content : '';
    } else {
      instructionsStr = '';
    }

    // 3. Extract tool keys
    const tools = await agent.listTools({ requestContext });
    const toolKeys = Object.keys(tools || {});

    // 4. Extract workflow keys
    const workflows = await agent.listWorkflows({ requestContext });
    const workflowKeys = Object.keys(workflows || {});

    // 5. Extract sub-agent keys
    const agentsResolved = await agent.listAgents({ requestContext });
    const agentKeys = Object.keys(agentsResolved || {});

    // 6. Extract memory: keep a reference when the agent uses registered memory,
    // otherwise snapshot the serializable config
    const memory = await agent.getMemory({ requestContext });
    const registeredMemoryKey = memory
      ? Object.entries((this.mastra?.listMemory() ?? {}) as Record<string, MastraMemory>).find(
          ([, registered]) => registered === memory,
        )?.[0]
      : undefined;
    const memoryConfig: StorageMemoryRef | undefined = registeredMemoryKey
      ? { type: 'id', memoryId: registeredMemoryKey }
      : memory?.getConfig();

    // 7. Processors from code-defined agents cannot be automatically serialized
    // to a StoredProcessorGraph (requires provider ID + config). Processors must
    // be configured via the editor UI after cloning.

    // 8. Extract scorer keys with sampling config
    let storedScorers: Record<string, StorageScorerConfig> | undefined;
    const resolvedScorers = await agent.listScorers({ requestContext });
    if (resolvedScorers && Object.keys(resolvedScorers).length > 0) {
      storedScorers = {};
      for (const [key, entry] of Object.entries(resolvedScorers)) {
        storedScorers[key] = {
          ...(entry.sampling && { sampling: entry.sampling }),
        };
      }
    }

    // 9. Extract default options (serializable parts only)
    const storageDefaultOptions: StorageDefaultOptions | undefined = defaultOptions
      ? {
          maxSteps: (defaultOptions as Record<string, any>)?.maxSteps,
          runId: (defaultOptions as Record<string, any>)?.runId,
          savePerStep: (defaultOptions as Record<string, any>)?.savePerStep,
          activeTools: (defaultOptions as Record<string, any>)?.activeTools,
          toolChoice: (defaultOptions as Record<string, any>)?.toolChoice,
          modelSettings: (defaultOptions as Record<string, any>)?.modelSettings,
          returnScorerData: (defaultOptions as Record<string, any>)?.returnScorerData,
          requireToolApproval: (defaultOptions as Record<string, any>)?.requireToolApproval,
          autoResumeSuspendedTools: (defaultOptions as Record<string, any>)?.autoResumeSuspendedTools,
          toolCallConcurrency: (defaultOptions as Record<string, any>)?.toolCallConcurrency,
          maxProcessorRetries: (defaultOptions as Record<string, any>)?.maxProcessorRetries,
          includeRawChunks: (defaultOptions as Record<string, any>)?.includeRawChunks,
        }
      : undefined;

    let resolvedMetadata = options.metadata;
    if (resolvedMetadata === undefined && typeof agent.getMetadata === 'function') {
      try {
        resolvedMetadata = await agent.getMetadata({ requestContext });
      } catch {}
    }

    // 10. Create the stored agent
    const createInput: StorageCreateAgentInput = {
      id: options.newId,
      name: options.newName || `${agent.name} (Clone)`,
      description: agent.getDescription() || undefined,
      instructions: instructionsStr,
      model,
      tools: toolKeys.length > 0 ? Object.fromEntries(toolKeys.map(key => [key, {}])) : undefined,
      workflows: workflowKeys.length > 0 ? Object.fromEntries(workflowKeys.map(key => [key, {}])) : undefined,
      agents: agentKeys.length > 0 ? Object.fromEntries(agentKeys.map(key => [key, {}])) : undefined,
      memory: memoryConfig,
      scorers: storedScorers,
      defaultOptions: storageDefaultOptions,
      metadata: resolvedMetadata,
      authorId: options.authorId,
      visibility: options.visibility,
    };

    const adapter = await this.getStorageAdapter();
    await adapter.create(createInput);

    const resolved = await adapter.getByIdResolved(options.newId);
    if (!resolved) {
      throw new Error(`Failed to resolve cloned agent '${options.newId}' after creation.`);
    }

    return resolved;
  }

  // ============================================================================
  // Workspace Resolution
  // ============================================================================

  /**
   * Resolve a stored workspace reference to a runtime Workspace instance.
   * Handles both ID-based references (looked up from editor.workspace) and
   * inline workspace configurations (hydrated directly).
   *
   * When a skillSource is provided (from resolveAgentSkillSource), it is passed
   * to the workspace hydration so the workspace uses versioned blob-backed skills
   * instead of filesystem-based discovery.
   */
  private async resolveStoredWorkspace(
    workspaceRef: StorageWorkspaceRef | undefined,
    skillSource?: SkillSource,
  ): Promise<Workspace<any, any, any> | undefined> {
    if (!workspaceRef) return undefined;

    const workspaceNs = this.editor.workspace;
    if (!workspaceNs) {
      this.logger?.warn('[resolveStoredWorkspace] No workspace namespace available on editor');
      return undefined;
    }

    const hydrateOptions = skillSource ? { skillSource } : undefined;

    if (workspaceRef.type === 'id') {
      // Try DB first — stored workspaces are the source of truth
      const resolved = await workspaceNs.getById(workspaceRef.workspaceId);
      if (resolved) {
        return workspaceNs.hydrateSnapshotToWorkspace(workspaceRef.workspaceId, resolved, hydrateOptions);
      }

      // Not in DB — fall back to runtime registry (code-defined workspaces)
      try {
        const runtimeWorkspace = this.mastra?.getWorkspaceById(workspaceRef.workspaceId);
        if (runtimeWorkspace) {
          this.logger?.debug(
            `[resolveStoredWorkspace] Workspace '${workspaceRef.workspaceId}' found in runtime registry (not in DB)`,
          );
          return runtimeWorkspace;
        }
      } catch {
        // getWorkspaceById throws if not found — that's expected
      }

      this.logger?.warn(
        `[resolveStoredWorkspace] Workspace '${workspaceRef.workspaceId}' not found in storage or runtime registry, skipping`,
      );
      return undefined;
    }

    if (workspaceRef.type === 'inline') {
      // Use a deterministic ID based on config content to avoid leaking
      // duplicate workspace instances on repeated calls.
      const { workspaceId } = computeInlineWorkspaceIdentity(workspaceRef.config);
      return workspaceNs.hydrateSnapshotToWorkspace(workspaceId, workspaceRef.config, hydrateOptions);
    }

    if (workspaceRef.type === 'provider') {
      return workspaceNs.resolveWorkspaceProvider(workspaceRef.provider, workspaceRef.config);
    }

    return undefined;
  }

  /**
   * Resolve a stored browser config to a runtime MastraBrowser instance.
   * Looks up the provider by ID in the editor's browser registry.
   * Only supports `type: 'inline'` refs (config is embedded in the agent snapshot).
   */
  private async resolveStoredBrowser(browserRef: StorageBrowserRef | undefined): Promise<MastraBrowser | undefined> {
    if (!browserRef) return undefined;

    if (browserRef.type === 'inline') {
      const { provider: providerId, ...config } = browserRef.config;
      const browserProvider = this.editor.__browsers.get(providerId);
      if (!browserProvider) {
        this.logger?.warn(
          `[resolveStoredBrowser] Browser provider "${providerId}" is not registered. ` +
            `Register it via new MastraEditor({ browsers: { '${providerId}': yourProvider } })`,
        );
        return undefined;
      }
      return await browserProvider.createBrowser(config);
    }

    return undefined;
  }

  /**
   * Resolve agent-level skill configurations into a CompositeVersionedSkillSource.
   *
   * For each skill in the agent's `skills` map, checks the resolution strategy:
   * - `pin: '<versionId>'` → reads the specific version's tree from the DB
   * - `strategy: 'latest'` → reads the skill's active version tree
   * - `strategy: 'live'` or no strategy → skips (uses filesystem-based discovery)
   *
   * Returns a CompositeVersionedSkillSource if any versioned skills were resolved,
   * or undefined if all skills use filesystem-based discovery.
   */
  private async resolveAgentSkillSource(skills: StorageResolvedAgentType['skills']): Promise<SkillSource | undefined> {
    if (!skills || typeof skills !== 'object') return undefined;

    // Resolve conditional field to a plain record
    const skillConfigs = Array.isArray(skills) ? undefined : (skills as Record<string, StorageSkillConfig>);
    if (!skillConfigs || Object.keys(skillConfigs).length === 0) return undefined;

    const storage = this.mastra?.getStorage();
    if (!storage) return undefined;

    const skillStore = await storage.getStore('skills');
    if (!skillStore) return undefined;

    const blobStore = await this.editor.resolveBlobStore();
    if (!blobStore) return undefined;

    const versionedEntries: VersionedSkillEntry[] = [];

    for (const [skillId, config] of Object.entries(skillConfigs)) {
      if (!config) continue;

      // Determine if this skill should use versioned resolution
      const isPinned = !!config.pin;
      const isLatest = config.strategy === 'latest';

      if (!isPinned && !isLatest) {
        // 'live' strategy or no strategy — skip, use filesystem
        continue;
      }

      try {
        let version;
        let dirName: string;

        if (isPinned) {
          // Look up the specific pinned version
          version = await skillStore.getVersion(config.pin!);
          dirName = version?.name || skillId;
        } else {
          // strategy: 'latest' — resolve using activeVersionId (honors rollback)
          const resolved = await skillStore.getByIdResolved(skillId);
          if (resolved?.activeVersionId) {
            version = await skillStore.getVersion(resolved.activeVersionId);
          }
          if (!version) {
            version = await skillStore.getLatestVersion(skillId);
          }
          dirName = resolved?.name || version?.name || skillId;
        }

        if (!version?.tree) {
          this.logger?.warn(
            `[resolveAgentSkillSource] Skill '${skillId}' version has no tree manifest, skipping versioned resolution`,
          );
          continue;
        }
        versionedEntries.push({
          dirName,
          tree: version.tree,
          versionCreatedAt: version.createdAt,
        });
      } catch (error) {
        this.logger?.warn(`[resolveAgentSkillSource] Failed to resolve version for skill '${skillId}': ${error}`);
      }
    }

    if (versionedEntries.length === 0) return undefined;

    return new CompositeVersionedSkillSource(versionedEntries, blobStore);
  }
}
