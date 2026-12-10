import type { Plugin } from '@opencode/plugin';
import { DENY_ALL, isSmallModelCandidate, listContains, SMALL_MODEL_FAMILIES } from '../host/model-path.js';
import type { HostModelInfo, HostModelRef } from '../host/model-path.js';
import type { Register, Role, Runtime } from './contracts.js';
import { warn } from './log.js';
import { helperState } from './model-state.js';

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

/** Title of helper sessions; OpenCode shows it wherever child sessions are listed. */
const HELPER_TITLE = 'Observational Memory';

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
 * Registers the hidden `observer` and `reflector` agents, shaped like OpenCode's `title` agent,
 * and drops helper session bookkeeping when an observed session is deleted.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.agent.transform(editor => {
    for (const role of ['observer', 'reflector'] as const) {
      editor.update(role, agent => {
        agent.name = AGENTS[role].name as typeof agent.name;
        agent.description = AGENTS[role].description;
        agent.mode = 'primary';
        agent.hidden = true;
        agent.permissions.push({ ...DENY_ALL });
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
};

/**
 * Resolves the model a role uses for a session: the role agent's model, then the `title`
 * agent's, then the small model of the session's provider, then the session's own model. A
 * candidate counts only when `ctx.model.list()` holds it. Config is applied after the plugin's
 * agent transform, so this runs at call time instead of copying `title` into the registration.
 *
 * The server default is a last resort for a session that has no model yet.
 */
export async function resolveRoleModel(ctx: Plugin.Context, role: Role, sessionID: string): Promise<ResolvedModel> {
  const models = (await ctx.model.list()).data;
  const available = (ref: HostModelRef | undefined): ref is HostModelRef =>
    ref !== undefined && listContains(models, ref);

  const own = await agentModel(ctx, role);
  if (available(own)) return { ref: own, source: 'agent' };
  const title = await agentModel(ctx, 'title');
  if (available(title)) return { ref: title, source: 'title' };

  const session = await ctx.session.get({ sessionID });
  const current = session.model;
  if (current !== undefined) {
    const small = smallModel(models, current.providerID);
    if (small !== undefined) return { ref: small, source: 'small' };
    if (available(current)) return { ref: current, source: 'session' };
  }
  const fallback = (await ctx.model.default()).data;
  if (fallback !== null && fallback.enabled !== false) {
    return { ref: { providerID: fallback.providerID, id: fallback.id }, source: 'default' };
  }
  throw new Error(
    `No model is available for the ${role}. Set agents.${role}.model in opencode.json to a model from \`opencode models\`.`,
  );
}

/** `provider/model`, with `#variant` when set: the form `status.models` shows. */
export function modelLabel(ref: HostModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant === undefined ? '' : `#${ref.variant}`}`;
}

/** Records a role's resolved model in the session's status, for the TUI. */
export function reportRoleModel(runtime: Runtime, sessionID: string, role: Role, resolved: ResolvedModel): void {
  const label = modelLabel(resolved.ref);
  const models = runtime.status.get(sessionID).models;
  if (models[role] === label) return;
  runtime.status.set(sessionID, { models: { ...models, [role]: label } });
}

/** The `ctx.storage` key of the helper session that serves `sessionID` with `ref`. */
export function helperKey(sessionID: string, ref: HostModelRef): string {
  return `helper/${sessionID}/${ref.providerID}/${ref.id}`;
}

/**
 * The helper session that runs a role's calls for `sessionID` with `ref`, created on first use as
 * a hidden child of the observed session. The key leaves out the role, so both roles share one
 * helper when they resolve to the same model; the helper then keeps the agent of the role that
 * created it.
 *
 * A stored id whose session is gone, or whose parent is not `sessionID`, is replaced. Concurrent
 * calls for one key share one creation.
 */
export function helperSession(
  ctx: Plugin.Context,
  runtime: Runtime,
  sessionID: string,
  role: Role,
  ref: HostModelRef,
): Promise<string> {
  const state = helperState(runtime);
  const key = helperKey(sessionID, ref);
  const known = state.pending.get(key);
  if (known !== undefined) return known;
  const created = findOrCreateHelper(ctx, runtime, sessionID, role, ref, key);
  state.pending.set(key, created);
  // A failed lookup must not stick: the next call tries again.
  created.catch(() => {
    if (state.pending.get(key) === created) state.pending.delete(key);
  });
  return created;
}

/**
 * Drops the remembered helper for `sessionID` and `ref`, so the next call checks storage and the
 * host again. Called after a failed call, since the helper may be the reason.
 */
export function forgetHelper(runtime: Runtime, sessionID: string, ref: HostModelRef): void {
  helperState(runtime).pending.delete(helperKey(sessionID, ref));
}

/** Reads the stored helper, checks it still exists, or creates and stores a new one. */
async function findOrCreateHelper(
  ctx: Plugin.Context,
  runtime: Runtime,
  sessionID: string,
  role: Role,
  ref: HostModelRef,
  key: string,
): Promise<string> {
  const state = helperState(runtime);
  if (state.deleted.has(sessionID)) throw new Error(`Session ${sessionID} was deleted`);
  const stored = readStored(await ctx.storage.get(key));
  if (stored !== undefined && (await isHelperOf(ctx, stored.sessionID, sessionID))) {
    // The key holds provider and model only, so a variant change from config reuses the helper.
    if (stored.variant !== ref.variant) {
      await ctx.session.switchModel({ sessionID: stored.sessionID, model: ref });
      await ctx.storage.set(key, storedValue(stored.sessionID, ref));
    }
    return stored.sessionID;
  }

  const helper = await ctx.session.create({ parentID: sessionID, agent: role, model: ref, title: HELPER_TITLE });
  if (state.deleted.has(sessionID)) {
    throw new Error(`Session ${sessionID} was deleted`);
  }
  await ctx.storage.set(key, storedValue(helper.id, ref));
  // The parent can be deleted while the key is written; the delete handler has already scanned.
  if (state.deleted.has(sessionID)) {
    await ctx.storage.remove(key);
    throw new Error(`Session ${sessionID} was deleted`);
  }
  return helper.id;
}

/** Whether `helperID` exists and is a child of `sessionID`. */
async function isHelperOf(ctx: Plugin.Context, helperID: string, sessionID: string): Promise<boolean> {
  try {
    const info = await ctx.session.get({ sessionID: helperID });
    return info.parentID === sessionID;
  } catch {
    // A missing session rejects. Any other failure also means a new helper, which costs one
    // empty session and keeps memory working.
    return false;
  }
}

/** The stored value of a helper key. */
function storedValue(helperID: string, ref: HostModelRef): { sessionID: string; variant?: string } {
  return { sessionID: helperID, ...(ref.variant === undefined ? {} : { variant: ref.variant }) };
}

/** Parses a stored helper value; anything else counts as absent. */
function readStored(value: unknown): { sessionID: string; variant?: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.sessionID !== 'string') return undefined;
  return { sessionID: record.sessionID, ...(typeof record.variant === 'string' ? { variant: record.variant } : {}) };
}

/** The model of an agent, or undefined when the agent or its model is missing. */
async function agentModel(ctx: Plugin.Context, agentID: string): Promise<HostModelRef | undefined> {
  try {
    return (await ctx.agent.get({ agentID })).data.model;
  } catch {
    // An unknown agent rejects; resolution moves to the next candidate.
    return undefined;
  }
}

/** The small model OpenCode would choose for titles on `providerID`, as a reference. */
function smallModel(models: readonly HostModelInfo[], providerID: string): HostModelRef | undefined {
  const candidates = models.filter(
    model => model.providerID === providerID && model.enabled !== false && isSmallModelCandidate(model),
  );
  for (const family of SMALL_MODEL_FAMILIES) {
    const match = candidates.find(model => model.family === family);
    if (match !== undefined) return { providerID: match.providerID, id: match.id };
  }
  return undefined;
}

/**
 * Forgets the helpers of a deleted session and removes their stored keys. OpenCode deletes the
 * helper sessions with their parent; the keys are the plugin's. Never throws: it runs as an
 * event handler.
 */
async function forgetSession(ctx: Plugin.Context, runtime: Runtime, sessionID: string): Promise<void> {
  const state = helperState(runtime);
  state.deleted.add(sessionID);
  for (const old of state.deleted) {
    if (state.deleted.size <= DELETED_LIMIT) break;
    state.deleted.delete(old);
  }
  const prefix = `helper/${sessionID}/`;
  for (const key of [...state.pending.keys()]) if (key.startsWith(prefix)) state.pending.delete(key);
  const host = runtime.ctxFor(sessionID) ?? ctx;
  try {
    let after: string | undefined;
    do {
      const page = await host.storage.scan({ prefix, ...(after === undefined ? {} : { after }) });
      for (const entry of page.entries) await host.storage.remove(entry.key);
      after = page.next;
    } while (after !== undefined);
  } catch (error) {
    warn(`Removing the helper sessions of ${sessionID} failed`, error);
  }
}
