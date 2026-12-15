/** @license Mastra Enterprise License - see ee/LICENSE */
import type { ConnectionProvider, ConnectionRef, NewVaultGrant, VaultGrant } from './types';
import type { Vault } from './vault';

export interface VaultSandboxOptions {
  sandboxId: string;
  passThroughHosts?: string[];
  env?: Record<string, string>;
  projectId?: string;
  environmentId?: string;
  orgId: string;
  userId?: string;
  agentId?: string;
  proxyUrl: string;
  delivery:
    | { type: 'local' | 'remote' | 'e2b' }
    | { type: 'egressProxy'; address: string }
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
  egressProxy?: { address: string; username: string; password: string; tls: true };
  secrets?: Record<string, string>;
  domainAllowList?: string;
  onDestroy: () => Promise<void>;
}

export type VaultBindingOptions = Omit<VaultSandboxOptions, 'sandboxId' | 'delivery'> &
  (
    | {
        target: { type: 'server'; id: string };
        delivery?: { type: 'local' | 'remote' } | { type: 'identity'; subject: string };
      }
    | { target: { type: 'sandbox'; id: string }; delivery: VaultSandboxOptions['delivery'] }
  );

export interface VaultBinding {
  readonly id: string;
  readonly config: VaultSandboxConfig;
  readonly refreshAtMs: number;
  readonly egress?: { allow: string[]; injectHeaders: Record<string, Record<string, string>> };
  grants: {
    add(
      input:
        | Omit<NewVaultGrant, 'orgId' | 'owner' | 'projectId' | 'environmentId'>
        | { connection: ConnectionRef; hosts: string[]; label?: string },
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
  {
    target,
    passThroughHosts = [],
    env = {},
    projectId,
    environmentId,
    orgId,
    userId,
    agentId,
    proxyUrl,
    delivery = { type: 'remote' },
  }: VaultBindingOptions,
  header: string,
  providers: ReadonlyMap<string, ConnectionProvider>,
  bindingId?: string,
): Promise<VaultBinding> {
  if (!orgId || !target.id || !(userId || agentId))
    throw new Error('Vault requires a target, organization and user or agent');
  if (projectId === '' || environmentId === '') throw new Error('Empty Vault scope');
  const subject = delivery.type === 'identity' ? delivery.subject : undefined;
  if (delivery.type === 'identity' && (!subject || !agentId || userId || target.type !== 'server'))
    throw new Error('Expected autonomous server identity');
  const url = new URL(proxyUrl);
  const host = url.hostname;
  const allow = [host, ...new Set(passThroughHosts)];
  for (const name of passThroughHosts) {
    if (name === host || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(name) || new URL(`https://${name}`).hostname !== name)
      throw new Error('Invalid pass-through host');
  }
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
  if (delivery.type === 'egressProxy') {
    const endpoint = new URL(`https://${delivery.address}`);
    if (
      endpoint.hostname !== host ||
      `${host}:${Number(delivery.address.split(':').at(-1))}` !== delivery.address ||
      !Number(delivery.address.split(':').at(-1))
    )
      throw new Error('Expected proxy host and port');
  }
  const proxy = url.href.replace(/\/$/, '');
  const template = Object.fromEntries(
    Object.entries(env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.startsWith('MASTRA_VAULT_'))
        throw new Error('Invalid Vault environment variable');
      return [key, value.replaceAll('{{proxyUrl}}', () => proxy).replaceAll('{{proxyHost}}', () => url.host)];
    }),
  );
  let closed = false;
  let current: { sessionId: string; remove?: () => Promise<void> } | undefined;
  const owner = { kind: target.type, id: bindingId ?? crypto.randomUUID() } as const;
  const id = owner.id;
  const store = vault.store;
  if (!store.getBinding || !store.compareAndSetBinding)
    throw new Error('Vault store does not support durable bindings');
  const read = store.getBinding.bind(store);
  const write = store.compareAndSetBinding.bind(store);
  const identity = JSON.stringify({
    orgId,
    projectId,
    environmentId,
    userId,
    agentId,
    targetType: target.type,
    targetId: target.id,
    proxy,
    delivery: delivery.type,
    address: delivery.type === 'egressProxy' ? delivery.address : undefined,
    subject,
    passThroughHosts: allow.slice(1).sort(),
  });
  function encode(sessionId: string | null, reason?: string) {
    return JSON.stringify({ identity, sessionId, reason });
  }
  async function load() {
    const raw = await read({ id });
    if (!raw) throw new Error('Vault binding unavailable');
    const record: { identity: string; sessionId: string | null } = JSON.parse(raw);
    if (record.identity !== identity) throw new Error('Vault binding unavailable');
    return { raw, sessionId: record.sessionId };
  }
  async function active() {
    const record = await load();
    if (!record.sessionId) throw new Error('Vault binding revoked');
    return record;
  }
  const targetMetadata = { [`${target.type}Id`]: target.id };
  const scope = { orgId, owner, projectId, environmentId };
  let queue = Promise.resolve();
  function run<T>(operation: () => Promise<T>) {
    const result = queue.then(async () => {
      if (closed) throw new Error('Vault binding revoked');
      await active();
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
    const previous = bindingId || config ? await active() : null;
    const prior = current;
    const sessionId = crypto.randomUUID();
    const expires = Date.now() + 300_000;
    let committed = false;
    current = { sessionId };
    try {
      const token = await vault.startSession({
        sessionId,
        orgId,
        ...(userId && { user: { kind: 'user', id: userId } }),
        ...(agentId && { agent: { kind: 'agent', id: agentId } }),
        metadata: {
          ...(projectId && { projectId }),
          ...(environmentId && { environmentId }),
          vaultBindingId: owner.id,
          vaultTarget: owner.kind,
          ...targetMetadata,
          ...(subject ? { vaultAgentSubject: subject } : { vaultExpiresAt: String(expires) }),
        },
      });
      const next: VaultSandboxConfig = { env: { ...template, MASTRA_VAULT_PROXY_URL: proxy }, onDestroy: revoke };
      if (delivery.type === 'egressProxy') {
        if (new TextEncoder().encode(token).length > 255) throw new Error('Vault token exceeds SOCKS5 password limit');
        next.egressProxy = { address: delivery.address, username: id, password: token, tls: true };
      } else if (delivery.type === 'e2b') {
        const headers = { [header]: token };
        egress = { allow: [...allow], injectHeaders: { [host]: headers } };
        next.network = {
          denyOut: ['0.0.0.0/0'],
          allowOut: [...allow],
          rules: { [host]: [{ transform: { headers } }] },
        };
      } else if (delivery.type === 'daytona') {
        const secret = await delivery.createSecret({ token, host, sessionId });
        current.remove = secret.remove;
        next.secrets = { MASTRA_VAULT_TOKEN: secret.name };
        next.domainAllowList = allow.join(',');
      } else if (!subject) next.env.MASTRA_VAULT_TOKEN = token;
      if (closed) throw new Error('Vault binding revoked');
      if (!(await write({ id, expected: previous?.raw ?? null, value: encode(sessionId) })))
        throw new Error('Vault binding changed');
      committed = true;
      refreshAtMs = subject ? Infinity : expires - 60_000;
      config = next;
      if (previous?.sessionId) await vault.endSession({ sessionId: previous.sessionId });
      await prior?.remove?.();
      return next;
    } catch (error) {
      if (committed) throw error;
      await retire();
      current = prior;
      throw error;
    }
  }
  function close(reason?: string) {
    closed = true;
    const result = queue.then(async () => {
      while (true) {
        const record = await load();
        if (!record.sessionId) break;
        if (await write({ id, expected: record.raw, value: encode(null, reason) })) {
          await vault.endSession({ sessionId: record.sessionId, reason });
          break;
        }
      }
      await current?.remove?.();
      for (const grant of await vault.store.listGrants(scope)) await vault.revokeGrant({ ...scope, grantId: grant.id });
    });
    queue = result.catch(() => undefined);
    return result;
  }
  const revoke = () => close();
  const renew = () => run(rotate);
  if (bindingId) await active();
  else await rotate();
  return {
    id: owner.id,
    get config() {
      if (!config) throw new Error('Renew recovered binding before delivery');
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
          const session = await vault.store.getSession({ sessionId: (await active()).sessionId! });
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
