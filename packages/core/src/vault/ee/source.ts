/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { CredentialSourceAuthorization, CredentialSourceRequest, ResolvedCredential } from './index';

export type CredentialParams = Record<string, unknown>;

/** A request shape a sandbox route forwards. `path` is a regex source matched against the path after the route. */
export interface SandboxRouteRequest {
  method: string;
  path: string;
  query?: Record<string, readonly string[]>;
}

/** A path on the Vault proxy that sandbox clients call instead of the real host. */
export interface SandboxRoute {
  /** Stable id, recorded in audit rows. */
  name: string;
  /** Proxy path, e.g. `/v1/vault/gcp/logging/`. */
  path: string;
  match?: 'prefix' | 'exact';
  /** Real upstream origin. Its host must be one of the source's hosts. */
  upstream: string;
  /** Attach the credential even when the client sends no placeholder. */
  attachWhenAbsent?: boolean;
  /** Requests this route forwards. Absent: every request under the path. */
  allow?: readonly SandboxRouteRequest[];
  requestHeaders?: readonly string[];
  responseHeaders?: readonly string[];
  errorFormat?: 'json' | 'text';
}

/**
 * A shell command that prepares a sandbox to use the source, e.g. installing its CLI.
 * Commands see `$VAULT_HOST` and `$VAULT_PLACEHOLDER`, never a real credential.
 */
export interface SandboxSetupCommand {
  /** Stable id. With the command text, part of the template cache key. */
  name: string;
  /** Skip `run` when this exits 0. */
  check?: string;
  run: string;
  /** `build`: may be baked into a template. `start`: runs every session, after the binding exists. */
  phase: 'build' | 'start';
  /** Hosts reachable only while this command runs. */
  egress?: readonly string[];
}

/** How a sandbox uses the source. Hosts apply this; Vault only carries and validates it. */
export interface SandboxRuntime {
  /** Stand-in the sandbox holds instead of the real credential. */
  placeholder: string;
  routes?: readonly SandboxRoute[];
  /** `{vaultHost}` is replaced with the proxy hostname. */
  env?: Readonly<Record<string, string>>;
  /** Variables removed from the sandbox so clients can't use credentials of their own. */
  stripEnv?: readonly string[];
  setup?: readonly SandboxSetupCommand[];
}

/** Server tools: `ctx.vault.fetch(url)` to the source's hosts. */
export type ServerRuntime = Record<string, never>;

export interface CredentialRuntimes {
  server?: ServerRuntime;
  sandbox?: SandboxRuntime;
}

export type CredentialRuntime = keyof CredentialRuntimes;

export interface CredentialSourceConfig<P extends CredentialParams = CredentialParams> {
  /** Referenced by `{ type: 'source', source: id }` grants. */
  id: string;
  label?: string;
  description?: string;
  /** Validates the grant's non-secret params. Absent: the source takes no params. */
  params?: StandardSchemaV1<unknown, P>;
  /** Validates the grant's secret before it is encrypted. Absent: grants of this source carry no secret. */
  secret?: StandardSchemaV1<string, string>;
  /**
   * Hosts the credential is for: exact (`api.github.com`) or wildcards (`*.googleapis.com`). Grants can only narrow
   * them. A function when they come from the grant's params.
   */
  hosts: readonly string[] | ((params: P) => readonly string[]);
  /**
   * Called when a grant is created. Return `true` only if `owner` controls the referenced credential (for example,
   * owns the connection named in `params`). Throwing or returning anything else refuses the grant.
   */
  authorize(input: CredentialSourceAuthorization & { params: P }): Promise<boolean>;
  /** Headers for one upstream request. Reused until `expiresAt`, at most 60 seconds. */
  resolve(input: CredentialSourceRequest & { params: P }): Promise<ResolvedCredential>;
  /** Where the credential may be used. Requests from any other runtime are refused. */
  runtimes: CredentialRuntimes;
}

/** Produces a credential at request time and describes how each runtime uses it. */
export class CredentialSource<P extends CredentialParams = CredentialParams> {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly runtimes: Readonly<CredentialRuntimes>;
  readonly #config: CredentialSourceConfig<P>;

