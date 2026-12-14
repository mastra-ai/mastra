import { PlatformApiError } from '@mastra/platform-workspace';
import type { PlatformClient } from '@mastra/platform-workspace';
import { z } from 'zod';
import type { PlatformFilesystemRecord, PlatformFilesystems } from '../provisioning/index';

/** Bytes a file preview reads when `maxBytes` isn't given. */
export const FILE_PREVIEW_DEFAULT_BYTES = 64 * 1024;
/** The most bytes a file preview reads. */
export const FILE_PREVIEW_MAX_BYTES = 256 * 1024;
const DEFAULT_PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 30_000;

export interface FilesystemEntry {
  name: string;
  /** Absolute path in the file system, `/`-separated. Directories end with `/`. */
  path: string;
  type: 'directory' | 'file';
  /** Bytes, for files. */
  size?: number;
  modifiedAt?: string;
}

export interface FilesystemDirectoryPage {
  path: string;
  entries: FilesystemEntry[];
  /** More entries exist after this page. */
  hasMore: boolean;
  /** Pass as `cursor` for the next page. `null` on the last page. */
  nextCursor: string | null;
}

export interface ListFilesystemDirectoryOptions {
  /** Directory to list. Defaults to the root, `/`. */
  path?: string;
  /** `nextCursor` from the previous page. */
  cursor?: string;
  /** Entries per page, 1 to 1000. Defaults to 100. */
  limit?: number;
  signal?: AbortSignal;
}

