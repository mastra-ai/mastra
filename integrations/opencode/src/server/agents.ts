import type { Plugin } from '@opencode/plugin';
import { AGENT_IDS } from '../agent-ids.js';
import type { RpcStatus } from '../rpc.js';
import * as texts from '../texts.js';
import { warn } from './log.js';
import type { Cleanup, Runtime } from './runtime.js';

/** Also the ids of the hidden agents. */
export type Role = 'observer' | 'reflector';

// The client's generated types are not exported, so the types come from the plugin context.
/** `id` is `Model.Info.id`, not `modelID`. */
export type HostModelRef = NonNullable<Awaited<ReturnType<Plugin.Context['agent']['get']>>['data']['model']>;

export type HostModelInfo = Awaited<ReturnType<Plugin.Context['model']['list']>>['data'][number];

const AGENTS: Record<Role, { name: string; description: string }> = {
  observer: {
    name: 'Observer',
    description: 'Internal agent of the Mastra memory plugin. Writes observations of a session; not for direct use.',
  },
  reflector: {
    name: 'Reflector',
    description: "Internal agent of the Mastra memory plugin. Condenses a session's observations; not for direct use.",
  },
};

// Deleted session ids remembered for late helper creations; older ones are long settled.
const DELETED_LIMIT = 256;

type ModelSource = 'agent' | 'title' | 'small' | 'session' | 'default';

interface ResolvedModel {
  ref: HostModelRef;
  source: ModelSource;
}

// Deleting a session deletes its child sessions too (`remove` in core/src/session.ts).

interface HelperEntry {
  helperID: string;
  ref: HostModelRef;
}

interface HelperState {
  /** By storage key, as a promise so concurrent calls create one helper. */
  entries: Map<string, Promise<HelperEntry>>;
  /** Helper ids by storage key, to find the entry of a deleted helper. */
  ids: Map<string, string>;
  /** Observed sessions deleted while this process ran, so a late creation does not store a key. */
  deleted: Set<string>;
}

// OpenCode evaluates the module once per location, and one location's shim meets another's
// `generate` hook, so this state lives on `runtime.shared`.
export function helperState(runtime: Runtime): HelperState {
  return runtime.shared<HelperState>('mastra-om.helpers', () => ({
    entries: new Map(),
    ids: new Map(),
    deleted: new Set(),
  }));
}

/**
 * Shapes the hidden agents like OpenCode's `title` agent (core/src/plugin/agent.ts). Config
 * `agents.<id>` is applied after every plugin, so it overrides this (core/src/config/plugin/agent.ts);
 * models are therefore resolved at call time.
 */
export async function register(ctx: Plugin.Context, runtime: Runtime): Promise<Cleanup> {
  const registration = await ctx.agent.transform(editor => {
    for (const role of ['observer', 'reflector'] as const) {
      editor.update(AGENT_IDS[role], agent => {
        agent.name = AGENTS[role].name as typeof agent.name;
        agent.description = AGENTS[role].description;
        agent.mode = 'primary';
        agent.hidden = true;
        agent.permissions.push({ action: '*', resource: '*', effect: 'deny' });
      });
    }
  });
  const off = runtime.events.on('session.deleted', 'model.helper-cleanup', event =>
    forgetSession(ctx, runtime, event.data.sessionID),
  );
  return async () => {
    off();
    await registration.dispose();
  };
}

/**
 * Picks a role's model the way OpenCode picks its title model: the role agent's model, the `title`
 * agent's, the small model of the session's provider, then the session's model at a lower variant.
 * Only models in `ctx.model.list()` count. A session without a model falls back to the server default.
 */