  constructor(config: CredentialSourceConfig<P>) {
    if (typeof config.id !== 'string' || !config.id)
      throw new TypeError('Credential source id must be a non-empty string');
    if (!config.runtimes.server && !config.runtimes.sandbox)
      throw new TypeError(`Credential source ${config.id} supports no runtime`);
    if (Array.isArray(config.hosts)) assertHosts(config.id, config.hosts);
    const sandbox = config.runtimes.sandbox;
    if (sandbox) {
      if (!sandbox.placeholder) throw new TypeError(`Credential source ${config.id} needs a sandbox placeholder`);
      const names = new Set<string>();
      for (const route of sandbox.routes ?? []) {
        if (names.has(route.name)) throw new TypeError(`Duplicate route ${route.name} in ${config.id}`);
        names.add(route.name);
        const upstream = new URL(route.upstream);
        if (upstream.protocol !== 'https:') throw new TypeError(`Route ${route.name} must use https`);
        if (!Array.isArray(config.hosts))
          throw new TypeError(`Credential source ${config.id} has sandbox routes, so its hosts must be fixed`);
        if (!config.hosts.some(h => hostMatches(h, upstream.hostname)))
          throw new TypeError(`Route ${route.name} targets ${upstream.hostname}, which is not a host of ${config.id}`);
        for (const allow of route.allow ?? []) new RegExp(allow.path);
      }
      const setup = new Set<string>();
      for (const command of sandbox.setup ?? []) {
        if (setup.has(command.name)) throw new TypeError(`Duplicate setup command ${command.name} in ${config.id}`);
        setup.add(command.name);
        if (command.phase !== 'build' && command.phase !== 'start')
          throw new TypeError(`Setup command ${command.name} has an unknown phase`);
        if (!command.run) throw new TypeError(`Setup command ${command.name} has nothing to run`);
        if (command.egress?.length) assertHosts(config.id, command.egress);
      }
    }
    this.#config = { ...config, runtimes: structuredClone(config.runtimes) };
    this.id = config.id;
    this.label = config.label ?? config.id;
    this.description = config.description;
    this.runtimes = this.#config.runtimes;
  }

  get takesSecret(): boolean {
    return this.#config.secret !== undefined;
  }

  supports(runtime: CredentialRuntime): boolean {
    return this.#config.runtimes[runtime] !== undefined;
  }

  /** Validated params for a new grant. Throws when they don't match the source's schema. */
  async parseParams(input: unknown): Promise<P> {
    const schema = this.#config.params;
    if (!schema) {
      if (input !== undefined && (typeof input !== 'object' || input === null || Object.keys(input).length > 0))
        throw new TypeError(`Credential source ${this.id} takes no params`);
      return {} as P;
    }
    return validate(this.id, 'params', schema, input ?? {});
  }

  /** Validated secret for a new grant. Throws when the source takes none or it doesn't match. */
  async parseSecret(input: string | undefined): Promise<string | undefined> {
    const schema = this.#config.secret;
    if (!schema) {
      if (input !== undefined) throw new TypeError(`Credential source ${this.id} takes no secret`);
      return undefined;
    }
    if (input === undefined) throw new TypeError(`Credential source ${this.id} requires a secret`);
    return validate(this.id, 'secret', schema, input);
  }

  /** Hosts this source's credential is for, given a grant's params. */
  hostsFor(params: P): string[] {
    const { hosts } = this.#config;
    if (Array.isArray(hosts)) return [...hosts];
    const derived = [...(hosts as (params: P) => readonly string[])(params)];
    assertHosts(this.id, derived);
    return derived;
  }

  authorize(input: CredentialSourceAuthorization & { params: P }): Promise<boolean> {
    return this.#config.authorize(input);
  }

  resolve(input: CredentialSourceRequest & { params: P }): Promise<ResolvedCredential> {
    return this.#config.resolve(input);
  }
}

async function validate<T>(id: string, field: string, schema: StandardSchemaV1<any, T>, value: unknown): Promise<T> {
  // Schema messages and thrown errors can echo the rejected value, so never surface them for a secret.
  let result: StandardSchemaV1.Result<T>;
  try {
    result = await schema['~standard'].validate(value);
  } catch (error) {
    if (field === 'secret') throw new TypeError(`Invalid secret for credential source ${id}`);
    throw error;
  }
  if (result.issues) {
    if (field === 'secret') throw new TypeError(`Invalid secret for credential source ${id}`);
    const detail = result.issues.map(i => i.message).join('; ');
    throw new TypeError(`Invalid ${field} for credential source ${id}: ${detail}`);
  }
  return result.value;
}

/** A bare lowercase hostname as `URL.hostname` yields it (no scheme, port or path), optionally `*.`-prefixed. */
// Hostnames as URL.hostname reports them: optional trailing dot, and bracketed IPv6 literals.
const HOST = /^((\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.?|\[[0-9a-f:.]+\])$/;

function assertHosts(id: string, hosts: readonly string[]): void {
  if (hosts.length === 0) throw new TypeError(`Credential source ${id} declares no hosts`);
  for (const host of hosts)
    if (typeof host !== 'string' || host.length > 253 || !HOST.test(host))
      throw new TypeError(`Credential source ${id} has an invalid host: ${host}`);
}

function hostMatches(pattern: string, host: string): boolean {
  return pattern.startsWith('*.')
    ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
    : pattern === host;
}