export interface ReadFilePreviewOptions {
  path: string;
  /** Bytes to read, 1 to 262144 (256 KiB). Defaults to 65536 (64 KiB). */
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface FilePreview {
  path: string;
  /** `binary` previews carry no `text`. */
  kind: 'text' | 'binary' | 'empty';
  /** The previewed text. When `truncated`, it ends on a whole character. */
  text?: string;
  /** Bytes the preview holds: at most `maxBytes`, fewer when it ends before a cut-off character. */
  bytesRead: number;
  /** The file's size in bytes, when the service reported it. */
  size: number | null;
  /** The file is longer than the preview. */
  truncated: boolean;
  contentType: string | null;
}

const pathSchema = z
  .string()
  .max(1024)
  .refine(path => !/[\u0000-\u001f\u007f]/.test(path), 'must not contain control characters')
  .refine(
    path => path.split('/').every(segment => segment !== '.' && segment !== '..'),
    'must not contain . or .. segments',
  );

const listSchema = z.object({
  path: pathSchema.optional(),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

const previewSchema = z.object({
  path: pathSchema.refine(path => !path.endsWith('/') && segments(path).length > 0, 'must name a file'),
  maxBytes: z.number().int().min(1).max(FILE_PREVIEW_MAX_BYTES).optional(),
});

// The workspace proxy's list response (servers/workspace-proxy `handleList`).
const listResponseSchema = z.object({
  contents: z
    .array(z.object({ key: z.string(), size: z.number().optional(), lastModified: z.string().optional() }))
    .optional(),
  commonPrefixes: z.array(z.string()).optional(),
  isTruncated: z.boolean().optional(),
  nextContinuationToken: z.string().nullable().optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new TypeError(`Invalid ${what}: ${issue?.path.join('.') || 'input'} ${issue?.message ?? ''}`.trim());
  }
  return result.data;
}

function segments(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

/** A signal that aborts with the caller's, after a timeout, or when `abort()` is called. */
function requestSignal(signal: AbortSignal | undefined) {
  const controller = new AbortController();
  const signals = [controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
  if (signal) signals.push(signal);
  return { signal: AbortSignal.any(signals), abort: () => controller.abort() };
}

/** The length of `bytes` without a multi-byte character cut off at its end. */
function wholeCharacters(bytes: Uint8Array): number {
  let start = bytes.length - 1;
  while (start >= 0 && bytes.length - start < 4 && (bytes[start]! & 0xc0) === 0x80) start--;
  if (start < 0) return bytes.length;
  const lead = bytes[start]!;
  const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return start + width > bytes.length ? start : bytes.length;
}

function totalSize(response: Response): number | null {
  const range = response.headers.get('content-range')?.match(/\/(\d+)$/);
  if (range) return Number(range[1]);
  const length = response.headers.get('content-length');
  return response.status === 200 && length && /^\d+$/.test(length) ? Number(length) : null;
}

/**
 * Read-only access to one ready project file system: list a directory a page at a time and
 * preview the start of a file without downloading the rest. Get one from
 * `project.inspectFilesystem(filesystemId)`.
 */
export class PlatformFilesystemInspector {
  readonly record: PlatformFilesystemRecord;
  readonly #client: PlatformClient;
  readonly #bucket: string;

  /** @internal Use `project.inspectFilesystem`. */
  constructor(client: PlatformClient, record: PlatformFilesystemRecord & { bucketName: string }) {
    this.record = record;
    this.#client = client;
    this.#bucket = record.bucketName;
  }

  /** One page of a directory's entries: its subdirectories first, then its files. */
  async listDirectory(options: ListFilesystemDirectoryOptions = {}): Promise<FilesystemDirectoryPage> {
    const { signal: callerSignal, ...input } = options;
    const { path = '/', cursor, limit = DEFAULT_PAGE_SIZE } = parse(listSchema, input, 'directory listing');
    const dir = segments(path);
    const prefix = dir.length ? `${dir.join('/')}/` : '';
    const request = requestSignal(callerSignal);
    try {
      const response = await this.#client.request(`/fs/${encodeURIComponent(this.#bucket)}/`, {
        query: { delimiter: '/', prefix: prefix || undefined, 'continuation-token': cursor, 'max-keys': limit },
        signal: request.signal,
        redirect: 'error',
      });
      const body = parse(listResponseSchema, await response.json(), 'directory listing response');
      const directories = (body.commonPrefixes ?? [])
        .filter(key => key.startsWith(prefix) && key.length > prefix.length)
        .map(key => {
          const name = key.slice(prefix.length).replace(/\/$/, '');
          return { name, path: `/${prefix}${name}/`, type: 'directory' as const };
        });
      const files = (body.contents ?? [])
        // A key ending in `/` is a folder marker, not a file.
        .filter(object => object.key.startsWith(prefix) && !object.key.endsWith('/'))
        .map(object => ({
          name: object.key.slice(prefix.length),
          path: `/${object.key}`,
          type: 'file' as const,
          ...(object.size !== undefined ? { size: object.size } : {}),
          ...(object.lastModified ? { modifiedAt: object.lastModified } : {}),
        }));
      const hasMore = body.isTruncated === true;
      return {
        path: `/${prefix}`,
        entries: [...directories, ...files],
        hasMore,
        nextCursor: hasMore ? (body.nextContinuationToken ?? null) : null,
      };
    } finally {
      request.abort();
    }
  }

  /**
   * The start of a file: at most `maxBytes` of it, read by range and cut off there even when the
   * service sends more. Text that isn't valid UTF-8, or contains NUL bytes, is reported as binary.
   */
  async readPreview(options: ReadFilePreviewOptions): Promise<FilePreview> {
    const { signal: callerSignal, ...input } = options;
    const { path, maxBytes = FILE_PREVIEW_DEFAULT_BYTES } = parse(previewSchema, input, 'file preview');
    const key = segments(path).join('/');
    const request = requestSignal(callerSignal);
    try {
      let response: Response;
      try {
        response = await this.#client.request(`/fs/${encodeURIComponent(this.#bucket)}/${encodeKey(key)}`, {
          // One byte more than the preview, to tell whether the file goes on.
          headers: { range: `bytes=0-${maxBytes}` },
          signal: request.signal,
          redirect: 'error',
        });
      } catch (error) {
        // A range starting at byte 0 is unsatisfiable only for an empty file.
        if (error instanceof PlatformApiError && error.status === 416) {
          return { path: `/${key}`, kind: 'empty', bytesRead: 0, size: 0, truncated: false, contentType: null };
        }
        throw error;
      }
      const contentType = response.headers.get('content-type');
      const size = totalSize(response);
      const limit = maxBytes + 1;
      const buffer = new Uint8Array(limit);
      let received = 0;
      const reader = response.body?.getReader();
      if (reader) {
        while (received < limit) {
          const { done, value } = await reader.read();
          if (done) break;
          const take = Math.min(value.byteLength, limit - received);
          buffer.set(value.subarray(0, take), received);
          received += take;
        }
        // Stop the transfer: a server that ignores the range would otherwise keep sending.
        await reader.cancel().catch(() => {});
      }
      const truncated = received > maxBytes || (size !== null && size > maxBytes);
      let bytes = buffer.subarray(0, Math.min(received, maxBytes));
      if (!bytes.length) {
        return { path: `/${key}`, kind: 'empty', bytesRead: 0, size: size ?? 0, truncated: false, contentType };
      }
      if (truncated) bytes = bytes.subarray(0, wholeCharacters(bytes));
      let text: string | undefined;
      if (!bytes.includes(0)) {
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          text = undefined;
        }
      }
      return {
        path: `/${key}`,
        kind: text === undefined ? 'binary' : 'text',
        ...(text !== undefined ? { text } : {}),
        bytesRead: bytes.length,
        size,
        truncated,
        contentType,
      };
    } finally {
      request.abort();
    }
  }
}

/** @internal Resolves a project's file system and checks it belongs to the project and is ready. */
export async function inspectFilesystem(
  filesystems: PlatformFilesystems,
  projectId: string,
  client: PlatformClient,
  filesystemId: string,
): Promise<PlatformFilesystemInspector> {
  const record = await filesystems.get(filesystemId);
  if (record.id !== filesystemId || record.platformProjectId !== projectId) {
    throw new Error(`File system ${filesystemId} does not belong to project ${projectId}`);
  }
  if (record.status !== 'ready' || !record.bucketName) {
    throw new Error(`File system ${filesystemId} is ${record.status}${record.error ? `: ${record.error}` : ''}`);
  }
  return new PlatformFilesystemInspector(client, { ...record, bucketName: record.bucketName });
}
