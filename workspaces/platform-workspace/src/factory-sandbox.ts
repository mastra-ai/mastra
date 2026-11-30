import type { PublicSchema } from '@mastra/core/schema';
import { FactorySandbox } from '@mastra/core/workspace';
import type {
  FactorySandboxBuild,
  FactorySandboxBuildStart,
  FactorySandboxBuildStatus,
  FactorySandboxBuilds,
  FactorySandboxContext,
} from '@mastra/core/workspace';

import { createRepoTemplate } from './repo-template.js';
import type { PlatformRepoTemplateResolver } from './repo-template.js';
import { PlatformSandbox } from './sandbox.js';
import type { PlatformSandboxOptions } from './sandbox.js';
import { listSandboxTemplateBuilds } from './template.js';
import type { SandboxTemplateBuilder, SandboxTemplateBuildResult } from './template.js';

/** User-tunable settings of a platform factory sandbox. Every field is optional; absent means the provider default. */
export interface PlatformFactorySandboxSettings extends Record<string, unknown> {
  /** vCPUs for the sandbox template. Part of the template identity. */
  cpuCount?: number;
  /** Memory in MB for the sandbox template. Part of the template identity. */
  memoryMb?: number;
  /** Install Docker Engine and Compose, started on first use. Part of the template identity. */
  docker?: boolean;
  /** Minutes idle before the sandbox pauses. Runtime only. */
  idleTimeoutMinutes?: number;
  /** Let anyone with a port's URL open it without signing in. Fixed when a sandbox is created. */
  publicPorts?: boolean;
}

/** vCPU counts a sandbox can be created with: one, or an even number up to 8. Any other count fails at creation. */
const CPU_COUNTS = [1, 2, 4, 6, 8];

/**
 * The first of `counts` that is offered, else the built-in default. A count saved
 * before the list existed, or passed as a default, may not be on it; a saved one
 * falls back to the configured default, the same as once Factory drops it.
 */
function offeredCpuCount(...counts: Array<number | undefined>): number {
  return counts.find(count => count !== undefined && CPU_COUNTS.includes(count)) ?? DEFAULT_SETTINGS.cpuCount;
}

/** Applied when neither the environment setting nor a host default is set. */
const DEFAULT_SETTINGS = {
  cpuCount: 2,
  memoryMb: 1024,
  docker: false,
  idleTimeoutMinutes: 5,
  publicPorts: false,
} as const;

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
    docker: {
      type: 'boolean',
      title: 'Docker',
      description:
        'Install Docker Engine and Compose; the daemon starts on first use. We recommend at least 2 GB of memory for Docker.',
      default: DEFAULT_SETTINGS.docker,
    },
    idleTimeoutMinutes: {
      type: 'integer',
      title: 'Idle timeout (minutes)',
      description: 'Minutes idle before the sandbox pauses',
      default: DEFAULT_SETTINGS.idleTimeoutMinutes,
      minimum: 1,
      maximum: 1440,
    },
    publicPorts: {
      type: 'boolean',
      title: 'Public preview links',
      description:
        "Anyone with a sandbox's preview link can open it without signing in. Applies to newly created sandboxes, not existing ones.",
      default: DEFAULT_SETTINGS.publicPorts,
    },
  },
  additionalProperties: false,
} as const satisfies PublicSchema;

/**
 * The settings schema with the provider's effective defaults as `default`:
 * the built-in values, overridden by the host's `idleTimeoutMinutes` and
 * `publicPorts` options and then its `defaults` option. The schema
 * is what clients show as placeholders, so it must match what the provider
 * applies when a setting is unset.
 */
function settingsSchema(
  defaults: Partial<PlatformFactorySandboxSettings> | undefined,
): PublicSchema<PlatformFactorySandboxSettings> {
  const effective = { ...DEFAULT_SETTINGS, ...defaults };
  effective.cpuCount = offeredCpuCount(effective.cpuCount);
  const properties = Object.fromEntries(
    Object.entries(SETTINGS_SCHEMA.properties).map(([key, property]) => [
      key,
      { ...property, default: effective[key as keyof typeof effective] },
    ]),
  );
  return { ...SETTINGS_SCHEMA, properties } as PublicSchema<PlatformFactorySandboxSettings>;
}

export interface PlatformFactorySandboxOptions extends Omit<
  PlatformSandboxOptions,
  'id' | 'sandboxId' | 'sessionId' | 'template' | 'env'
> {
  /**
   * Runtime environment of every session sandbox. A function receives each
   * session's context, so a credential can go to one factory's sessions only:
   * `ctx => (ctx.factoryId === id ? { TOKEN } : {})`.
   */
  env?: Record<string, string> | ((ctx: FactorySandboxContext) => Record<string, string>);
  /** Options for the environment's repo template. */
  template?: {
    /** Build-only environment, excluded from template identity and runtime sandboxes. */
    buildEnv?: Record<string, string>;
  };
  /** Provider-side defaults used when a setting is unset. Never stored by factory. */
  defaults?: Partial<PlatformFactorySandboxSettings>;
}

/**
 * The platform host contract for factory: every session sandbox is a
 * {@link PlatformSandbox} whose template is {@link createRepoTemplate} over
 * the session's repositories, sized by the factory's environment settings.
 */
export class PlatformFactorySandbox extends FactorySandbox<PlatformFactorySandboxSettings> {
  readonly provider = 'platform';
  readonly settings: PublicSchema<PlatformFactorySandboxSettings>;

