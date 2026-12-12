import type { Plugin } from '@opencode/plugin';
import type { SessionContext } from '@opencode/plugin/promise/session';
import { optionThresholds } from '../config.js';
import type { Options, Thresholds } from '../config.js';
import { modelLabel, resolveRoleModel } from './agents.js';
import type { Role } from './agents.js';
import { warn } from './log.js';
import type { Runtime } from './runtime.js';
import { effectiveThresholds, settingsOf } from './settings.js';
import type { ModelLimit, RoleLimits } from './settings.js';
import { recordConfig } from './turn-state.js';
import type { ConfigPatch } from './turn-state.js';

export type HostModel = SessionContext['model'];

/** One plugin load: a location's context, options and model caches. A reload makes a new one. */
export interface Project {
  readonly ctx: Plugin.Context;
  /** OpenCode's location key: directory and workspace. */
  readonly key: string;
  readonly options: Options;
  readonly limits: Map<string, ModelLimit | undefined>;
  /** By session model: the role models depend on its provider. */
  readonly roleLimits: Map<string, Promise<RoleModels>>;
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
 * Records the session's config as a hook does; returns its thresholds, undefined when the window is
 * too small for memory. Call it before taking the session mutex.
 */
export async function ensureThresholds(
  runtime: Runtime,
  project: Project,
  sessionID: string,
  model?: HostModel,
): Promise<Thresholds | undefined> {
  const part = await configure(runtime, project, sessionID, model);
  const config = await recordConfig(runtime, project.ctx.storage, sessionID, part, true);
  return config.tooSmall ? undefined : config.thresholds;
}

/** {@link configure}'s thresholds. */
export async function sessionThresholds(
  runtime: Pick<Runtime, 'shared'>,
  project: Project,
  sessionID: string,
  model: ModelRef | undefined,
): Promise<Thresholds | undefined> {
  return (await configure(runtime, project, sessionID, model)).thresholds;
}

/**
 * What a hook records for the session on `model`: {@link effectiveThresholds} (none when too small)
 * and the role models. A failed limit lookup is retried.
 */
async function configure(
  runtime: Pick<Runtime, 'shared'>,
  project: Project,
  sessionID: string,
  model: ModelRef | undefined,
): Promise<ConfigPatch> {
  const requested = await requestedThresholds(runtime, project);
  const [limit, roles] =
    model === undefined ? [] : await Promise.all([modelLimit(project, model), roleModels(project, sessionID, model)]);
  const thresholds = effectiveThresholds(requested, limit, roles?.limits);
  return {
    project: project.key,
    recall: project.options.recall,
    ...(roles?.models && { models: roles.models }),
    ...(thresholds ? { thresholds, tooSmall: undefined } : { tooSmall: true }),
  };
}

type ModelRef = { providerID: string; id: string };

export interface RoleModels {
  limits: RoleLimits;
  models?: { observer: string; reflector: string };
}

function roleModels(project: Project, sessionID: string, model: ModelRef): Promise<RoleModels> {
  const cache = project.roleLimits;
  const key = `${model.providerID}/${model.id}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const resolve = async (role: Role) => {
    const { ref } = await resolveRoleModel(project.ctx, role, sessionID);
    return { limit: await modelLimit(project, ref), label: modelLabel(ref) };
  };
  const lookup = Promise.all([resolve('observer'), resolve('reflector')]).then(
    ([observer, reflector]) => {
      // A lookup that failed or found no model is not kept, so the next call tries again.
      if (observer.limit === undefined || reflector.limit === undefined) cache.delete(key);
      return {
        limits: { observer: observer.limit, reflector: reflector.limit },
        models: { observer: observer.label, reflector: reflector.label },
      };
    },
    () => {
      cache.delete(key);
      return { limits: {} };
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
