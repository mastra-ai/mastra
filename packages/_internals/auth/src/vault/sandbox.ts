/** @license Mastra Enterprise License - see ee/LICENSE */
import type { ConnectionProvider, ConnectionRef, NewVaultGrant, VaultGrant } from './types';
import type { Vault } from './vault';

export interface VaultSandboxOptions {
  sandboxId: string;
  orgId: string;
  userId?: string;
  agentId?: string;
  proxyUrl: string;
  delivery:
    | { type: 'local' | 'remote' | 'e2b' }
    | {
        type: 'daytona';
        createSecret: (input: {
          token: string;
          host: string;
          sessionId: string;
        }) => Promise<{ name: string; remove: () => Promise<void> }>;
      };
}

export interface VaultSandboxConfig {
  env: Record<string, string>;
  network?: {
    denyOut: string[];
    allowOut: string[];
    rules: Record<string, { transform: { headers: Record<string, string> } }[]>;
  };
  secrets?: Record<string, string>;
  domainAllowList?: string;
  onDestroy: () => Promise<void>;
}

export type VaultBindingOptions = Omit<VaultSandboxOptions, 'sandboxId' | 'delivery'> &
  (
    | { target: { type: 'server'; id: string }; delivery?: { type: 'local' | 'remote' } }
    | { target: { type: 'sandbox'; id: string }; delivery: VaultSandboxOptions['delivery'] }
  );

export interface VaultBinding {
  readonly id: string;
  readonly config: VaultSandboxConfig;
  readonly refreshAtMs: number;
  readonly egress?: { allow: string[]; injectHeaders: Record<string, Record<string, string>> };
  grants: {
    add(
      input: Omit<NewVaultGrant, 'orgId' | 'owner'> | { connection: ConnectionRef; hosts: string[]; label?: string },
    ): Promise<VaultGrant>;
    list(): Promise<VaultGrant[]>;
    revoke(input: { grantId: string }): Promise<boolean>;
    refresh(input: { grantId: string }): Promise<void>;
  };
  taint(input: { reason: string }): Promise<void>;
  renew(): Promise<VaultSandboxConfig>;
  revoke(): Promise<void>;
}

export type VaultSandboxBinding = VaultBinding;

