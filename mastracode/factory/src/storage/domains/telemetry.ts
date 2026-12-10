import { randomUUID } from 'node:crypto';
import { FactoryStorageDomain, UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema } from '@mastra/core/storage';

const INSTALL_IDENTITY: CollectionSchema = {
  name: 'factory_telemetry_install',
  columns: {
    id: { type: 'uuid-pk' },
    scope: { type: 'text' },
  },
  uniqueIndexes: [{ name: 'factory_telemetry_install_scope_key', columns: ['scope'] }],
};

const PR_LIFECYCLE: CollectionSchema = {
  name: 'factory_telemetry_pr_lifecycle',
  columns: { id: { type: 'uuid-pk' }, key: { type: 'text' } },
  uniqueIndexes: [{ name: 'factory_telemetry_pr_lifecycle_key', columns: ['key'] }],
};

export type FactoryPullRequestMilestone = 'opened' | 'merged';

type InstallRow = { id: string; scope: string };

export class FactoryTelemetryStorage extends FactoryStorageDomain {
  #installId?: Promise<string>;
  #prReady?: Promise<void>;

  constructor() {
    super('telemetry');
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ensureCollections([INSTALL_IDENTITY]);
    await this.ops.deleteMany(INSTALL_IDENTITY.name, {});
    await this.ensureCollections([PR_LIFECYCLE]);
    await this.ops.deleteMany(PR_LIFECYCLE.name, {});
    this.#installId = undefined;
  }

  async claimPullRequestLifecycleTelemetry(
    scope: string,
    repositoryId: number,
    prNumber: number,
    kind: FactoryPullRequestMilestone,
  ): Promise<boolean> {
    await (this.#prReady ??= this.ensureReady()
      .then(() => this.ensureCollections([PR_LIFECYCLE]))
      .catch((error: unknown) => {
        this.#prReady = undefined;
        throw error;
      }));
    try {
      await this.ops.insertOne(PR_LIFECYCLE.name, {
        id: randomUUID(),
        key: JSON.stringify([scope, repositoryId, prNumber, kind]),
      });
      return true;
    } catch (error) {
      if (error instanceof UniqueViolationError) return false;
      throw error;
    }
  }

  getInstallId(): Promise<string> {
    return (this.#installId ??= this.#loadInstallId().catch((error: unknown) => {
      this.#installId = undefined;
      throw error;
    }));
  }

  async #loadInstallId(): Promise<string> {
    await this.ensureReady();
    await this.ensureCollections([INSTALL_IDENTITY]);
    const key = { scope: 'installation' };
    const existing = await this.ops.findOne<InstallRow>(INSTALL_IDENTITY.name, key);
    if (existing) return existing.id;
    try {
      const inserted = await this.ops.insertOne<InstallRow>(INSTALL_IDENTITY.name, { ...key, id: randomUUID() });
      return inserted.id;
    } catch (error) {
      if (!(error instanceof UniqueViolationError)) throw error;
      const winner = await this.ops.findOne<InstallRow>(INSTALL_IDENTITY.name, key);
      if (!winner) throw error;
      return winner.id;
    }
  }
}
