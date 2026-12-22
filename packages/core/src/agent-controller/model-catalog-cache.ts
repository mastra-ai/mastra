import type { GatewayManager, GatewayModel, MastraModelGatewayInterface, ProviderConfig } from '../llm/model/gateways';
import { MastraGateway } from '../llm/model/gateways/mastra';
import { CATALOG_REFRESH_MS, CATALOG_RETRY_MS, RefreshingCache } from '../llm/model/gateways/refreshing-cache';

/**
 * How long a built catalog is served before configured gateways and
 * per-provider auth are checked again. Configured gateways can read state the
 * app changes at runtime (stored credentials, custom providers), so this stays
 * short.
 */
const MODEL_CATALOG_TTL_MS = 10_000;

type Providers = Record<string, ProviderConfig>;

interface BuiltCatalog {
  models: GatewayModel[];
  builtAt: number;
  /** {@link RefreshingCache.version} of the remote catalogs the build read. */
  remoteVersion: number;
  /** {@link MastraGateway.modelCatalogVersion} of each Mastra Gateway when the build started reading them. */
  gatewayVersion: string;
}

/**
 * Model catalog cache with two refresh speeds.
 *
 * Remote gateways download public catalogs (models.dev's is ~6 MB). Each is
 * kept in a {@link RefreshingCache}: once older than {@link CATALOG_REFRESH_MS},
 * the next call refreshes it in the background and keeps serving the last good
 * result, including when the refresh fails. A call waits for a remote gateway
 * only while it has nothing to serve: before its first successful download.
 *
 * The Mastra Gateway caches its own list on the same schedule, so it is read
 * on every build instead of being cached twice; its download settling counts
 * as a change, like a remote gateway's.
 *
 * Everything else (configured gateways and per-provider auth) is rebuilt at
 * most every {@link MODEL_CATALOG_TTL_MS}, or on the next call after
 * {@link invalidate}, on top of the latest remote snapshot.
 *
 * Concurrent callers share one build. Each remote gateway downloads on its
 * own, so a slow or stalled one never holds back the others.
 */
export class ModelCatalogCache {
  readonly #manager: GatewayManager;
  readonly #isRemote: (gateway: MastraModelGatewayInterface) => boolean;
  readonly #remote = new RefreshingCache<MastraModelGatewayInterface, Providers>({
    refreshAfterMs: CATALOG_REFRESH_MS,
    retryAfterMs: CATALOG_RETRY_MS,
    // Nothing to fall back on yet: retry at the normal catalog cadence.
    retryEmptyAfterMs: MODEL_CATALOG_TTL_MS,
  });
  #built: BuiltCatalog | undefined;
  #build: Promise<GatewayModel[]> | undefined;
  /** Bumped by {@link invalidate} so builds started before it are not kept. */
  #generation = 0;

  constructor(manager: GatewayManager, isRemote: (gateway: MastraModelGatewayInterface) => boolean) {
    this.#manager = manager;
    this.#isRemote = gateway => !(gateway instanceof MastraGateway) && isRemote(gateway);
  }

  async list(): Promise<GatewayModel[]> {
    if (this.#mustWaitForRemote()) return this.#rebuild();
    this.#refreshRemote().catch(() => {});
    const built = this.#built;
    if (
      built &&
      built.remoteVersion === this.#remote.version &&
      built.gatewayVersion === this.#gatewayVersion() &&
      Date.now() - built.builtAt < MODEL_CATALOG_TTL_MS
    ) {
      return built.models;
    }
    return this.#rebuild();
  }

  /**
   * Rebuild configured gateways and auth on the next call (for example after a
   * credential change), and download the remote catalogs again in the
   * background.
   */
  invalidate(): void {
    this.#generation += 1;
    this.#built = undefined;
    this.#build = undefined;
    this.#remote.invalidate();
    for (const gateway of this.#manager.gateways) {
      if (gateway instanceof MastraGateway) gateway.invalidateModelCatalog();
    }
  }

  #rebuild(): Promise<GatewayModel[]> {
    if (this.#build) return this.#build;
    const build = this.#buildCatalog(this.#generation).finally(() => {
      if (this.#build === build) this.#build = undefined;
    });
    this.#build = build;
    return build;
  }

  async #buildCatalog(generation: number): Promise<GatewayModel[]> {
    const gateways = this.#manager.gateways;
    const local = gateways.filter(gateway => !this.#isRemote(gateway));
    // Read before fetching: a Gateway list that lands mid-build makes the next call rebuild.
    const gatewayVersion = this.#gatewayVersion();

    const [localProviders] = await Promise.all([
      this.#fetchLocal(local),
      this.#mustWaitForRemote() ? this.#refreshRemote() : undefined,
    ]);

    const remoteVersion = this.#remote.version;
    const registry = this.#manager.mergeProviders(
      gateways.map(gateway => ({
        gateway,
        providers: (this.#isRemote(gateway) ? this.#remote.peek(gateway) : localProviders.get(gateway)) ?? {},
      })),
    );
    const models = await this.#manager.listModelsForProviders(registry);

    if (generation === this.#generation) this.#built = { models, builtAt: Date.now(), remoteVersion, gatewayVersion };
    return models;
  }

  async #fetchLocal(
    gateways: MastraModelGatewayInterface[],
  ): Promise<Map<MastraModelGatewayInterface, Providers | undefined>> {
    const providers = new Map<MastraModelGatewayInterface, Providers | undefined>();
    // One at a time: a gateway can write credentials the next one reloads (Copilot token refresh, MastraCodeGateway).
    for (const gateway of gateways) providers.set(gateway, await this.#manager.fetchGatewayProviders(gateway));
    return providers;
  }

  /** Changes only when one of this manager's Mastra Gateways stores a new list, not when another key does. */
  #gatewayVersion(): string {
    return this.#manager.gateways
      .map(gateway => (gateway instanceof MastraGateway ? gateway.modelCatalogVersion() : 0))
      .join(',');
  }

  #remoteGateways(): MastraModelGatewayInterface[] {
    return this.#manager.gateways.filter(gateway => this.#isRemote(gateway));
  }

  #mustWaitForRemote(): boolean {
    return this.#remoteGateways().some(gateway => this.#remote.isDue(gateway) && !this.#remote.peek(gateway));
  }

  /**
   * Starts a download for each due remote gateway that is not already
   * downloading. Resolves once the gateways with nothing to serve yet have
   * answered; the others finish in the background.
   */
  #refreshRemote(): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const gateway of this.#remoteGateways()) {
      const refresh = this.#remote.refresh(gateway, () => this.#download(gateway));
      if (!this.#remote.peek(gateway)) waits.push(refresh.catch(() => {}));
    }
    return Promise.all(waits).then(() => {});
  }

  /** Downloads one remote gateway; a failure (already logged) keeps its last known providers. */
  async #download(gateway: MastraModelGatewayInterface): Promise<Providers> {
    const providers = await this.#manager.fetchGatewayProviders(gateway);
    if (!providers) throw new Error(`Gateway ${gateway.id} catalog unavailable`);
    return providers;
  }
}
