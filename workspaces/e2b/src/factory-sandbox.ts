import type { PublicSchema } from '@mastra/core/schema';
import { FactorySandbox } from '@mastra/core/workspace';
import type {
  FactorySandboxBuild,
  FactorySandboxBuildStart,
  FactorySandboxBuildStatus,
  FactorySandboxBuilds,
  FactorySandboxContext,
} from '@mastra/core/workspace';
import { ApiClient, ConnectionConfig, Template } from 'e2b';
import type { ConnectionOpts, TemplateBuildStatus, TemplateClass } from 'e2b';

import { E2BSandbox } from './sandbox';
import type { E2BSandboxOptions } from './sandbox';
import { createRepoTemplate, resolveSpecAtHead } from './utils/repo-template';
import type { RepoTemplateOptions } from './utils/repo-template';
import type { DeferredNamedTemplateSpec } from './utils/template';

/** User-tunable settings of an E2B factory sandbox. Every field is optional; absent means the provider default. */
export interface E2BFactorySandboxSettings extends Record<string, unknown> {
  /** vCPUs for the sandbox template. Part of the template identity. */
  cpuCount?: number;
  /** Memory in MB for the sandbox template. Part of the template identity. */
  memoryMb?: number;
  /** Minutes a sandbox stays alive before E2B stops it. Not part of the template identity. */
  idleTimeoutMinutes?: number;
}

/** Applied when neither the environment setting nor a host default is set. */
const DEFAULT_SETTINGS = { cpuCount: 2, memoryMb: 1024, idleTimeoutMinutes: 5 } as const;

/**
 * vCPU counts a sandbox can be created with: one, or an even number. An odd
 * count above one fails at creation. How high an account can go depends on its
 * E2B plan, so the list runs to 64 and the account's own limit applies.
 */
const CPU_COUNTS = [1, ...Array.from({ length: 32 }, (_, index) => (index + 1) * 2)];

/**
 * The first of `counts` that is offered, else the built-in default. A count saved
 * before the list existed, or passed as a default, may not be on it; a saved one
 * falls back to the configured default, the same as once Factory drops it.
 */
function offeredCpuCount(...counts: Array<number | undefined>): number {
  return counts.find(count => count !== undefined && CPU_COUNTS.includes(count)) ?? DEFAULT_SETTINGS.cpuCount;
}

const SETTINGS_SCHEMA = {
  type: 'object',
  properties: {
    cpuCount: {
      type: 'integer',
      title: 'CPU',
      description: 'vCPUs for the sandbox template',
      default: DEFAULT_SETTINGS.cpuCount,
      oneOf: CPU_COUNTS.map(count => ({ const: count })),
    },
    memoryMb: {
      type: 'integer',
      title: 'Memory',
      description: 'Memory for the sandbox template',
      default: DEFAULT_SETTINGS.memoryMb,
      // E2B caps sandbox memory at 8 GiB by default.
      oneOf: [
        { const: 512, title: '512 MB' },
        { const: 1024, title: '1 GB' },
        { const: 2048, title: '2 GB' },
        { const: 4096, title: '4 GB' },
        { const: 8192, title: '8 GB' },
      ],
    },
    idleTimeoutMinutes: {
      type: 'integer',
      title: 'Idle timeout (minutes)',
      description: 'Minutes a sandbox stays alive before E2B stops it',
      default: DEFAULT_SETTINGS.idleTimeoutMinutes,
      minimum: 1,
      maximum: 1440,
    },
  },
  additionalProperties: false,
} as const satisfies PublicSchema;

/**
 * The settings schema with the provider's effective defaults as `default`:
 * the built-in values, overridden by the host's `defaults` option. The schema
 * is what clients show as placeholders, so it must match what the provider
 * applies when a setting is unset.
 */
function settingsSchema(options: E2BFactorySandboxOptions): PublicSchema<E2BFactorySandboxSettings> {
  const { defaults, timeout } = options;
  const effective = {
    ...DEFAULT_SETTINGS,
    // The host's own `timeout` (ms) is what applies when no minutes are set, so advertise it.
    ...(timeout !== undefined ? { idleTimeoutMinutes: Math.ceil(timeout / 60_000) } : {}),
    ...defaults,
  };
  effective.cpuCount = offeredCpuCount(effective.cpuCount);
  const properties = Object.fromEntries(
    Object.entries(SETTINGS_SCHEMA.properties).map(([key, property]) => [
      key,
      { ...property, default: effective[key as keyof typeof effective] },
    ]),
  );
  return { ...SETTINGS_SCHEMA, properties } as PublicSchema<E2BFactorySandboxSettings>;
}