export async function resolveRoleModel(ctx: Plugin.Context, role: Role, sessionID: string): Promise<ResolvedModel> {
  const models = (await ctx.model.list()).data;

  for (const [agentID, source] of [
    [AGENT_IDS[role], 'agent'],
    ['title', 'title'],
  ] as const) {
    const ref = await agentModel(ctx, agentID);
    const info = ref === undefined ? undefined : findModel(models, ref);
    if (ref !== undefined && info !== undefined)
      return { ref: withVariant(info, ref.variant ?? minimalVariant(info)), source };
  }

  const current = (await ctx.session.get({ sessionID })).model;
  if (current !== undefined) {
    const small = smallModel(models, current.providerID);
    if (small !== undefined) return { ref: withVariant(small, minimalVariant(small)), source: 'small' };
    const info = findModel(models, current);
    if (info !== undefined) {
      return { ref: withVariant(info, lowerVariant(info, current.variant) ?? current.variant), source: 'session' };
    }
  }

  const fallback = (await ctx.model.default()).data;
  if (fallback !== null && fallback.enabled !== false) {
    const small = smallModel(models, fallback.providerID);
    if (small !== undefined) return { ref: withVariant(small, minimalVariant(small)), source: 'small' };
    return { ref: withVariant(fallback, lowerVariant(fallback, undefined)), source: 'default' };
  }
  throw new Error(texts.MODEL_ERRORS.noModel(role));
}

/**
 * The limits of the models the Observer and Reflector would use for a session on `model`, cached per
 * session model: the choice depends on its provider. Unknown (empty) when the lookup fails.
 */
export async function roleLimits(
  ctx: Plugin.Context,
  runtime: Pick<Runtime, 'shared'>,
  sessionID: string,
  model: { providerID: string; id: string },
): Promise<Partial<Record<Role, HostModelInfo['limit']>>> {
  const cache = runtime.shared(
    'mastra-om.role-limits',
    () => new Map<string, Partial<Record<Role, HostModelInfo['limit']>>>(),
  );
  const key = `${model.providerID}/${model.id}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  try {
    const models = (await ctx.model.list()).data;
    const limitOf = async (role: Role) => findModel(models, (await resolveRoleModel(ctx, role, sessionID)).ref)?.limit;
    const limits = { observer: await limitOf('observer'), reflector: await limitOf('reflector') };
    cache.set(key, limits);
    return limits;
  } catch {
    return {};
  }
}

// `ctx.agent.get` rejects for an unknown agent; that reads as no model.
async function agentModel(ctx: Plugin.Context, agentID: string): Promise<HostModelRef | undefined> {
  try {
    return (await ctx.agent.get({ agentID })).data.model;
  } catch {
    return undefined;
  }
}

// `ctx.session.get` rejects for a missing session; undefined then.
async function sessionParent(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<{ parentID: string | undefined } | undefined> {
  try {
    const info = await ctx.session.get({ sessionID });
    return { parentID: info.parentID };
  } catch {
    return undefined;
  }
}

/** `Model.small` is not on the plugin context, so its family order is repeated (core/src/model.ts). */
const SMALL_MODEL_FAMILIES = ['gpt-luna', 'gemini-flash-lite', 'gemini-flash', 'claude-haiku'] as const;

function isSmallModelCandidate(model: HostModelInfo): boolean {
  return (
    model.enabled !== false &&
    model.status === 'active' &&
    model.capabilities.input.some(item => item.startsWith('text')) &&
    model.capabilities.output.some(item => item.startsWith('text'))
  );
}

function smallModel(models: readonly HostModelInfo[], providerID: string): HostModelInfo | undefined {
  const candidates = models.filter(model => model.providerID === providerID && isSmallModelCandidate(model));
  for (const family of SMALL_MODEL_FAMILIES) {
    const match = candidates.find(model => model.family === family);
    if (match !== undefined) return match;
  }
  return undefined;
}

/** OpenCode matches on `providerID` and `id`, enabled models only (core/src/session/runner/model.ts). */
function findModel(models: readonly HostModelInfo[], ref: HostModelRef): HostModelInfo | undefined {
  return models.find(model => model.providerID === ref.providerID && model.id === ref.id && model.enabled !== false);
}

// The title model's variant rules (core/src/session/context.ts).
const MINIMAL_REASONING_VARIANTS = ['none', 'minimal', 'low'] as const;

function minimalVariant(model: HostModelInfo): string | undefined {
  return MINIMAL_REASONING_VARIANTS.find(id => model.variants.some(item => item.id === id));
}

/** `low` counts only below the selected variant: it can turn reasoning on. Undefined keeps the session's. */
function lowerVariant(model: HostModelInfo, selected: string | undefined): string | undefined {
  const rank = (id: string | undefined) => model.variants.findIndex(item => item.id === id);
  return MINIMAL_REASONING_VARIANTS.find(id => rank(id) !== -1 && (id !== 'low' || rank(id) < rank(selected)));
}

function withVariant(model: HostModelInfo, variant: string | undefined): HostModelRef {
  return { providerID: model.providerID, id: model.id, ...(variant === undefined ? {} : { variant }) };
}

function modelLabel(ref: HostModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant === undefined ? '' : `#${ref.variant}`}`;
}

