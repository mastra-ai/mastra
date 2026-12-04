/** A shared checkpoint cache and secret for the durability suites. */
import { InMemoryServerCache } from '@mastra/core/cache';

/**
 * Stands in for a persistent cache (Redis, Valkey) shared by every "process" of a test: one
 * instance is handed to each Mastra. Records writes so tests can inspect checkpoints.
 */
export class SharedTestCache extends InMemoryServerCache {
  readonly writes: Array<{ key: string; bytes: number; ttlMs?: number; phase?: string }> = [];
  readonly live = new Set<string>();

  constructor() {
    super({ maxSize: 10_000, ttlMs: 0 });
  }

  override async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    await super.set(key, value, ttlMs);
    // Mastra keeps its own entries (stream caches) here too; track only checkpoints.
    if (!key.startsWith('mastra:psychoscript:')) return;
    this.live.add(key);
    const record = value as { state?: string; phase?: string };
    this.writes.push({ key, bytes: record?.state?.length ?? 0, ttlMs, phase: record?.phase });
  }

  override async delete(key: string): Promise<void> {
    await super.delete(key);
    this.live.delete(key);
  }

  /** The checkpoint records still stored (not the "was suspended" markers). */
  async checkpoints() {
    const keys = [...this.live].filter(key => !key.endsWith(':suspended'));
    return Promise.all(keys.map(async key => ({ key, record: (await this.get(key)) as any })));
  }

  /** Keys of the "was suspended" markers still stored. */
  markers() {
    return [...this.live].filter(key => key.endsWith(':suspended'));
  }
}

export const TEST_SECRET = 'test-checkpoint-secret-0123456789';
