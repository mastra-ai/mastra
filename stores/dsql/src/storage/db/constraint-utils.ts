import { createHash } from 'node:crypto';

export const POSTGRES_IDENTIFIER_MAX_LENGTH = 63;

/** Bytes reserved for the `_xxxxxxxx` collision suffix. */
const TRUNCATION_HASH_SUFFIX_LENGTH = 9;

export function truncateIdentifier(value: string, maxLength = POSTGRES_IDENTIFIER_MAX_LENGTH): string {
  if (maxLength <= 0) return '';
  if (Buffer.byteLength(value, 'utf-8') <= maxLength) return value;

  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf-8');
    if (bytes + chBytes > maxLength) break;
    bytes += chBytes;
    end += ch.length; // surrogate pairs have .length === 2
  }
  return value.slice(0, end);
}

/**
 * Shortens an identifier that exceeds the Postgres identifier limit to
 * `<truncated name>_<8 hex chars of its sha256>`, lowercased. Plain truncation
 * would make names that share a long `<schema>_` prefix collide, and
 * `CREATE INDEX` existence checks match by name only. The hash is
 * deterministic, so every init computes the same name.
 */
function hashTruncateIdentifier(value: string, maxLength = POSTGRES_IDENTIFIER_MAX_LENGTH): string {
  const fullName = value.toLowerCase();
  const hash = createHash('sha256')
    .update(fullName)
    .digest('hex')
    .slice(0, TRUNCATION_HASH_SUFFIX_LENGTH - 1);
  return `${truncateIdentifier(fullName, maxLength - TRUNCATION_HASH_SUFFIX_LENGTH)}_${hash}`;
}

/**
 * Shortens generated default index names that exceed the 63-byte identifier
 * limit, leaving every name that already fits byte-for-byte identical.
 *
 * Default index names are built as `<schemaName>_<base>`, so a long but valid
 * `schemaName` made `createIndex` reject the name and the index was silently
 * skipped. Same approach as `@mastra/pg`.
 */
export function normalizeDefaultIndexNames<T extends { name: string }>(definitions: readonly T[]): T[] {
  return definitions.map(definition =>
    Buffer.byteLength(definition.name, 'utf-8') > POSTGRES_IDENTIFIER_MAX_LENGTH
      ? { ...definition, name: hashTruncateIdentifier(definition.name) }
      : definition,
  );
}