  readonly #options: PlatformFactorySandboxOptions;

  readonly builds: FactorySandboxBuilds<PlatformFactorySandboxSettings> = {
    start: (ctx, settings) => this.#startBuild(ctx, settings),
    get: (ctx, settings, buildId) => this.#getBuild(ctx, settings, buildId),
    list: () => this.#listBuilds(),
  };

  constructor(options: PlatformFactorySandboxOptions = {}) {
    super();
    this.#options = options;
    this.settings = settingsSchema({
      ...(options.idleTimeoutMinutes !== undefined ? { idleTimeoutMinutes: options.idleTimeoutMinutes } : {}),
      ...(options.publicPorts !== undefined ? { publicPorts: options.publicPorts } : {}),
      ...options.defaults,
    });
  }

  template(
    ctx: FactorySandboxContext,
    settings: PlatformFactorySandboxSettings,
  ): PlatformRepoTemplateResolver | undefined {
    const { defaults, template } = this.#options;
    // Factory's build env goes in explicitly, never through the spread.
    const { buildEnv, buildEnvRevision, ...rest } = ctx;
    const mergedBuildEnv = { ...template?.buildEnv, ...buildEnv };
    return createRepoTemplate({
      ...rest,
      ...(Object.keys(mergedBuildEnv).length > 0 ? { buildEnv: mergedBuildEnv } : {}),
      ...(buildEnvRevision ? { buildEnvRevision } : {}),
      cpuCount: offeredCpuCount(settings.cpuCount, defaults?.cpuCount),
      memoryMB: settings.memoryMb ?? defaults?.memoryMb ?? DEFAULT_SETTINGS.memoryMb,
      docker: settings.docker ?? defaults?.docker ?? DEFAULT_SETTINGS.docker,
    });
  }

  create(ctx: FactorySandboxContext, settings: PlatformFactorySandboxSettings): PlatformSandbox {
    const { defaults, template: _template, env, ...options } = this.#options;
    return new PlatformSandbox({
      ...options,
      ...(env ? { env: typeof env === 'function' ? env(ctx) : env } : {}),
      id: ctx.sessionId,
      sessionId: ctx.sessionId,
      sandboxId: ctx.sandboxId,
      template: this.template(ctx, settings),
      // The template clones under this directory; the session looks for the
      // checkouts there instead of probing the VM's home.
      ...(ctx.workingDirectory ? { workingDirectory: ctx.workingDirectory } : {}),
      idleTimeoutMinutes:
        settings.idleTimeoutMinutes ??
        defaults?.idleTimeoutMinutes ??
        options.idleTimeoutMinutes ??
        DEFAULT_SETTINGS.idleTimeoutMinutes,
      publicPorts: settings.publicPorts ?? defaults?.publicPorts ?? options.publicPorts ?? DEFAULT_SETTINGS.publicPorts,
    });
  }

  async #startBuild(
    ctx: FactorySandboxContext,
    settings: PlatformFactorySandboxSettings,
  ): Promise<FactorySandboxBuildStart> {
    const builder = await this.#resolveBuilder(ctx, settings);
    const result = await builder.build(this.#buildOptions());
    return { buildId: result.templateId, templateId: result.templateId, status: mapStatus(result.status) };
  }

  /**
   * Platform's template build call is idempotent: re-submitting the same
   * definition returns that build's current status. So any process (e.g. a
   * queued build check) can read a build from the context that started it.
   * A context that now yields a different template means the build is stale.
   */
  async #getBuild(
    ctx: FactorySandboxContext,
    settings: PlatformFactorySandboxSettings,
    buildId: string,
  ): Promise<FactorySandboxBuild> {
    const builder = await this.#resolveBuilder(ctx, settings);
    const result = await builder.build(this.#buildOptions());
    if (result.templateId !== buildId) {
      return { buildId, status: 'unknown', error: `Build ${buildId} no longer matches the environment's template.` };
    }
    return toBuild(result);
  }

  /** Build ids are template ids, so each template's latest attempt is one entry. */
  async #listBuilds(): Promise<FactorySandboxBuild[]> {
    const entries = await listSandboxTemplateBuilds(this.#buildOptions());
    return entries.map(entry => {
      const settled = entry.status === 'ready' || entry.status === 'failed';
      return {
        buildId: entry.templateId,
        templateId: entry.templateId,
        status: entry.status,
        ...(settled ? { finishedAt: entry.updatedAt } : { startedAt: entry.updatedAt }),
      };
    });
  }

  async #resolveBuilder(
    ctx: FactorySandboxContext,
    settings: PlatformFactorySandboxSettings,
  ): Promise<SandboxTemplateBuilder> {
    const builder = await this.template(ctx, settings)?.();
    if (!builder) throw new Error('PlatformFactorySandbox.builds: the session context yields no template to build');
    return builder;
  }

  #buildOptions() {
    const { defaults: _defaults, template: _template, env: _env, ...options } = this.#options;
    return options;
  }
}

function mapStatus(status: SandboxTemplateBuildResult['status']): FactorySandboxBuildStatus {
  return status;
}

function toBuild(result: SandboxTemplateBuildResult): FactorySandboxBuild {
  return {
    buildId: result.templateId,
    templateId: result.templateId,
    status: mapStatus(result.status),
    ...(result.error ? { error: result.error } : {}),
  };
}