export async function bind(
  vault: Vault,
  { target, orgId, userId, agentId, proxyUrl, delivery = { type: 'remote' } }: VaultBindingOptions,
  header: string,
  providers: ReadonlyMap<string, ConnectionProvider>,
): Promise<VaultBinding> {
  if (!orgId || !target.id || !(userId || agentId))
    throw new Error('Vault requires a target, organization and user or agent');
  const url = new URL(proxyUrl);
  const host = url.hostname;
  const loopback = /^(localhost\.?|.*\.localhost\.?|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i.test(host);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(loopback && delivery.type === 'local' && url.protocol === 'http:')) ||
    (loopback && delivery.type !== 'local')
  )
    throw new Error('Remote bindings require a reachable HTTPS Vault proxy URL, not localhost');
  const proxy = url.href.replace(/\/$/, '');
  let closed = false;
  let current: { sessionId: string; remove?: () => Promise<void> } | undefined;
  const owner = { kind: target.type, id: crypto.randomUUID() } as const;
  const targetMetadata = { [`${target.type}Id`]: target.id };
  const scope = { orgId, owner };
  let queue = Promise.resolve();
  function run<T>(operation: () => Promise<T>) {
    const result = queue.then(() => {
      if (closed) throw new Error('Vault binding revoked');
      return operation();
    });
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  let config: VaultSandboxConfig;
  let refreshAtMs = 0;
  let egress: VaultSandboxBinding['egress'];
  async function retire(reason?: string) {
    if (!current) return;
    await vault.endSession({ sessionId: current.sessionId, reason });
    await current.remove?.();
    current = undefined;
  }
  async function rotate() {
    await retire();
    const sessionId = crypto.randomUUID();
    const expires = Date.now() + 300_000;
    current = { sessionId };
    try {
      const token = await vault.startSession({
        sessionId,
        orgId,
        ...(userId && { user: { kind: 'user', id: userId } }),
        ...(agentId && { agent: { kind: 'agent', id: agentId } }),
        metadata: {
          vaultBindingId: owner.id,
          vaultTarget: owner.kind,
          ...targetMetadata,
          vaultExpiresAt: String(expires),
        },
      });
      const next: VaultSandboxConfig = { env: { MASTRA_VAULT_PROXY_URL: proxy }, onDestroy: revoke };
      if (delivery.type === 'e2b') {
        const headers = { [header]: token };
        egress = { allow: [host], injectHeaders: { [host]: headers } };
        next.network = { denyOut: ['0.0.0.0/0'], allowOut: [host], rules: { [host]: [{ transform: { headers } }] } };
      } else if (delivery.type === 'daytona') {
        const secret = await delivery.createSecret({ token, host, sessionId });
        current.remove = secret.remove;
        next.secrets = { MASTRA_VAULT_TOKEN: secret.name };
        next.domainAllowList = host;
      } else next.env.MASTRA_VAULT_TOKEN = token;
      if (closed) throw new Error('Vault binding revoked');
      refreshAtMs = expires - 60_000;
      config = next;
      return next;
    } catch (error) {
      await retire();
      throw error;
    }
  }
  function close(reason?: string) {
    closed = true;
    const result = queue.then(async () => {
      await retire(reason);
      for (const grant of await vault.store.listGrants(scope)) await vault.revokeGrant({ ...scope, grantId: grant.id });
    });
    queue = result.catch(() => undefined);
    return result;
  }
  const revoke = () => close();
  const renew = () => run(rotate);
  await renew();
  return {
    id: owner.id,
    get config() {
      return config;
    },
    get refreshAtMs() {
      return refreshAtMs;
    },
    get egress() {
      return egress;
    },
    grants: {
      add: input =>
        run(async () => {
          if (!('connection' in input)) return vault.addGrant({ ...input, ...scope });
          const { providerId, connectionId, integrationId } = input.connection;
          const hosts = [...input.hosts];
          const provider = providers.get(providerId);
          if (!provider || provider.orgId !== orgId) throw new Error('Connection unavailable for this binding');
          const allowed = provider.allowedHosts({ integrationId });
          if (!hosts.length || hosts.some(host => !allowed.includes(host)))
            throw new Error('Connection host not authorized');
          const account = await provider.getConnection({ connectionId, userId });
          if (
            account.providerId !== providerId ||
            account.connectionId !== connectionId ||
            account.integrationId !== integrationId
          )
            throw new Error('Connection reference mismatch');
          const existing = await vault.store.listGrants(scope);
          if (existing.some(grant => !grant.revokedAt && grant.hosts.some(host => hosts.includes(host)))) {
            throw new Error('Binding already has a grant for this host');
          }
          return vault.store.addGrant({
            ...scope,
            label: input.label ?? integrationId,
            hosts,
            credential: { type: 'source', source: `connection:${providerId}`, params: { connectionId, integrationId } },
          });
        }),
      list: () => run(() => vault.store.listGrants(scope)),
      revoke: ({ grantId }) => run(() => vault.revokeGrant({ ...scope, grantId })),
      refresh: ({ grantId }) =>
        run(async () => {
          const grant = (await vault.store.listGrants(scope)).find(g => g.id === grantId);
          if (!grant || grant.credential.type !== 'source') throw new Error('Expected an active binding source grant');
          const session = current && (await vault.store.getSession({ sessionId: current.sessionId }));
          if (!session?.active || !vault.store.saveSession) throw new Error('Inactive Vault binding');
          await vault.store.saveSession({
            ...session,
            metadata: { ...session.metadata, [`refresh:${grantId}`]: crypto.randomUUID() },
          });
        }),
    },
    taint: ({ reason }) => close(`tainted: ${reason}`),
    renew,
    revoke,
  };
}