export interface E2BFactorySandboxOptions extends Omit<E2BSandboxOptions, 'id' | 'sandboxId' | 'template' | 'env'> {
  /**
   * Environment variables of every session sandbox. A function receives each
   * session's context, so a credential can go to one factory's sessions only:
   * `ctx => (ctx.factoryId === id ? { TOKEN } : {})`.
   */
  env?: Record<string, string> | ((ctx: FactorySandboxContext) => Record<string, string>);
  /** Provider-side defaults used when a setting is unset. Never stored by factory. */
  defaults?: Partial<E2BFactorySandboxSettings>;
}

/** Log entries E2B returns per build-status call. */
const BUILD_LOG_PAGE = 100;

/** The id of a build that needed no build: the sha-tagged template already existed. */
const EXISTING_BUILD = 'existing';

/**
 * The E2B host contract for factory: every session sandbox is an
 * {@link E2BSandbox} whose template is {@link createRepoTemplate} over the
 * session's repositories, sized by the factory's environment settings. The
 * `builds` capability starts the same sha-tagged template ahead of any
 * session and reads its status, logs and history back from E2B.
 */
export class E2BFactorySandbox extends FactorySandbox<E2BFactorySandboxSettings> {
  readonly provider = 'e2b';
  readonly settings: PublicSchema<E2BFactorySandboxSettings>;
  readonly builds: FactorySandboxBuilds<E2BFactorySandboxSettings>;

  readonly #options: E2BFactorySandboxOptions;
  readonly #connection: ConnectionOpts;

