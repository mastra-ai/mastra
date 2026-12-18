import { createHash, randomUUID, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { z } from 'zod/v4';

const partLimit = 4 * 1024 * 1024;
const recordLimit = 64 * 1024 * 1024;
export const manifestLimit = 8 * 1024 * 1024;
export const families = ['declaration', 'schema', 'scope', 'page', 'note', 'sequence', 'item', 'pin', 'edge'] as const;
const kind = z.enum(families);
const counter = z.string().regex(/^(0|[1-9][0-9]{0,39})$/);
const identity = z
  .strictObject({
    sourceNamespace: z.uuid(),
    generation: counter,
    withdrawalWatermark: counter,
    configRevision: z.string().min(1),
    policyRevision: z.string().min(1),
  })
  .refine(v => BigInt(v.withdrawalWatermark) <= BigInt(v.generation));
export type KnowledgeArchiveIdentity = z.infer<typeof identity>;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const key = z.array(z.string().min(1)).min(1);
const uint = z.int().nonnegative();
const part = z.strictObject({
  ordinal: uint,
  bytes: z.int().positive().max(partLimit),
  sha256: digest,
  encoding: z.literal('ndjson'),
});
const chunk = part.extend({
  encoding: z.literal('bin'),
  kind,
  key,
  index: uint,
  total: uint,
  offset: uint,
  recordBytes: uint.max(recordLimit),
  recordSha256: digest,
  last: z.boolean(),
});
const keyId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const schema = z.strictObject({
  format: z.literal('mastra.knowledge'),
  major: z.literal(1),
  minor: z.literal(0),
  required: z.tuple([]),
  schemaVersion: z.literal(1),
  archiveId: z.uuid(),
  snapshotId: z.uuid(),
  capturedAt: z.iso.datetime(),
  identity,
  keyId,
  counts: z.record(kind, uint),
  omissions: z.record(z.enum(['withdrawn', 'deleted', 'dependent']), uint),
  parts: z.array(z.discriminatedUnion('encoding', [part, chunk])),
});
export type KnowledgeArchiveManifest = z.infer<typeof schema>;
export type Family = (typeof families)[number];
export interface Row {
  kind: Family;
  key: string[];
  data: unknown;
}
// Detached JSON envelope. The key id is ASCII, not a path or a key discovery URL.
const envelope = z.strictObject({
  alg: z.literal('Ed25519'),
  keyId,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export interface KnowledgeArchiveReceipt {
  manifest: Uint8Array;
  signature: z.infer<typeof envelope>;
}
export interface KnowledgeArchiveTrust {
  keyId: string;
  publicKey: KeyObject;
  identity: KnowledgeArchiveIdentity;
  read(ordinal: number): Promise<Uint8Array>;
}
export function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Knowledge archive refused: invalid or unavailable evidence');
}
export function sha(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
// RFC 8785: ECMAScript primitive serialization, UTF-16 property order. Do not
// rebuild a JS object: numeric keys would be reordered by JSON.stringify.
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v !== null && typeof v === 'object')
    return (
      '{' +
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => canonical(k) + ':' + canonical(x))
        .join(',') +
      '}'
    );
  if (typeof v === 'string') check(!/[\uD800-\uDFFF]/u.test(v));
  if (typeof v === 'number') check(Number.isFinite(v));
  return JSON.stringify(v);
}
export function sameIdentity(a: KnowledgeArchiveIdentity, b: KnowledgeArchiveIdentity) {
  check(identity.safeParse(a).success && identity.safeParse(b).success && canonical(a) === canonical(b));
}
export function compare(a: Pick<Row, 'kind' | 'key'>, b: Pick<Row, 'kind' | 'key'>) {
  const order = families.indexOf(a.kind) - families.indexOf(b.kind);
  if (order) return order;
  for (let i = 0; i < Math.min(a.key.length, b.key.length); i++) {
    const d = Buffer.compare(Buffer.from(a.key[i]!), Buffer.from(b.key[i]!));
    if (d) return d;
  }
  return a.key.length - b.key.length;
}
export interface Encoded extends Pick<Row, 'kind' | 'key'> {
  bytes: Buffer;
}
export function frame(
  rows: Encoded[],
  metadata: Pick<KnowledgeArchiveManifest, 'identity' | 'capturedAt' | 'keyId' | 'omissions'>,
  privateKey: KeyObject,
) {
  check(privateKey.type === 'private' && privateKey.asymmetricKeyType === 'ed25519');
  const parts: KnowledgeArchiveManifest['parts'] = [],
    payloads: Buffer[] = [];
  const counts = Object.fromEntries(families.map(k => [k, 0])) as KnowledgeArchiveManifest['counts'];
  const ends: Pick<Row, 'kind' | 'key'>[] = [];
  let last: Encoded | undefined;
  let pending: Buffer[] = [],
    size = 0;
  function flush() {
    if (!size) return;
    const bytes = Buffer.concat(pending);
    parts.push({ ordinal: parts.length, encoding: 'ndjson', bytes: size, sha256: sha(bytes) });
    payloads.push(bytes);
    check(last);
    ends.push({ kind: last.kind, key: last.key });
    pending = [];
    size = 0;
  }
  rows.sort(compare);
  for (const [i, row] of rows.entries()) {
    check(!i || compare(rows[i - 1]!, row) < 0);
    counts[row.kind]++;
    const data = row.bytes;
    check(data.length <= recordLimit);
    if (size + data.length > partLimit) flush();
    if (data.length <= partLimit) {
      last = row;
      pending.push(data);
      size += data.length;
      continue;
    }
    const total = Math.ceil(data.length / partLimit),
      recordSha256 = sha(data);
    for (let index = 0; index < total; index++) {
      const offset = index * partLimit,
        bytes = data.subarray(offset, offset + partLimit);
      parts.push({
        ordinal: parts.length,
        encoding: 'bin',
        bytes: bytes.length,
        sha256: sha(bytes),
        kind: row.kind,
        key: row.key,
        index,
        total,
        offset,
        recordBytes: data.length,
        recordSha256,
        last: index === total - 1,
      });
      ends.push({ kind: row.kind, key: row.key });
      payloads.push(bytes);
    }
  }
  flush();
  const parsed = schema.parse({
    ...metadata,
    format: 'mastra.knowledge',
    major: 1,
    minor: 0,
    required: [],
    schemaVersion: 1,
    archiveId: randomUUID(),
    snapshotId: randomUUID(),
    counts,
    parts,
  });
  const manifest = Buffer.from(canonical(parsed));
  check(manifest.length <= manifestLimit);
  const receipt: KnowledgeArchiveReceipt = {
    manifest,
    signature: {
      alg: 'Ed25519',
      keyId: parsed.keyId,
      signature: sign(null, manifest, privateKey).toString('base64url'),
    },
  };
  return { receipt, payloads, parsed, ends };
}

