// The support tier of each storage and pubsub adapter. docs/src/content/en/reference/storage/support-tiers.mdx
// lists the same tiers for users, so change both.
//
// Tier 1 gets every feature. Tier 2 gets fixes, with no promise of new features.
// `pnpm check:adapter-tiers` checks the memory and workflows domains of the tier 1 storages.

/** Storages with a memory or workflows domain, as paths under `stores/`. */
export const STORAGE_TIERS = {
  tier1: ['pg', 'libsql', 'mongodb', 'mysql', 'mssql', 'cloudflare-d1', 'cloudflare/src/do'],
  tier2: ['convex', 'dsql', 'dynamodb', 'oracledb', 'redis', 'spanner', 'turso', 'upstash', 'valkey'],
  /** Deprecated for memory and workflows. */
  deprecated: ['clickhouse', 'cloudflare/src/kv', 'elasticsearch', 'lance'],
} as const;

/** Paths under `pubsub/`. */
export const PUBSUB_TIERS = {
  tier1: ['redis-streams', 'valkey-streams'],
  tier2: ['google-cloud-pubsub'],
} as const;

export type KnownGap = {
  adapter: (typeof STORAGE_TIERS.tier1)[number] | (typeof PUBSUB_TIERS.tier1)[number];
  /** For a storage, the name of the member in core's `MemoryStorage` or `WorkflowsStorage`. */
  capability: string;
  reason: string;
  issue: `COR-${number}` | 'no plan';
};

/** What a tier 1 adapter lacks. The check fails on a storage entry that is no longer needed. It doesn't cover pubsubs. */
export const KNOWN_GAPS: KnownGap[] = [
  {
    adapter: 'libsql',
    capability: 'supportsAtomicWorkingMemoryMerge',
    reason: 'Not implemented. Two servers that merge the same working memory can lose an update.',
    issue: 'no plan',
  },
  {
    adapter: 'cloudflare-d1',
    capability: 'supportsObservationalMemory',
    reason: 'Not implemented. Agents with observational memory fail before the model runs.',
    issue: 'no plan',
  },
  {
    adapter: 'cloudflare-d1',
    capability: 'supportsObservationalMemoryHistorySearch',
    reason: 'Needs observational memory.',
    issue: 'no plan',
  },
  {
    adapter: 'cloudflare/src/do',
    capability: 'supportsObservationalMemory',
    reason: 'Not implemented. Agents with observational memory fail before the model runs.',
    issue: 'no plan',
  },
  {
    adapter: 'cloudflare/src/do',
    capability: 'supportsObservationalMemoryHistorySearch',
    reason: 'Needs observational memory.',
    issue: 'no plan',
  },
  {
    adapter: 'valkey-streams',
    capability: 'cluster option',
    reason: 'Not implemented. The adapter only creates a client for a single primary.',
    issue: 'no plan',
  },
  {
    adapter: 'valkey-streams',
    capability: 'client option',
    reason: 'Not implemented. The adapter always creates its own client.',
    issue: 'no plan',
  },
  {
    adapter: 'valkey-streams',
    capability: 'streamKey() and createMonitorClient()',
    reason: 'Not implemented. Redis Streams has them to monitor its streams.',
    issue: 'no plan',
  },
];
