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

type Dialect = 'mysql' | 'pg' | 'libsql';
export function manifestDDL(dialect: Dialect, table: string = INDEX_MANIFEST) {
  const text =
    dialect === 'mysql'
      ? 'VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin'
      : dialect === 'pg'
        ? 'TEXT COLLATE "C"'
        : 'TEXT';
  return `CREATE TABLE IF NOT EXISTS ${table} (ns ${text} NOT NULL, record_key ${text} NOT NULL, payload ${dialect === 'mysql' ? 'LONGTEXT' : 'TEXT'} NOT NULL, revision ${text} NOT NULL, PRIMARY KEY(ns,record_key))${dialect === 'mysql' ? ' ENGINE=InnoDB' : ''}`;
}

type Execute = (sql: string, args: string[]) => Promise<readonly unknown[]>;
export function sqlManifest(dialect: Dialect, execute: Execute, table: string = INDEX_MANIFEST) {
  const run = (sql: string, args: string[]) => {
    let n = 0;
    return execute(dialect === 'pg' ? sql.replaceAll('?', () => `$${++n}`) : sql, args);
  };
  const records = async (where: string, args: string[]) => {
    const rows = await run(`SELECT record_key,payload,revision FROM ${table} WHERE ns=? AND ${where}`, args);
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
  };
  async function read(input: KnowledgeIndexRead) {
    checkIndexRequest(input);
    if (!input.keys.length) return [];
    const rows = await records(`record_key IN (${input.keys.map(() => '?').join(',')})`, [
      input.namespace,
      ...input.keys,
    ]);
    const byKey = new Map(rows.map(row => [row.key, row]));
    return input.keys.flatMap(key => byKey.get(key) ?? []);
  }
  return {
    read,
    async list(input: KnowledgeIndexList) {
      checkIndexRequest(input);
      return records(`record_key>=? AND record_key<? AND record_key>? ORDER BY record_key LIMIT ${input.limit}`, [
        input.namespace,
        input.prefix,
        input.prefix + '~',
        input.after ?? '',
      ]);
    },
    // Run on a transaction client. The reserved empty key serializes even inserts of absent keys.
    async commit(input: KnowledgeIndexCommit) {
      checkIndexRequest(input);
      const put =
        `INSERT INTO ${table} (ns,record_key,payload,revision) VALUES (?,?,?,?) ` +
        (dialect === 'mysql'
          ? 'ON DUPLICATE KEY UPDATE payload=VALUES(payload), revision=VALUES(revision)'
          : 'ON CONFLICT(ns,record_key) DO UPDATE SET payload=excluded.payload, revision=excluded.revision');
      await run(put, [input.namespace, '', '', '']);
      const current = await read({ namespace: input.namespace, keys: input.changes.map(c => c.key) });
      if (!matchesIndexVersions(input, current)) return false;
      for (const { key, value } of input.changes) {
        if (value === null) await run(`DELETE FROM ${table} WHERE ns=? AND record_key=?`, [input.namespace, key]);
        else await run(put, [input.namespace, key, value, crypto.randomUUID()]);
      }
      return true;
    },
  };
}
