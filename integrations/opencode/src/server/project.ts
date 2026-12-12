import type { Plugin } from '@opencode/plugin';
import type { SessionContext } from '@opencode/plugin/promise/session';
import { optionThresholds } from '../config.js';
import type { Options, Thresholds } from '../config.js';
import { resolveRoleModel } from './agents.js';
import type { Role } from './agents.js';
import { warn } from './log.js';
import type { Runtime } from './runtime.js';
import { effectiveThresholds, settingsOf } from './settings.js';
import type { ModelLimit, RoleLimits } from './settings.js';

export type HostModel = SessionContext['model'];

/** One plugin load: a location's context, options and model caches. A reload makes a new one. */
export interface Project {
  readonly ctx: Plugin.Context;
  /** OpenCode's location key: directory and workspace. */
  readonly key: string;
  readonly options: Options;
  readonly limits: Map<string, ModelLimit | undefined>;
  /** By session model: the role models depend on its provider. */
  readonly roleLimits: Map<string, Promise<RoleLimits>>;
}

export function createProject(ctx: Plugin.Context, options: Options): Project {
  const key = `${ctx.location.directory}\0${ctx.location.workspaceID ?? ''}`;
  return { ctx, key, options, limits: new Map(), roleLimits: new Map() };
}

/** The project's options with the server's `/memory` overrides on top, before the guards. */
export async function requestedThresholds(runtime: Pick<Runtime, 'shared'>, project: Project): Promise<Thresholds> {
  return { ...(await settingsOf(runtime).load(project.ctx.storage, optionThresholds(project.options))) };
}

/**
 * Computes and applies the session's thresholds as the driver does. Undefined when the window is
 * too small for memory. Call it before taking the session mutex.
 */
export async function ensureThresholds(
  runtime: Runtime,
  project: Project,
  sessionID: string,
  model?: HostModel,
): Promise<Thresholds | undefined> {
  const thresholds = await sessionThresholds(runtime, project, sessionID, model);
  if (thresholds !== undefined) applyThresholds(runtime, project, sessionID, thresholds);
  return thresholds;
}

/** {@link effectiveThresholds} for the session on `model`. A failed limit lookup is retried. */
export async function sessionThresholds(
  runtime: Pick<Runtime, 'shared'>,
  project: Project,
  sessionID: string,
  model: ModelRef | undefined,
): Promise<Thresholds | undefined> {
  const requested = await requestedThresholds(runtime, project);
  if (model === undefined) return effectiveThresholds(requested, undefined);
  const [limit, roles] = await Promise.all([modelLimit(project, model), roleLimits(project, sessionID, model)]);
  return effectiveThresholds(requested, limit, roles);
}

type ModelRef = { providerID: string; id: string };

function roleLimits(project: Project, sessionID: string, model: ModelRef): Promise<RoleLimits> {
  const cache = project.roleLimits;
  const key = `${model.providerID}/${model.id}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const limitOf = async (role: Role) => modelLimit(project, (await resolveRoleModel(project.ctx, role, sessionID)).ref);
  const lookup = Promise.all([limitOf('observer'), limitOf('reflector')]).then(
    ([observer, reflector]) => {
      // A lookup that failed or found no model is not kept, so the next call tries again.
      if (observer === undefined || reflector === undefined) cache.delete(key);
      return { observer, reflector };
    },
    () => {
      cache.delete(key);
      return {};
    },
  );
  cache.set(key, lookup);
  return lookup;
}

async function modelLimit(project: Project, model: ModelRef): Promise<ModelLimit | undefined> {
  const key = `${model.providerID}/${model.id}`;
  if (project.limits.has(key)) return project.limits.get(key);
  try {
    const models = (await project.ctx.model.list()).data;
    const limit = models.find(entry => entry.providerID === model.providerID && entry.id === model.id)?.limit;
    project.limits.set(key, limit);
    return limit;
  } catch (error) {
    warn(`Reading the limits of ${key} failed; the thresholds are not guarded`, error);
    return undefined;
  }
}

/**
 * The one place a session's effective thresholds are set: on its state, so `runtime.engine` picks
 * its engine, and on its status, so no status event reaches a client with thresholds of 0.
 */
export function applyThresholds(runtime: Runtime, project: Project, sessionID: string, thresholds: Thresholds): void {
  const state = runtime.session(sessionID);
  state.thresholds = thresholds;
  state.recall = project.options.recall;
  const status = runtime.status.get(sessionID);
  if (
    status.messageThreshold === thresholds.messageTokens &&
    status.observationThreshold === thresholds.observationTokens
  ) {
    return;
  }
  runtime.status.set(sessionID, {
    messageThreshold: thresholds.messageTokens,
    observationThreshold: thresholds.observationTokens,
  });
}
