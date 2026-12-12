/** @license Mastra Enterprise License - see ee/LICENSE */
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

export interface VaultSandboxBinding {
  readonly config: VaultSandboxConfig;
  readonly refreshAtMs: number;
  readonly egress?: { allow: string[]; injectHeaders: Record<string, Record<string, string>> };
  renew(): Promise<VaultSandboxConfig>;
  revoke(): Promise<void>;
}

export async function bindSandbox(
  vault: Vault,
  { sandboxId, orgId, userId, agentId, proxyUrl, delivery }: VaultSandboxOptions,
  header: string,
): Promise<VaultSandboxBinding> {
  if (!orgId || !sandboxId || !(userId || agentId))
    throw new Error('Sandbox Vault requires a sandbox, organization and user or agent');
  const url = new URL(proxyUrl);
  const host = url.hostname;
  const loopback = /^(localhost\.?|.*\.localhost\.?|127\..*|0\.0\.0\.0|\[::1?\])$/i.test(host);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(loopback && delivery.type === 'local' && url.protocol === 'http:')) ||
    (loopback && delivery.type !== 'local')
  )
    throw new Error('Remote sandboxes require a reachable HTTPS Vault proxy URL, not localhost');
  const proxy = url.href.replace(/\/$/, '');
  let closed = false;
  let current: { sessionId: string; remove?: () => Promise<void> } | undefined;
  let pending: Promise<VaultSandboxConfig> | undefined;
  let config: VaultSandboxConfig;
  let refreshAtMs = 0;
  let egress: VaultSandboxBinding['egress'];
  async function retire() {
    if (!current) return;
    await vault.endSession({ sessionId: current.sessionId });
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
        metadata: { sandboxId, vaultExpiresAt: String(expires) },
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
  async function revoke() {
    closed = true;
    await pending?.catch(() => undefined);
    await retire();
  }
  async function renew() {
    if (closed) throw new Error('Vault binding revoked');
    pending ??= rotate().finally(() => {
      pending = undefined;
    });
    return pending;
  }
  await renew();
  return {
    get config() {
      return config;
    },
    get refreshAtMs() {
      return refreshAtMs;
    },
    get egress() {
      return egress;
    },
    renew,
    revoke,
  };
}