type Models = RpcStatus['models'];

/**
 * The models to show: each role's reported model, else the one its next call would use ('' when
 * none resolves). Reads host data only.
 */
export async function nextModels(
  ctx: Plugin.Context,
  runtime: Pick<Runtime, 'status'>,
  sessionID: string,
): Promise<Models> {
  const models = { ...runtime.status.get(sessionID).models };
  for (const role of ['observer', 'reflector'] as const) {
    if (models[role] !== '') continue;
    models[role] = await resolveRoleModel(ctx, role, sessionID).then(
      resolved => modelLabel(resolved.ref),
      () => '',
    );
  }
  return models;
}

/** Publishes {@link nextModels}, so every client shows a model before the role first runs. */
export async function fillRoleModels(ctx: Plugin.Context, runtime: Runtime, sessionID: string): Promise<void> {
  const next = await nextModels(ctx, runtime, sessionID);
  if (helperState(runtime).deleted.has(sessionID)) return;
  // A model a real call reported meanwhile wins.
  const current = runtime.status.get(sessionID).models;
  const models = { observer: current.observer || next.observer, reflector: current.reflector || next.reflector };
  if (models.observer !== current.observer || models.reflector !== current.reflector) {
    runtime.status.set(sessionID, { models });
  }
}

export function reportRoleModel(runtime: Runtime, sessionID: string, role: Role, resolved: ResolvedModel): void {
  const label = modelLabel(resolved.ref);
  const models = runtime.status.get(sessionID).models;
  if (models[role] === label) return;
  runtime.status.set(sessionID, { models: { ...models, [role]: label } });
}

/** The storage key of a role's helper for `sessionID`; without a role, the prefix of all of them. */
export function helperKey(sessionID: string, role?: Role): string {
  return `helper/${sessionID}/${role ?? ''}`;
}

/**
 * The role's helper session for `sessionID`: a hidden child created on first use, one per role so
 * the role agent's `request` config applies only to that role. It is switched when `ref` changes, and
 * replaced when the stored one is gone.
 */
export async function helperSession(
  ctx: Plugin.Context,
  runtime: Runtime,
  sessionID: string,
  role: Role,
  ref: HostModelRef,
): Promise<string> {
  const state = helperState(runtime);
  const key = helperKey(sessionID, role);
  let pending = state.entries.get(key);
  if (pending === undefined)
    pending = remember(runtime, key, findOrCreateHelper(ctx, runtime, sessionID, role, ref, key));
  const entry = await pending;
  if (sameRef(entry.ref, ref)) return entry.helperID;
  // Only the first caller after a change switches; later callers wait on its result.
  if (state.entries.get(key) === pending) {
    pending = remember(runtime, key, switchHelper(ctx, key, entry.helperID, ref));
  } else {
    pending = state.entries.get(key) ?? pending;
  }
  return (await pending).helperID;
}

/** Drops the cached helper of a role, so the next call checks storage and the host again. */
export function forgetHelper(runtime: Runtime, sessionID: string, role: Role): void {
  const state = helperState(runtime);
  const key = helperKey(sessionID, role);
  state.entries.delete(key);
  state.ids.delete(key);
}

function remember(runtime: Runtime, key: string, lookup: Promise<HelperEntry>): Promise<HelperEntry> {
  const state = helperState(runtime);
  state.entries.set(key, lookup);
  lookup.then(
    entry => {
      if (state.entries.get(key) === lookup) state.ids.set(key, entry.helperID);
    },
    // A failed lookup is dropped so the next call retries.
    () => {
      if (state.entries.get(key) === lookup) {
        state.entries.delete(key);
        state.ids.delete(key);
      }
    },
  );
  return lookup;
}

