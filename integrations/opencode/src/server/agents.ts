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
import type { Register, Role, Runtime } from './contracts.js';
import { warn } from './log.js';
import { helperState } from './model-state.js';
import type { HelperEntry } from './model-state.js';

/** Names and descriptions of the hidden agents, shown where OpenCode lists agents. */
const AGENTS: Record<Role, { name: string; description: string }> = {
  observer: {
    name: 'Observer',
    description: 'Writes Observational Memory observations. Set its model under agents.observer.model.',
  },
  reflector: {
    name: 'Reflector',
    description: 'Condenses Observational Memory observations. Set its model under agents.reflector.model.',
  },
};

/** Deleted session ids remembered for late helper creations; older ones are long settled. */
const DELETED_LIMIT = 256;

/** Where a role's model came from, in resolution order. */
export type ModelSource = 'agent' | 'title' | 'small' | 'session' | 'default';

/** A role's model for one session. */
export interface ResolvedModel {
  ref: HostModelRef;
  source: ModelSource;
}

/**
 * Registers the hidden `observer` and `reflector` agents and forgets helper sessions when a
 * session is deleted.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.agent.transform(
    /** Adds or reshapes both agents; see `shapeHiddenAgent` for how config overrides them. */
    editor => {
      for (const role of ['observer', 'reflector'] as const) {
        editor.update(
          role,
          /** Gives the agent the shape of OpenCode's `title` agent. */
          agent => shapeHiddenAgent(agent, AGENTS[role].name, AGENTS[role].description),
        );
      }
    },
  );
  const off = runtime.events.on(
    'session.deleted',
    'model.helper-cleanup',
    /** Forgets the deleted session's helpers, or the deleted helper itself. */
    event =>
    forgetSession(ctx, runtime, event.data.sessionID),
  );
  /** Removes the event handler and the agent transform when the location unloads. */
  return async () => {
    off();
    await registration.dispose();
  };
};

/**
 * Resolves the model a role uses for a session, the way OpenCode picks its title model: the role
 * agent's model, then the `title` agent's, then the small model of the session's provider, then
 * the session's own model. A candidate counts only when `ctx.model.list()` holds it. Variants
 * follow the title rule, so a session running at a high reasoning variant does not run the
 * Observer at that variant (see `minimalVariant` and `lowerVariant` in src/host/model-path.ts).
 *
 * A session without a model yet uses the small model of the server default's provider, then the
 * server default.
 */
export async function resolveRoleModel(ctx: Plugin.Context, role: Role, sessionID: string): Promise<ResolvedModel> {
  const models = (await ctx.model.list()).data;

  for (const [agentID, source] of [
    [role, 'agent'],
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
    `No model is available for the ${role}. Set agents.${role}.model in opencode.json to a model from \`opencode models\`.`,
  );
}

/** A reference to `model`, with `variant` when there is one. */
function withVariant(model: HostModelInfo, variant: string | undefined): HostModelRef {
  return { providerID: model.providerID, id: model.id, ...(variant === undefined ? {} : { variant }) };
}

/** `provider/model`, with `#variant` when set: the form `status.models` shows. */
function modelLabel(ref: HostModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant === undefined ? '' : `#${ref.variant}`}`;
}

/** Records a role's resolved model in the session's status, for the TUI. */
export function reportRoleModel(runtime: Runtime, sessionID: string, role: Role, resolved: ResolvedModel): void {
  const label = modelLabel(resolved.ref);
  const models = runtime.status.get(sessionID).models;
  if (models[role] === label) return;
  runtime.status.set(sessionID, { models: { ...models, [role]: label } });
}

/**
 * The `ctx.storage` key of a role's helper session for `sessionID`, or, without a role, the
 * prefix of every helper key of that session.
 */
export function helperKey(sessionID: string, role?: Role): string {
  return `helper/${sessionID}/${role ?? ''}`;
}

/**
 * The helper session that runs a role's calls for `sessionID`, created on that role's first call
 * as a hidden child of the observed session. Each role has its own helper, so a role's agent
 * settings (`agents.<role>.request`) apply only to its own calls.
 *
 * When the resolved model or variant differs from the one the helper last ran, the helper is
 * switched to it. A stored id whose session is gone, or whose parent is not `sessionID`, is
 * replaced. Concurrent calls for one role share one lookup.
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

/**
 * Drops the remembered helper of a role, so the next call checks storage and the host again.
 * Called after a failed call, since the helper may be the reason.
 */
export function forgetHelper(runtime: Runtime, sessionID: string, role: Role): void {
  const state = helperState(runtime);
  const key = helperKey(sessionID, role);
  state.entries.delete(key);
  state.ids.delete(key);
}

/** Stores a helper lookup in the shared cache; a failed lookup is dropped so the next call retries. */
function remember(runtime: Runtime, key: string, lookup: Promise<HelperEntry>): Promise<HelperEntry> {
  const state = helperState(runtime);
  state.entries.set(key, lookup);
  lookup.then(
    /** Records the helper id, so its own deletion can be matched to this entry. */
    entry => {
      if (state.entries.get(key) === lookup) state.ids.set(key, entry.helperID);
    },
    /** Forgets the failed lookup. */
    () => {
      if (state.entries.get(key) === lookup) {
        state.entries.delete(key);
        state.ids.delete(key);
      }
    },
  );
  return lookup;
}

/** Moves a helper to `ref` and stores the new model with it. */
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

/** Reads the stored helper and checks it still exists, or creates and stores a new one. */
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
    agent: role,
    model: ref,
    title: `Observational Memory: ${role}`,
  });
  // The parent can be deleted while the helper is created or its key written; the delete handler
  // has already run its cleanup by then, so this call cleans up after itself.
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

/** Deletes a helper nobody will use; a failure leaves an empty child session and is only logged. */
async function discard(ctx: Plugin.Context, helperID: string): Promise<void> {
  try {
    await ctx.session.remove({ sessionID: helperID });
  } catch (error) {
    warn(`Could not remove the unused hidden session ${helperID}`, error);
  }
}

/** Whether two references name the same model and variant. */
function sameRef(a: HostModelRef, b: HostModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id && a.variant === b.variant;
}

/** The stored value of a helper key. */
function storedValue(helperID: string, ref: HostModelRef): { sessionID: string; model: HostModelRef } {
  return { sessionID: helperID, model: { ...ref } };
}

/** Parses a stored helper value; anything else counts as absent. */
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

/**
 * Handles `session.deleted`. For a helper, its cached entry and stored key are dropped, so the
 * next call creates a new one. For an observed session, every cached entry and stored key of its
 * helpers is dropped; OpenCode removes the helper sessions themselves with their parent
 * (packages/core/src/session.ts:425-439, noted in src/host/model-path.ts). Never throws: it runs
 * as an event handler.
 */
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
