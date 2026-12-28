/** @license Mastra Enterprise License - see ee/LICENSE */
import { assertPrincipal } from './principal';
import type {
  Vault,
  VaultBroker,
  VaultPrincipal,
  VaultSubject,
  VaultBindingOptions,
  VaultBinding,
  VaultSandboxConfig,
} from './index';

export async function bind(
  vault: Pick<Vault, 'startSession' | 'endSession'>,
  persistence: {
    grants(owner: VaultSubject, principal: VaultPrincipal): VaultBroker['grants'];
    decode(id: string, raw: string): Promise<string>;
    read(input: { id: string }): Promise<string | null>;
    write(input: { id: string; expected: string | null; value: string }): Promise<boolean>;
  },
  {
    target: inputTarget,
    session,
    passThroughHosts = [],
    env = {},
    projectId,
    environmentId,
    orgId,
    userId,
    agentId,
    workloadId,
    proxyUrl,
    delivery: inputDelivery = { type: 'remote' },
  }: VaultBindingOptions,
  header: string,
  bindingId?: string,
): Promise<VaultBinding> {
  const target = { ...inputTarget };
  const delivery = { ...inputDelivery };
  const ttlMs = session?.ttlMs ?? 300000;
  const targetId = target.type === 'server' ? target.serverId : target.sandboxId;
  if (bindingId === '') throw new Error('Missing binding ID');
  if (!orgId || !targetId || !(userId || agentId || workloadId))
    throw new Error('Vault requires a target, organization and user, agent or workload');
  assertPrincipal({ userId, agentId, workloadId });
  if (projectId === '' || environmentId === '') throw new Error('Empty Vault scope');
  if (delivery.type === 'identity') throw new Error('Identity delivery requires an identity verifier');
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
  const principal: VaultPrincipal = workloadId ? { workloadId } : userId ? { userId, agentId } : { agentId: agentId! };
  let closed = false;
  let current: { sessionId: string; remove?: () => Promise<void> } | undefined;
  const owner = { kind: target.type, id: bindingId ?? crypto.randomUUID() } as const;
  const id = owner.id;
  const grants = persistence.grants(owner, principal);
  const { read, write } = persistence;
  const identity = JSON.stringify({
    orgId,
    projectId,
    environmentId,
    userId,
    agentId,
    workloadId,
    ttlMs,
    targetType: target.type,
    targetId: targetId,
    proxy,
    delivery: delivery.type,
    address: delivery.type === 'egressProxy' ? delivery.address : undefined,

    passThroughHosts: allow.slice(1).sort(),
  });
  interface BindingRecord {
    revisions?: Record<string, string>;
    identity: string;
    sessionId: string | null;
    secretName?: string;
    reason?: string;
    pending?: { sessionId: string; secretName?: string; reason?: string }[];
  }
  if (bindingId && delivery.type === 'daytona' && !delivery.removeSecret)
    throw new Error('Daytona recovery requires removeSecret');
  const removals = new Map<string, () => Promise<void>>();
  function encode(sessionId: string | null, previous?: BindingRecord | null, reason?: string, secretName?: string) {
    const pending = [...(previous?.pending ?? [])];
    if (previous?.sessionId) pending.push({ sessionId: previous.sessionId, secretName: previous.secretName, reason });
    return JSON.stringify({ identity, sessionId, reason, secretName, pending });
  }
  async function drain() {
    while (true) {
      const { raw, record } = await load();
      const item = record.pending?.[0];
      if (!item) return;
      await vault.endSession({ sessionId: item.sessionId, reason: item.reason });
      if (item.secretName && delivery.type === 'daytona') {
        const remove = removals.get(item.sessionId);
        if (remove) await remove();
        else if (delivery.removeSecret)
          await delivery.removeSecret({ sessionId: item.sessionId, name: item.secretName });
        else throw new Error('Daytona cleanup requires removeSecret');
      }
      record.pending?.shift();
      if (await write({ id, expected: raw, value: JSON.stringify(record) })) removals.delete(item.sessionId);
    }
  }
  async function load() {
    const raw = await read({ id });
    if (!raw) throw new Error('Vault binding unavailable');
    const record: BindingRecord = JSON.parse(await persistence.decode(id, raw));
    if (record.identity !== identity) throw new Error('Vault binding unavailable');
    return { raw, record, sessionId: record.sessionId };
  }
  async function active() {
    const record = await load();
    if (!record.sessionId) throw new Error('Vault binding revoked');
    return record;
  }
  const scope = { orgId, userId: owner.id, projectId, environmentId };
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
  let egress: VaultBinding['egress'];
  async function retire(reason?: string) {
    if (!current) return;
    await vault.endSession({ sessionId: current.sessionId, reason });
    await current.remove?.();
    current = undefined;
  }
  async function rotate() {
    const previous = bindingId || config ? await active() : null;
    const prior = current;
    let nextEgress: typeof egress;
    const sessionId = crypto.randomUUID();
    const expires = Date.now() + ttlMs;
    current = { sessionId };
    try {
      const token = await vault.startSession({
        sessionId,
        orgId,
        projectId,
        environmentId,
        target,
        bindingId: id,
        principal,
        ttlMs,
      });
      const next: VaultSandboxConfig = { env: { ...template, MASTRA_VAULT_PROXY_URL: proxy }, onDestroy: revoke };
      if (delivery.type === 'egressProxy') {
        if (new TextEncoder().encode(token).length > 255) throw new Error('Vault token exceeds SOCKS5 password limit');
        next.egressProxy = { address: delivery.address, username: id, password: token, tls: true };
      } else if (delivery.type === 'e2b') {
        const headers = { [header]: token };
        nextEgress = { allow: [...allow], injectHeaders: { [host]: headers } };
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
      } else next.env.MASTRA_VAULT_TOKEN = token;
      if (closed) throw new Error('Vault binding revoked');
      if (
        !(await write({
          id,
          expected: previous?.raw ?? null,
          value: encode(sessionId, previous?.record, undefined, next.secrets?.MASTRA_VAULT_TOKEN),
        }))
      )
        throw new Error('Vault binding changed');
      refreshAtMs = expires - Math.min(60000, Math.floor(ttlMs / 2));
      config = next;
      egress = nextEgress;
      if (current.remove) removals.set(sessionId, current.remove);
    } catch (error) {
      try {
        await retire();
      } finally {
        current = prior;
      }
      throw error;
    }
    try {
      await drain();
    } catch {
      // Rotation already fenced the old token. Pending cleanup persists for renewal, recovery or revoke.
    }
    return config;
  }
  function close(reason?: string) {
    closed = true;
    const result = queue.then(async () => {
      while (true) {
        const record = await load();
        if (!record.sessionId) break;
        if (await write({ id, expected: record.raw, value: encode(null, record.record, reason) })) {
          break;
        }
      }
      await drain();
      for (const grant of await grants.list(scope)) await grants.revoke({ ...scope, grantId: grant.id });
    });
    queue = result.catch(() => undefined);
    return result;
  }
  const revoke = () => close();
  const renew = () => run(rotate);
  if (bindingId) {
    await drain();
    await active();
  } else await rotate();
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
          const grant = await grants.create({ ...input, ...scope });
          try {
            await active();
            return grant;
          } catch (error) {
            await grants.revoke({ ...scope, grantId: grant.id });
            throw error;
          }
        }),
      list: () => run(() => grants.list(scope)),
      revoke: ({ grantId }) => run(() => grants.revoke({ ...scope, grantId })),
      refresh: ({ grantId }) =>
        run(async () => {
          const grant = (await grants.list(scope)).find(g => g.id === grantId);
          if (!grant || grant.credential.type === 'static') throw new Error('Expected an active binding source grant');
          const { raw, record } = await active();
          record.revisions = { ...record.revisions, [grantId]: crypto.randomUUID() };
          if (!(await write({ id, expected: raw, value: JSON.stringify(record) })))
            throw new Error('Vault binding changed');
        }),
    },
    taint: ({ reason }) => close(`tainted: ${reason}`),
    renew,
    revoke,
  };
}
