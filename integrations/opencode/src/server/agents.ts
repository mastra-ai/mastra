import type { Plugin } from '@opencode/plugin';
import {
  agentModel,
  findModel,
  lowerVariant,
  minimalVariant,
  sessionParent,
  shapeHiddenAgent,
  smallModel,
} from '../host/model-path.js';
import type { HostModelInfo, HostModelRef } from '../host/model-path.js';
import { AGENT_IDS } from '../rpc.js';
import type { Register, Role, Runtime } from './contracts.js';
import { warn } from './log.js';
import { helperState } from './model-state.js';
import type { HelperEntry } from './model-state.js';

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

export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.agent.transform(editor => {
    for (const role of ['observer', 'reflector'] as const) {
      editor.update(AGENT_IDS[role], agent => shapeHiddenAgent(agent, AGENTS[role].name, AGENTS[role].description));
    }
  });
  const off = runtime.events.on('session.deleted', 'model.helper-cleanup', event =>
    forgetSession(ctx, runtime, event.data.sessionID),
  );
  return async () => {
    off();
    await registration.dispose();
  };
};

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
  throw new Error(
    `No model is available for the ${role}. Set agents.${AGENT_IDS[role]}.model in opencode.json to a model from \`opencode models\`.`,
  );
}

function withVariant(model: HostModelInfo, variant: string | undefined): HostModelRef {
  return { providerID: model.providerID, id: model.id, ...(variant === undefined ? {} : { variant }) };
}

function modelLabel(ref: HostModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant === undefined ? '' : `#${ref.variant}`}`;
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
    title: `Observational Memory: ${role}`,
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