  constructor(options: E2BFactorySandboxOptions = {}) {
    super();
    this.#options = options;
    this.settings = settingsSchema(options);
    this.#connection = {
      ...(options.domain && { domain: options.domain }),
      ...(options.apiUrl && { apiUrl: options.apiUrl }),
      ...(options.apiKey && { apiKey: options.apiKey }),
      ...(options.accessToken && { accessToken: options.accessToken }),
    };
    this.builds = {
      start: (ctx, settings) => this.#startBuild(ctx, settings),
      get: (_ctx, _settings, buildId, options) => this.#getBuild(buildId, options?.logsOffset),
      list: (ctx, settings) => this.#listBuilds(ctx, settings),
    };
  }

  template(ctx: FactorySandboxContext, settings: E2BFactorySandboxSettings): DeferredNamedTemplateSpec | undefined {
    return createRepoTemplate(this.#templateOptions(ctx, settings));
  }

  create(ctx: FactorySandboxContext, settings: E2BFactorySandboxSettings): E2BSandbox {
    const { defaults, env, ...options } = this.#options;
    return new E2BSandbox({
      ...options,
      ...(env ? { env: typeof env === 'function' ? env(ctx) : env } : {}),
      id: ctx.sessionId,
      sandboxId: ctx.sandboxId,
      template: this.template(ctx, settings),
      ...(ctx.workingDirectory ? { workingDirectory: ctx.workingDirectory } : {}),
      timeout: this.#timeout(settings),
    });
  }

  /** The setting, then the host default, then the host's own `timeout` option, then 5 minutes. */
  #timeout(settings: E2BFactorySandboxSettings): number {
    const minutes = settings.idleTimeoutMinutes ?? this.#options.defaults?.idleTimeoutMinutes;
    if (minutes !== undefined) return minutes * 60_000;
    return this.#options.timeout ?? DEFAULT_SETTINGS.idleTimeoutMinutes * 60_000;
  }

  #templateOptions(ctx: FactorySandboxContext, settings: E2BFactorySandboxSettings): RepoTemplateOptions {
    const { defaults } = this.#options;
    // Build env goes in only with its revision: without one, `buildEnv`
    // values are hashed into the template name.
    const { resolveHead: _resolveHead, buildEnv, buildEnvRevision, ...rest } = ctx;
    return {
      ...rest,
      ...(buildEnvRevision ? { buildEnvRevision, ...(buildEnv ? { buildEnv } : {}) } : {}),
      cpuCount: offeredCpuCount(settings.cpuCount, defaults?.cpuCount),
      memoryMB: settings.memoryMb ?? defaults?.memoryMb ?? DEFAULT_SETTINGS.memoryMb,
    };
  }

  async #startBuild(
    ctx: FactorySandboxContext,
    settings: E2BFactorySandboxSettings,
  ): Promise<FactorySandboxBuildStart> {
    const { spec } = await resolveSpecAtHead(this.#templateOptions(ctx, settings));
    if (await Template.exists(spec.ref, this.#connection)) {
      return { buildId: `${spec.ref}:${EXISTING_BUILD}`, templateId: spec.ref, status: 'ready' };
    }
    const info = await Template.buildInBackground(spec.template as TemplateClass, spec.ref, {
      ...this.#connection,
      ...(spec.buildTags?.length ? { tags: spec.buildTags } : {}),
      ...spec.buildResources,
    });
    return { buildId: `${info.templateId}:${info.buildId}`, templateId: info.templateId, status: 'pending' };
  }

  async #getBuild(compositeId: string, logsOffset?: number): Promise<FactorySandboxBuild> {
    const { templateId, buildId } = splitBuildId(compositeId);
    if (buildId === EXISTING_BUILD) {
      return { buildId: compositeId, templateId, status: 'ready' };
    }
    let response = await Template.getBuildStatus(
      { templateId, buildId },
      logsOffset === undefined ? this.#connection : { ...this.#connection, logsOffset },
    );
    const reply = {
      buildId: compositeId,
      templateId: response.templateID,
      status: mapStatus(response.status),
      ...(response.reason?.message ? { error: response.reason.message } : {}),
      ...(response.reason?.step ? { failedStep: response.reason.step } : {}),
    };
    // Logs only when asked for, so a status poll stays one call.
    if (logsOffset === undefined) return reply;
    // E2B returns at most BUILD_LOG_PAGE entries per status call; drain them by offset.
    const entries = [...(response.logEntries ?? [])];
    while (response.logEntries && response.logEntries.length >= BUILD_LOG_PAGE) {
      response = await Template.getBuildStatus(
        { templateId, buildId },
        { ...this.#connection, logsOffset: logsOffset + entries.length },
      );
      entries.push(...(response.logEntries ?? []));
    }
    const logs = entries.length
      ? entries.map(entry => entry.toString())
      : response.logs?.length
        ? response.logs
        : undefined;
    return { ...reply, ...(logs ? { logs } : {}) };
  }

  async #listBuilds(ctx: FactorySandboxContext, settings: E2BFactorySandboxSettings): Promise<FactorySandboxBuild[]> {
    // One E2B template carries every sha-tagged build of the family, so the
    // history is that template's builds, not one row per template.
    const { spec } = await resolveSpecAtHead(this.#templateOptions(ctx, settings));
    const name = templateNameOf(spec.ref);
    const client = new ApiClient(new ConnectionConfig(this.#connection));
    const templates = await client.api.GET('/templates');
    if (templates.error || !templates.data) {
      throw new Error(`E2B template listing failed: ${describeApiError(templates.error)}`);
    }
    const template = templates.data.find(t => t.names.includes(name) || t.aliases.includes(name));
    if (!template) return [];
    const detail = await client.api.GET('/templates/{templateID}', {
      params: { path: { templateID: template.templateID } },
    });
    if (detail.error || !detail.data) {
      throw new Error(`E2B template build listing failed: ${describeApiError(detail.error)}`);
    }
    return detail.data.builds
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(build => ({
        buildId: `${template.templateID}:${build.buildID}`,
        templateId: template.templateID,
        status: mapStatus(build.status),
        startedAt: build.createdAt,
        ...(build.finishedAt ? { finishedAt: build.finishedAt } : {}),
      }));
  }
}

function describeApiError(error: unknown): string {
  return error ? JSON.stringify(error) : 'empty response';
}

/** `<templateId>:<buildId>`, split on the last colon because a template ref itself carries one (`name:sha-<head>`). */
function splitBuildId(compositeId: string): { templateId: string; buildId: string } {
  const at = compositeId.lastIndexOf(':');
  if (at <= 0 || at === compositeId.length - 1) {
    throw new Error(`Invalid E2B build id "${compositeId}": expected "<templateId>:<buildId>"`);
  }
  return { templateId: compositeId.slice(0, at), buildId: compositeId.slice(at + 1) };
}

/** The template name of a `name:tag` ref. */
function templateNameOf(ref: string): string {
  const at = ref.lastIndexOf(':');
  return at > 0 ? ref.slice(0, at) : ref;
}

function mapStatus(status: TemplateBuildStatus): FactorySandboxBuildStatus {
  switch (status) {
    case 'waiting':
      return 'pending';
    case 'building':
      return 'building';
    case 'ready':
      return 'ready';
    case 'error':
      return 'failed';
    default:
      return 'unknown';
  }
}
