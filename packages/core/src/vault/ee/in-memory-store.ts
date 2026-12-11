/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { NewVaultGrant, VaultGrant, VaultSession, VaultStore, VaultSubject } from './types';

const same = (a: VaultSubject, b: VaultSubject) => a.kind === b.kind && a.id === b.id;

/** Development store. Secrets are held in memory only; use an encrypted store in production. */
export class InMemoryVaultStore implements VaultStore {
  #grants: { grant: VaultGrant; secret: string }[] = [];
  #sessions = new Map<string, VaultSession>();

  setSession(session: VaultSession) {
    this.#sessions.set(session.sessionId, session);
  }

  async getSession(sessionId: string) {
    return this.#sessions.get(sessionId) ?? null;
  }

  async addGrant({ secret, header, ...rest }: NewVaultGrant) {
    const grant: VaultGrant = { id: crypto.randomUUID(), header: header ?? 'authorization', ...rest };
    this.#grants.push({ grant, secret });
    return { ...grant };
  }

  async listGrants(owner: VaultSubject, orgId: string) {
    return this.#grants
      .filter(g => !g.grant.revokedAt && g.grant.orgId === orgId && same(g.grant.owner, owner))
      .map(g => ({ ...g.grant }));
  }

  async revokeGrant(owner: VaultSubject, orgId: string, grantId: string) {
    const entry = this.#grants.find(
      g => g.grant.id === grantId && g.grant.orgId === orgId && same(g.grant.owner, owner) && !g.grant.revokedAt,
    );
    if (!entry) return false;
    entry.grant.revokedAt = new Date();
    return true;
  }

  async findGrant(owners: VaultSubject[], orgId: string, host: string) {
    for (const owner of owners) {
      const hit = this.#grants.find(
        g =>
          !g.grant.revokedAt && g.grant.orgId === orgId && same(g.grant.owner, owner) && g.grant.hosts.includes(host),
      );
      if (hit) return { grant: { ...hit.grant }, secret: hit.secret };
    }
    return null;
  }
}
