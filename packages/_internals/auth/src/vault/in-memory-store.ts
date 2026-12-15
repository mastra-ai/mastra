/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { NewVaultGrant, VaultGrant, VaultGrantMatch, VaultSession, VaultStore, VaultSubject } from './types';

const sameSubject = (a: VaultSubject, b: VaultSubject) => a.kind === b.kind && a.id === b.id;

/** `api.github.com` matches exactly; `*.googleapis.com` matches any subdomain but not the apex. */
export function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase();
  return p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : p === h;
}

/** Store for local development and tests. Secrets live in process memory only. */
export class InMemoryVaultStore implements VaultStore {
  #grants: { grant: VaultGrant; secret?: string }[] = [];
  #sessions = new Map<string, VaultSession>();

  #bindings = new Map<string, string>();
  async getBinding({ id }: { id: string }) {
    return this.#bindings.get(id) ?? null;
  }
  async compareAndSetBinding(input: { id: string; expected: string | null; value: string }) {
    if ((this.#bindings.get(input.id) ?? null) !== input.expected) return false;
    this.#bindings.set(input.id, input.value);
    return true;
  }
  async getSession({ sessionId }: { sessionId: string }) {
    const s = this.#sessions.get(sessionId);
    return s ? structuredClone(s) : null;
  }

  async saveSession(session: VaultSession) {
    this.#sessions.set(session.sessionId, structuredClone(session));
  }

  async addGrant({ credential, ...rest }: NewVaultGrant) {
    const grant: VaultGrant = {
      ...rest,
      id: crypto.randomUUID(),
      createdAt: new Date(),
      credential:
        credential.type === 'static'
          ? { type: 'static', header: credential.header ?? 'authorization', prefix: credential.prefix }
          : { type: 'source', source: credential.source, params: credential.params ?? {} },
    };
    this.#grants.push({
      grant: structuredClone(grant),
      secret: credential.type === 'static' ? credential.secret : undefined,
    });
    return structuredClone(grant);
  }

  async listGrants({ owner, orgId }: { owner: VaultSubject; orgId: string }) {
    return this.#grants
      .filter(({ grant }) => !grant.revokedAt && grant.orgId === orgId && sameSubject(grant.owner, owner))
      .map(({ grant }) => structuredClone(grant));
  }

  async revokeGrant({ owner, orgId, grantId }: { owner: VaultSubject; orgId: string; grantId: string }) {
    const entry = this.#grants.find(
      ({ grant }) =>
        grant.id === grantId && grant.orgId === orgId && sameSubject(grant.owner, owner) && !grant.revokedAt,
    );
    if (!entry) return false;
    entry.grant.revokedAt = new Date();
    return true;
  }

  async findGrant({
    orgId,
    owners,
    host,
    projectId,
    environmentId,
  }: {
    projectId?: string;
    environmentId?: string;
    orgId: string;
    owners: VaultSubject[];
    host: string;
  }) {
    for (const owner of owners) {
      const hit = this.#grants.find(
        ({ grant }) =>
          !grant.revokedAt &&
          grant.orgId === orgId &&
          sameSubject(grant.owner, owner) &&
          grant.projectId === projectId &&
          grant.environmentId === environmentId &&
          grant.hosts.some(p => hostMatches(p, host)),
      );
      if (hit) return { grant: structuredClone(hit.grant), secret: hit.secret } satisfies VaultGrantMatch;
    }
    return null;
  }
}