async function switchHelper(
  ctx: Plugin.Context,
  key: string,
  helperID: string,
  ref: HostModelRef,
): Promise<HelperEntry> {
  await ctx.session.switchModel({ sessionID: helperID, model: ref });
  await ctx.storage.set(key, storedValue(helperID, ref));
  return { helperID, ref };
}

async function findOrCreateHelper(
  ctx: Plugin.Context,
  runtime: Runtime,
  sessionID: string,
  role: Role,
  ref: HostModelRef,
  key: string,
): Promise<HelperEntry> {
  const state = helperState(runtime);
  if (state.deleted.has(sessionID)) throw new Error(`session ${sessionID} was deleted`);
  const stored = readStored(await ctx.storage.get(key));
  if (stored !== undefined && (await sessionParent(ctx, stored.sessionID))?.parentID === sessionID) {
    // A value without a model, from an older layout, makes the caller switch the helper once.
    return { helperID: stored.sessionID, ref: stored.model ?? { providerID: '', id: '' } };
  }

  const helper = await ctx.session.create({
    parentID: sessionID,
    agent: AGENT_IDS[role],
    model: ref,
    title: texts.helperTitle(role),
  });
  // The parent can be deleted meanwhile, after its delete handler already cleaned up.
  if (state.deleted.has(sessionID)) {
    await discard(ctx, helper.id);
    throw new Error(`session ${sessionID} was deleted`);
  }
  await ctx.storage.set(key, storedValue(helper.id, ref));
  if (state.deleted.has(sessionID)) {
    await ctx.storage.remove(key);
    await discard(ctx, helper.id);
    throw new Error(`session ${sessionID} was deleted`);
  }
  return { helperID: helper.id, ref };
}

async function discard(ctx: Plugin.Context, helperID: string): Promise<void> {
  try {
    await ctx.session.remove({ sessionID: helperID });
  } catch (error) {
    warn(`Could not remove the unused hidden session ${helperID}`, error);
  }
}

function sameRef(a: HostModelRef, b: HostModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id && a.variant === b.variant;
}

function storedValue(helperID: string, ref: HostModelRef): { sessionID: string; model: HostModelRef } {
  return { sessionID: helperID, model: { ...ref } };
}

function readStored(value: unknown): { sessionID: string; model?: HostModelRef } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.sessionID !== 'string') return undefined;
  const model = record.model as Record<string, unknown> | undefined;
  const valid =
    typeof model === 'object' &&
    model !== null &&
    typeof model.providerID === 'string' &&
    typeof model.id === 'string' &&
    (model.variant === undefined || typeof model.variant === 'string');
  return { sessionID: record.sessionID, ...(valid ? { model: model as unknown as HostModelRef } : {}) };
}

// For a deleted helper, drops its entry and key; for a deleted observed session, all of its
// helpers' entries and keys. OpenCode deletes the helper sessions with their parent.
async function forgetSession(ctx: Plugin.Context, runtime: Runtime, sessionID: string): Promise<void> {
  const state = helperState(runtime);
  const host = runtime.ctxFor(sessionID) ?? ctx;
  const stale: string[] = [];
  for (const [key, helperID] of state.ids) if (helperID === sessionID) stale.push(key);
  for (const key of stale) {
    state.entries.delete(key);
    state.ids.delete(key);
  }

  state.deleted.add(sessionID);
  for (const old of state.deleted) {
    if (state.deleted.size <= DELETED_LIMIT) break;
    state.deleted.delete(old);
  }
  const prefix = helperKey(sessionID);
  for (const key of [...state.entries.keys()]) {
    if (!key.startsWith(prefix)) continue;
    state.entries.delete(key);
    state.ids.delete(key);
  }

  try {
    for (const key of stale) await host.storage.remove(key);
    let after: string | undefined;
    do {
      const page = await host.storage.scan({ prefix, ...(after === undefined ? {} : { after }) });
      for (const entry of page.entries) await host.storage.remove(entry.key);
      after = page.next;
    } while (after !== undefined);
  } catch (error) {
    warn(`Could not remove the stored Observational Memory records of deleted session ${sessionID}`, error);
  }
}