/** Authenticate the original bytes against a separately provisioned public key before reading any part. */
export async function verifyKnowledgeArchive(
  receipt: KnowledgeArchiveReceipt,
  trust: KnowledgeArchiveTrust,
): Promise<KnowledgeArchiveManifest> {
  return (await readVerifiedArchive(receipt, trust)).manifest;
}
export async function readVerifiedArchive(receipt: KnowledgeArchiveReceipt, trust: KnowledgeArchiveTrust) {
  check(receipt.manifest.byteLength <= manifestLimit);
  receipt = { manifest: Buffer.from(receipt.manifest), signature: structuredClone(receipt.signature) };
  const rows: Row[] = [];
  check(
    receipt.manifest.byteLength <= manifestLimit &&
      trust.publicKey.type === 'public' &&
      trust.publicKey.asymmetricKeyType === 'ed25519',
  );
  const sig = envelope.parse(receipt.signature),
    signature = Buffer.from(sig.signature, 'base64url');
  check(
    sig.keyId === trust.keyId &&
      signature.toString('base64url') === sig.signature &&
      verify(null, receipt.manifest, trust.publicKey, signature),
  );
  const manifest = schema.parse(JSON.parse(Buffer.from(receipt.manifest).toString()));
  check(sig.keyId === manifest.keyId && Buffer.from(canonical(manifest)).equals(receipt.manifest));
  sameIdentity(manifest.identity, trust.identity);
  check(
    manifest.parts.reduce((n, p) => n + p.bytes, 0) <= 128 * 1024 * 1024 &&
      Object.values(manifest.counts).reduce((a, b) => a + b, 0) <= 100000,
  );
  const counts = { ...manifest.counts };
  let previous: Pick<Row, 'key' | 'kind'> | undefined;
  function record(line: string) {
    const row = z.strictObject({ kind, key, data: z.record(z.string(), z.unknown()) }).parse(JSON.parse(line));
    check(!previous || compare(previous, row) < 0);
    previous = { kind: row.kind, key: row.key };
    check(JSON.stringify(row) === line && counts[row.kind] > 0);
    rows.push(row);
    counts[row.kind]--;
    return row;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let slices: Buffer[] = [],
    offset = 0;
  for (const [i, p] of manifest.parts.entries()) {
    check(i === p.ordinal);
    const part = await trust.read(i);
    check(part.byteLength === p.bytes);
    const data = Buffer.from(part);
    check(data.length === p.bytes && sha(data) === p.sha256);
    if (p.encoding === 'ndjson') {
      check(!offset && data.at(-1) === 10);
      for (const line of decoder.decode(data).slice(0, -1).split('\n')) record(line);
      continue;
    }
    const first = manifest.parts[i - slices.length];
    check(
      first?.encoding === 'bin' &&
        compare(first, p) === 0 &&
        first.recordSha256 === p.recordSha256 &&
        first.recordBytes === p.recordBytes &&
        first.total === p.total,
    );
    check(
      p.offset === offset &&
        p.index === slices.length &&
        p.total === Math.ceil(p.recordBytes / partLimit) &&
        p.total > 1 &&
        p.last === (p.index === p.total - 1) &&
        p.bytes === Math.min(partLimit, p.recordBytes - offset),
    );
    slices.push(data);
    offset += data.length;
    if (p.last) {
      const full = Buffer.concat(slices);
      check(full.length === p.recordBytes && full.at(-1) === 10 && sha(full) === p.recordSha256);
      check(compare(record(decoder.decode(full).slice(0, -1)), p) === 0);
      slices = [];
      offset = 0;
    }
  }
  check(!offset && Object.values(counts).every(n => n === 0));
  return { manifest, rows };
}
