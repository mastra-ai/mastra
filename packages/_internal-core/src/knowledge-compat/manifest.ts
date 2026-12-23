export const INDEX_MANIFEST = 'mastra_knowledge_index_manifest';

/** @experimental A new opaque version on every write, including delete followed by insert. */
export interface KnowledgeIndexRecord {
  key: string;
  value: string;
  version: string;
}
/** @experimental */
export interface KnowledgeIndexRead {
  namespace: string;
  keys: string[];
}
/** @experimental */
export interface KnowledgeIndexList {
  namespace: string;
  prefix: string;
  after?: string;
  limit: number;
}
/** @experimental Null expected means absent; null value means delete. */
export interface KnowledgeIndexCommit {
  namespace: string;
  changes: { key: string; expected: string | null; value: string | null }[];
}

export function checkIndexRequest(input: KnowledgeIndexRead | KnowledgeIndexList | KnowledgeIndexCommit) {
  if (!/^[a-z0-9]{1,64}$/.test(input.namespace)) throw new Error('Invalid index namespace');
  const keys =
    'changes' in input
      ? input.changes.map(c => c.key)
      : 'keys' in input
        ? input.keys
        : [input.prefix, input.after].filter((k): k is string => !!k);
  if (keys.length > 1000 || keys.some(key => !/^[a-z0-9:.-]{1,256}$/.test(key)))
    throw new Error('Invalid index record keys');
  if ('changes' in input && new Set(keys).size !== keys.length) throw new Error('Duplicate index record key');
  if ('changes' in input) {
    const encoder = new TextEncoder();
    for (const { value } of input.changes) {
      if (value?.includes('\u0000')) throw new Error('Index record value cannot contain U+0000');
      if (value !== null && (value.length > 65536 || encoder.encode(value).byteLength > 65536))
        throw new Error('Index record values cannot exceed 65536 UTF-8 bytes');
    }
  }
  if ('limit' in input && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000))
    throw new Error('Invalid index record limit');
}

export function matchesIndexVersions(input: KnowledgeIndexCommit, rows: KnowledgeIndexRecord[]) {
  const versions = new Map(rows.map(row => [row.key, row.version]));
  return input.changes.every(c => (versions.get(c.key) ?? null) === c.expected);
}

// The adapter supplies one transaction, including a namespace lock for absent keys.
export async function commitIndexBatch(
  input: KnowledgeIndexCommit,
  tx: {
    lock(): Promise<void>;
    read(keys: string[]): Promise<KnowledgeIndexRecord[]>;
    put(records: KnowledgeIndexRecord[]): Promise<void>;
    remove(keys: string[]): Promise<void>;
  },
) {
  checkIndexRequest(input);
  await tx.lock();
  const current = await tx.read(input.changes.map(c => c.key));
  if (!matchesIndexVersions(input, current)) return false;
  const removed = input.changes.flatMap(c => (c.value === null ? [c.key] : []));
  const written = input.changes.flatMap(({ key, value }) =>
    value === null ? [] : [{ key, value, version: crypto.randomUUID() }],
  );
  if (removed.length) await tx.remove(removed);
  if (written.length) await tx.put(written);
  return true;
}

export function indexRecords(rows: readonly unknown[]): KnowledgeIndexRecord[] {
  return rows.map(row => {
    if (
      !row ||
      typeof row !== 'object' ||
      !('record_key' in row) ||
      !('payload' in row) ||
      !('revision' in row) ||
      typeof row.record_key !== 'string' ||
      typeof row.payload !== 'string' ||
      typeof row.revision !== 'string'
    )
      throw new Error('Invalid index record');
    return { key: row.record_key, value: row.payload, version: row.revision };
  });
}

export function orderIndexRecords(keys: string[], rows: KnowledgeIndexRecord[]) {
  const byKey = new Map(rows.map(row => [row.key, row]));
  return keys.flatMap(key => byKey.get(key) ?? []);
}
