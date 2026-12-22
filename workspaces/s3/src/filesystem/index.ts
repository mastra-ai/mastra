import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  HeadObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';

import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@aws-sdk/types';

import type {
  FileContent,
  FileStat,
  FileEntry,
  ReadOptions,
  WriteOptions,
  ListOptions,
  RemoveOptions,
  CopyOptions,
  FilesystemMountConfig,
  FilesystemIcon,
  FilesystemInfo,
  ProviderStatus,
  MastraFilesystemOptions,
} from '@mastra/core/workspace';
import { MastraFilesystem, FileNotFoundError, FileExistsError } from '@mastra/core/workspace';

/**
 * Owner of the files inside a FUSE mount, as numeric uid/gid.
 *
 * Set this when commands run as a different OS user than the one the sandbox
 * mounts as, so that user can read and write the mounted files.
 */
export interface MountOwner {
  uid: number;
  gid: number;
}

/**
 * S3 mount configuration.
 * Returned by S3Filesystem.getMountConfig() for FUSE mounting in sandboxes.
 */
export interface S3MountConfig extends FilesystemMountConfig {
  type: 's3';
  /** S3 bucket name */
  bucket: string;
  /** AWS region (use 'auto' for R2) */
  region?: string;
  /** Optional endpoint for S3-compatible storage (MinIO, R2, etc.) */
  endpoint?: string;
  /** AWS access key ID */
  accessKeyId?: string;
  /** AWS secret access key */
  secretAccessKey?: string;
  /** AWS session token for temporary credentials (SSO, AssumeRole, container credentials, etc.) */
  sessionToken?: string;
  /**
   * Optional prefix (subdirectory) to mount instead of the entire bucket.
   * Uses s3fs `bucket:/prefix` syntax to scope the mount to a specific path.
   * Leading/trailing slashes are normalized automatically.
   */
  prefix?: string;
  /** Mount as read-only */
  readOnly?: boolean;
  /**
   * Owner of the files inside the mount, as numeric uid/gid.
   * When unset, the sandbox probes the default user's uid/gid.
   */
  owner?: MountOwner;
}

/**
 * Common MIME types by file extension.
 */
const MIME_TYPES: Record<string, string> = {
  // Text
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.xml': 'text/xml',
  // Code
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.json': 'application/json',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.py': 'text/x-python',
  '.rb': 'text/x-ruby',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  // Documents
  '.pdf': 'application/pdf',
  // Archives
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
};

/**
 * Get MIME type from file path extension.
 */
function getMimeType(path: string): string {
  const ext = path.toLowerCase().match(/\.[^.]+$/)?.[0];
  return ext ? (MIME_TYPES[ext] ?? 'application/octet-stream') : 'application/octet-stream';
}

/** Check if an error is a "not found" error from the S3 SDK. */
function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('name' in error)) return false;
  const name = (error as { name: string }).name;
  return name === 'NotFound' || name === 'NoSuchKey' || name === '404';
}

/** Check if an error is an access denied error from the S3 SDK. */
function isAccessDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err.name === 'AccessDenied' || err.$metadata?.httpStatusCode === 403;
}

/**
 * S3 filesystem provider configuration.
 */
export interface S3FilesystemOptions extends MastraFilesystemOptions {
  /** Unique identifier for this filesystem instance */
  id?: string;
  /** S3 bucket name */
  bucket: string;
  /** Human-friendly display name for the UI */
  displayName?: string;
  /** Icon identifier for the UI (defaults to 's3') */
  icon?: FilesystemIcon;
  /** Description shown in tooltips */
  description?: string;
  /** AWS region (use 'auto' for R2) */
  region: string;
  /**
   * AWS credentials or credential provider function.
   * Accepts static credentials or a provider that auto-refreshes
   * (e.g. fromNodeProviderChain() from @aws-sdk/credential-providers).
   * When set, takes precedence over accessKeyId/secretAccessKey/sessionToken.
   * When ALL credential options are omitted, the SDK default credential
   * provider chain is used (env vars, ~/.aws, IMDS, ECS container credentials).
   */
  credentials?: AwsCredentialIdentity | AwsCredentialIdentityProvider;
  /**
   * AWS access key ID.
   * Optional - omit to use the SDK default credential provider chain.
   */
  accessKeyId?: string;
  /**
   * AWS secret access key.
   * Optional - omit to use the SDK default credential provider chain.
   */
  secretAccessKey?: string;
  /**
   * AWS session token for temporary credentials.
   * Required when using SSO, AssumeRole, container credentials, or any other
   * temporary credential provider.
   */
  sessionToken?: string;
  /**
   * Custom endpoint URL for S3-compatible storage.
   * Examples:
   * - Cloudflare R2: 'https://{accountId}.r2.cloudflarestorage.com'
   * - MinIO: 'http://localhost:9000'
   * - DigitalOcean Spaces: 'https://{region}.digitaloceanspaces.com'
   * - Neon Object Storage: 'https://{branchId}.storage.{cell}.{region}.aws.neon.tech'
   */
  endpoint?: string;
  /** Force path-style URLs (required for some S3-compatible services) */
  forcePathStyle?: boolean;
  /** Optional prefix for all keys (acts like a subdirectory) */
  prefix?: string;
  /** Mount as read-only (blocks write operations, mounts read-only in sandboxes) */
  readOnly?: boolean;
  /**
   * Owner of the files inside the FUSE mount, as numeric uid/gid.
   * Use this when sandbox commands run as a different OS user than the one
   * performing the mount, so that user can read and write the mounted files.
   * When unset, the sandbox probes the default user's uid/gid.
   */
  owner?: MountOwner;
}

/**
 * S3 filesystem implementation.
 *
 * Stores files in an S3 bucket or S3-compatible storage service.
 * Supports mounting into E2B sandboxes via s3fs-fuse.
 *
 * @example AWS S3
 * ```typescript
 * import { S3Filesystem } from '@mastra/s3';
 *
 * const fs = new S3Filesystem({
 *   bucket: 'my-bucket',
 *   region: 'us-east-1',
 *   accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
 *   secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
 * });
 * ```
 *
 * @example Cloudflare R2
 * ```typescript
 * import { S3Filesystem } from '@mastra/s3';
 *
 * const fs = new S3Filesystem({
 *   bucket: 'my-bucket',
 *   region: 'auto',
 *   accessKeyId: process.env.R2_ACCESS_KEY_ID!,
 *   secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
 *   endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
 * });
 * ```
 *
 * @example Neon Object Storage
 * ```typescript
 * import { S3Filesystem } from '@mastra/s3';
 *
 * // Values come from `neon env pull` (branch-scoped credentials)
 * const fs = new S3Filesystem({
 *   bucket: 'my-bucket',
 *   region: process.env.AWS_REGION!,
 *   accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
 *   secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
 *   endpoint: process.env.AWS_ENDPOINT_URL_S3!,
 * });
 * ```
 *
 * @example MinIO (local)
 * ```typescript
 * import { S3Filesystem } from '@mastra/s3';
 *
 * const fs = new S3Filesystem({
 *   bucket: 'my-bucket',
 *   region: 'us-east-1',
 *   accessKeyId: 'minioadmin',
 *   secretAccessKey: 'minioadmin',
 *   endpoint: 'http://localhost:9000',
 *   forcePathStyle: true,
 * });
 * ```
 */

/** Trim leading and trailing slashes without regex (avoids polynomial regex on user input). */
function trimSlashes(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === '/') start++;
  while (end > start && s[end - 1] === '/') end--;
  return s.slice(start, end);
}

export class S3Filesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'S3Filesystem';
  readonly provider = 's3';
  readonly readOnly?: boolean;
  readonly owner?: MountOwner;

  status: ProviderStatus = 'pending';

  // Display metadata for UI
  readonly displayName?: string;
  readonly icon: FilesystemIcon = 's3';
  readonly description?: string;

  private readonly bucket: string;
  private readonly region: string;
  private readonly credentials?: AwsCredentialIdentity | AwsCredentialIdentityProvider;
  private readonly accessKeyId?: string;
  private readonly secretAccessKey?: string;
  private readonly sessionToken?: string;
  private readonly endpoint?: string;
  private readonly forcePathStyle: boolean;
  private readonly prefix: string;

  private _client: S3Client | null = null;

  constructor(options: S3FilesystemOptions) {
    super({ ...options, name: 'S3Filesystem' });
    this.id = options.id ?? `s3-fs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.bucket = options.bucket;
    this.region = options.region;
    this.credentials = options.credentials;
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.sessionToken = options.sessionToken;
    this.endpoint = options.endpoint;
    this.forcePathStyle = options.forcePathStyle ?? !!options.endpoint; // Default true for custom endpoints
    // Trim leading/trailing slashes from prefix using iterative approach (avoids polynomial regex)
    const trimmedPrefix = options.prefix ? trimSlashes(options.prefix) : '';
    this.prefix = trimmedPrefix ? trimmedPrefix + '/' : '';

    // Display metadata - detect icon first, then derive displayName from it
    this.icon = options.icon ?? this.detectIconFromEndpoint(options.endpoint);
    this.displayName = options.displayName ?? this.getDefaultDisplayName(this.icon);
    this.description = options.description;
    this.readOnly = options.readOnly;
    this.owner = options.owner;
  }

  /**
   * Get the underlying S3Client instance for direct access to AWS S3 APIs.
   *
   * Use this when you need to access S3 features not exposed through the
   * WorkspaceFilesystem interface (e.g., presigned URLs, multipart uploads,
   * custom S3 operations, etc.).
   *
   * @example Generate a presigned URL
   * ```typescript
   * import { GetObjectCommand } from '@aws-sdk/client-s3';
   * import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
   *
   * const s3Client = fs.client;
   * const url = await getSignedUrl(s3Client, new GetObjectCommand({
   *   Bucket: 'my-bucket',
   *   Key: 'my-file.txt',
   * }));
   * ```
   */
  get client(): S3Client {
    return this.getClient();
  }

  /**
   * Get mount configuration for E2B sandbox.
   * Returns S3-compatible config that works with s3fs-fuse.
   *
   * Only static `accessKeyId`/`secretAccessKey`/`sessionToken` are included in the
   * returned config. If credentials are provided only via the `credentials` option
   * (provider function), the returned config will have no credentials because FUSE
   * mounts cannot call a provider function. Use static credentials for sandbox
   * mount compatibility.
   */
  getMountConfig(): S3MountConfig {
    const config: S3MountConfig = {
      type: 's3',
      bucket: this.bucket,
      region: this.region,
      endpoint: this.endpoint,
    };

    if (this.accessKeyId && this.secretAccessKey) {
      config.accessKeyId = this.accessKeyId;
      config.secretAccessKey = this.secretAccessKey;
      if (this.sessionToken) {
        config.sessionToken = this.sessionToken;
      }
    }

    if (this.prefix) {
      config.prefix = this.prefix;
    }

    if (this.readOnly) {
      config.readOnly = true;
    }

    if (this.owner) {
      // Copy the ids: the mount marker hashes this config, so a caller that mutates
      // the object it passed in must not change the ownership that was mounted.
      // Reading the fields also keeps an accessor-backed owner, which a spread would drop.
      config.owner = { uid: this.owner.uid, gid: this.owner.gid };
    }

    return config;
  }

  /**
   * Get filesystem info for status reporting.
   */
  getInfo(): FilesystemInfo<{
    bucket: string;
    region: string;
    endpoint?: string;
    prefix?: string;
  }> {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      error: this.error,
      readOnly: this.readOnly,
      icon: this.icon,
      metadata: {
        bucket: this.bucket,
        region: this.region,
        ...(this.endpoint && { endpoint: this.endpoint }),
        ...(this.prefix && { prefix: this.prefix }),
      },
    };
  }

  /**
   * Handle an error, checking for access denied and updating status accordingly.
   * Returns the error for re-throwing.
   */
  private handleError(error: unknown): unknown {
    if (isAccessDeniedError(error)) {
      this.status = 'error';
      this.error = 'Access denied - check credentials and bucket permissions';
    }
    return error;
  }

  /**
   * Get instructions describing this S3 filesystem.
   * Used by agents to understand storage semantics.
   */
  getInstructions(): string {
    const providerName = this.displayName || 'S3';
    const access = this.readOnly ? 'Read-only' : 'Persistent';
    return `${providerName} storage in bucket "${this.bucket}". ${access} storage - files are retained across sessions.`;
  }

  /**
   * Detect the appropriate icon based on the S3 endpoint.
   */
  private detectIconFromEndpoint(endpoint?: string): FilesystemIcon {
    if (!endpoint) {
      // No custom endpoint = AWS S3
      return 'aws-s3';
    }

    // Parse hostname from endpoint URL for secure matching
    let hostname: string;
    try {
      const url = new URL(endpoint);
      hostname = url.hostname.toLowerCase();
    } catch {
      // If URL parsing fails, use the endpoint as-is (lowercased)
      hostname = endpoint.toLowerCase();
    }

    // Check hostname suffix for known providers (use dot-prefix or exact match to prevent subdomain spoofing)
    if (
      hostname === 'r2.cloudflarestorage.com' ||
      hostname.endsWith('.r2.cloudflarestorage.com') ||
      hostname.endsWith('.cloudflare.com')
    ) {
      return 'r2';
    }

    if (
      hostname === 'storage.googleapis.com' ||
      hostname.endsWith('.storage.googleapis.com') ||
      hostname.endsWith('.googleapis.com')
    ) {
      return 'gcs';
    }

    if (
      hostname === 'blob.core.windows.net' ||
      hostname.endsWith('.blob.core.windows.net') ||
      hostname.endsWith('.azure.com')
    ) {
      return 'azure';
    }

    if (hostname.endsWith('.neon.tech') && hostname.includes('.storage.')) {
      return 'neon';
    }

    if (hostname.includes('minio')) {
      return 'minio';
    }

    // Generic S3-compatible (DigitalOcean Spaces, etc.)
    return 's3';
  }

  /**
   * Get a user-friendly display name based on the icon/provider.
   */
  private getDefaultDisplayName(icon: FilesystemIcon): string | undefined {
    switch (icon) {
      case 'aws-s3':
        return 'AWS S3';
      case 'r2':
      case 'cloudflare':
      case 'cloudflare-r2':
        return 'Cloudflare R2';
      case 'gcs':
      case 'google-cloud':
      case 'google-cloud-storage':
        return 'Google Cloud Storage';
      case 'azure':
      case 'azure-blob':
        return 'Azure Blob';
      case 'minio':
        return 'MinIO';
      case 'neon':
        return 'Neon Object Storage';
      case 's3':
        return 'S3';
      default:
        // Unknown icon - don't assume a display name
        return undefined;
    }
  }

  private getClient(): S3Client {
    if (this._client) return this._client;

    const hasStaticCredentials = this.accessKeyId && this.secretAccessKey;

    let credentials: AwsCredentialIdentity | AwsCredentialIdentityProvider | undefined;
    if (this.credentials) {
      credentials = this.credentials;
    } else if (hasStaticCredentials) {
      credentials = {
        accessKeyId: this.accessKeyId!,
        secretAccessKey: this.secretAccessKey!,
        ...(this.sessionToken && { sessionToken: this.sessionToken }),
      };
    }
    // When credentials is undefined, SDK uses its default provider chain

    this._client = new S3Client({
      region: this.region,
      ...(credentials !== undefined && { credentials }),
      endpoint: this.endpoint,
      forcePathStyle: this.forcePathStyle,
    });

    return this._client;
  }

  /**
   * Ensure the filesystem is initialized and return the S3 client.
   * Uses base class ensureReady() for status management, then returns client.
   */
  private async getReadyClient(): Promise<S3Client> {
    await this.ensureReady();
    return this.getClient();
  }

  private toKey(path: string): string {
    // Remove leading slashes, then resolve "." and "./" to empty string (root)
    const cleanPath = path.replace(/^\/+/, '').replace(/^\.(?:\/|$)/, '');
    return this.prefix + cleanPath;
  }

  // ---------------------------------------------------------------------------
  // File Operations
  // ---------------------------------------------------------------------------

  async readFile(path: string, options?: ReadOptions): Promise<string | Buffer> {
    // A trailing slash means a directory: never return the empty body of a directory marker
    if (path.endsWith('/')) {
      throw new FileNotFoundError(path);
    }

    const client = await this.getReadyClient();

    try {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.toKey(path),
        }),
      );

      const body = await response.Body?.transformToByteArray();
      if (!body) throw new FileNotFoundError(path);

      const buffer = Buffer.from(body);
      if (options?.encoding) {
        return buffer.toString(options.encoding);
      }
      return buffer;
    } catch (error: unknown) {
      if (isNotFoundError(error)) {
        throw new FileNotFoundError(path);
      }
      throw this.handleError(error);
    }
  }

  async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    const client = await this.getReadyClient();

    if (options?.overwrite === false && (await this.exists(path))) {
      throw new FileExistsError(path);
    }

    const body = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content);
    const contentType = getMimeType(path);

    await client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.toKey(path),
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async appendFile(path: string, content: FileContent): Promise<void> {
    // S3 doesn't support append, so read + write
    let existing = '';
    try {
      existing = (await this.readFile(path, { encoding: 'utf-8' })) as string;
    } catch (error) {
      if (error instanceof FileNotFoundError) {
        // File doesn't exist, start fresh
      } else {
        throw error;
      }
    }

    const appendContent = typeof content === 'string' ? content : Buffer.from(content).toString('utf-8');
    await this.writeFile(path, existing + appendContent);
  }

  async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    // Check if this is a directory - if so, use rmdir instead
    const isDir = await this.isDirectory(path);
    if (isDir) {
      await this.rmdir(path, { recursive: true, force: options?.force });
      return;
    }

    await this.deleteObject(path, options);
  }

  /** Deletes the object at this exact key, leaving any keys nested under it. */
  private async deleteObject(path: string, options?: RemoveOptions): Promise<void> {
    const client = await this.getReadyClient();

    try {
      await client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: this.toKey(path),
        }),
      );
    } catch (error: unknown) {
      if (options?.force) return;
      if (isNotFoundError(error)) {
        throw new FileNotFoundError(path);
      }
      throw this.handleError(error);
    }
  }

  async copyFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    // A trailing slash means a directory: never copy a directory marker as a file
    if (src.endsWith('/')) {
      throw new FileNotFoundError(src);
    }

    const client = await this.getReadyClient();

    if (options?.overwrite === false && (await this.exists(dest))) {
      throw new FileExistsError(dest);
    }

    try {
      await client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          CopySource: `${this.bucket}/${encodeURIComponent(this.toKey(src)).replace(/%2F/g, '/')}`,
          Key: this.toKey(dest),
        }),
      );
    } catch (error: unknown) {
      if (isNotFoundError(error)) {
        throw new FileNotFoundError(src);
      }
      throw this.handleError(error);
    }
  }

  async moveFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    if (this.toKey(src) === this.toKey(dest)) {
      throw (await this.exists(src)) ? new FileExistsError(dest) : new FileNotFoundError(src);
    }

    await this.copyFile(src, dest, options);
    await this.deleteObject(src, { force: true });
  }

  // ---------------------------------------------------------------------------
  // Directory Operations
  // ---------------------------------------------------------------------------

  async mkdir(path: string, _options?: { recursive?: boolean }): Promise<void> {
    // S3 doesn't have real directories - they're just key prefixes.
    // Write a zero-byte marker object at "<key>/" (the convention the S3 console uses)
    // so an empty directory is visible to readdir(), exists() and stat().
    // Parent directories need no marker of their own: the marker key already
    // matches every parent prefix, so nested paths work without `recursive`.
    const key = trimSlashes(this.toKey(path));
    if (!key || key + '/' === this.prefix) return; // Root always exists

    const client = await this.getReadyClient();

    // A file already occupies this path. A credential that can write but not read
    // cannot probe, so treat a failed probe as "no file there" and let the write below
    // report a real problem.
    try {
      await client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      throw new FileExistsError(path);
    } catch (error: unknown) {
      if (error instanceof FileExistsError) throw error;
    }

    await client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key + '/',
        Body: new Uint8Array(0),
      }),
    );
  }

  async rmdir(path: string, options?: RemoveOptions): Promise<void> {
    if (!options?.recursive) {
      // Check if directory is empty (the directory marker is not listed as an entry)
      const entries = await this.readdir(path);
      if (entries.length > 0) {
        throw new Error(`Directory not empty: ${path}`);
      }
      // Remove the directory marker so the empty directory disappears
      const key = trimSlashes(this.toKey(path));
      if (key && key + '/' !== this.prefix) {
        const client = await this.getReadyClient();
        await client.send(
          new DeleteObjectCommand({
            Bucket: this.bucket,
            Key: key + '/',
          }),
        );
      }
      return;
    }

    // Delete all objects with this prefix
    const client = await this.getReadyClient();

    const prefix = this.toKey(path).replace(/\/$/, '') + '/';

    let continuationToken: string | undefined;
    do {
      const listResponse = await client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      if (listResponse.Contents && listResponse.Contents.length > 0) {
        const deleteResponse = await client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: listResponse.Contents.filter((obj): obj is { Key: string } => !!obj.Key).map(obj => ({
                Key: obj.Key,
              })),
            },
          }),
        );
        if (deleteResponse.Errors && deleteResponse.Errors.length > 0) {
          throw new Error(`Failed to delete ${deleteResponse.Errors.length} object(s) in ${path}`);
        }
      }

      continuationToken = listResponse.NextContinuationToken;
    } while (continuationToken);
  }

  async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    const client = await this.getReadyClient();

    const prefix = this.toKey(path).replace(/\/$/, '');
    const searchPrefix = prefix ? prefix + '/' : '';

    const entries: FileEntry[] = [];
    const seenDirs = new Set<string>();

    let continuationToken: string | undefined;
    do {
      const response = await client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: searchPrefix,
          Delimiter: options?.recursive ? undefined : '/',
          ContinuationToken: continuationToken,
        }),
      );

      // Add files
      if (response.Contents) {
        for (const obj of response.Contents) {
          const key = obj.Key;
          if (!key || key === searchPrefix) continue;

          const relativePath = key.slice(searchPrefix.length);
          if (!relativePath) continue;

          // Skip if this looks like a directory marker
          if (relativePath.endsWith('/')) {
            // A directory is not a file, so an extension filter must exclude it. Only a
            // recursive listing reaches this branch for a nested marker.
            if (options?.recursive && options.extension) continue;
            // A nested marker such as "a/b/" belongs to the directory "a" in a
            // non-recursive listing; only a recursive listing reports the full path.
            const dirName = options?.recursive ? relativePath.slice(0, -1) : relativePath.split('/')[0]!;
            if (!dirName) continue;
            if (!seenDirs.has(dirName)) {
              seenDirs.add(dirName);
              entries.push({ name: dirName, type: 'directory' });
            }
            continue;
          }

          const name = options?.recursive ? relativePath : relativePath.split('/')[0];

          // Skip if name is undefined or empty
          if (!name) continue;

          // Filter by extension if specified
          if (options?.extension) {
            const extensions = Array.isArray(options.extension) ? options.extension : [options.extension];
            if (!extensions.some(ext => name.endsWith(ext))) {
              continue;
            }
          }

          entries.push({
            name,
            type: 'file',
            size: obj.Size,
          });
        }
      }

      // Add directories (common prefixes)
      if (response.CommonPrefixes) {
        for (const prefixObj of response.CommonPrefixes) {
          if (!prefixObj.Prefix) continue;
          const dirName = prefixObj.Prefix.slice(searchPrefix.length).replace(/\/$/, '');
          if (dirName && !seenDirs.has(dirName)) {
            seenDirs.add(dirName);
            entries.push({ name: dirName, type: 'directory' });
          }
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return entries;
  }

  // ---------------------------------------------------------------------------
  // Path Operations
  // ---------------------------------------------------------------------------

  async exists(path: string): Promise<boolean> {
    const key = this.toKey(path);
    if (!key) return true; // Root always exists

    const client = await this.getReadyClient();

    // Check if it's a file
    try {
      await client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      return true;
    } catch (error: unknown) {
      if (!isNotFoundError(error)) throw this.handleError(error);
      // Not a file, check if it's a "directory" (has objects with this prefix)
    }

    // Check if it's a directory prefix
    const response: { Contents?: unknown[] } = await client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: key.replace(/\/$/, '') + '/',
        MaxKeys: 1,
      }),
    );

    return (response.Contents?.length ?? 0) > 0;
  }

  async stat(path: string): Promise<FileStat> {
    // The key never keeps a trailing slash, so a lookup never matches a directory marker
    const key = trimSlashes(this.toKey(path));
    // A trailing slash always means a directory, so never look for a file
    const directoryOnly = path.endsWith('/');

    // Root is always a directory
    if (!key) {
      return {
        name: '',
        path,
        type: 'directory',
        size: 0,
        createdAt: new Date(),
        modifiedAt: new Date(),
      };
    }

    const name = key.split('/').pop() ?? '';

    if (!directoryOnly) {
      const client = await this.getReadyClient();

      try {
        const response: { ContentLength?: number; ContentType?: string; LastModified?: Date } = await client.send(
          new HeadObjectCommand({
            Bucket: this.bucket,
            Key: key,
          }),
        );

        return {
          name,
          path,
          type: 'file',
          size: response.ContentLength ?? 0,
          mimeType: response.ContentType ?? getMimeType(path),
          createdAt: response.LastModified ?? new Date(),
          modifiedAt: response.LastModified ?? new Date(),
        };
      } catch (error: unknown) {
        if (!isNotFoundError(error)) throw this.handleError(error);
      }
    }

    // Check if it's a directory
    const isDir = await this.isDirectory(path);
    if (isDir) {
      return {
        name,
        path,
        type: 'directory',
        size: 0,
        createdAt: new Date(),
        modifiedAt: new Date(),
      };
    }
    throw new FileNotFoundError(path);
  }

  async isFile(path: string): Promise<boolean> {
    // A trailing slash always means a directory
    if (path.endsWith('/')) return false;

    // The key never keeps a trailing slash, so a lookup never matches a directory marker
    const key = trimSlashes(this.toKey(path));
    if (!key) return false; // Root is a directory, not a file

    const client = await this.getReadyClient();

    try {
      await client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      return true;
    } catch (error: unknown) {
      if (!isNotFoundError(error)) throw this.handleError(error);
      return false;
    }
  }

  async isDirectory(path: string): Promise<boolean> {
    const key = this.toKey(path);
    if (!key) return true; // Root is always a directory

    const client = await this.getReadyClient();

    const response: { Contents?: unknown[] } = await client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: key.replace(/\/$/, '') + '/',
        MaxKeys: 1,
      }),
    );

    return (response.Contents?.length ?? 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle (overrides base class protected methods)
  // ---------------------------------------------------------------------------

  /**
   * Initialize the S3 client.
   * Status management is handled by the base class.
   */
  async init(): Promise<void> {
    // Prefix-scoped credentials may not authorize a bucket-wide access check.
    const client = this.getClient();
    try {
      if (this.prefix) {
        await client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.prefix, MaxKeys: 1 }));
      } else {
        await client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      }
    } catch (error) {
      // Extract httpStatusCode if available
      const statusCode = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

      // Create error with status property for proper HTTP response codes
      const createError = (message: string) => {
        const err = new Error(message) as Error & { status?: number };
        if (statusCode) err.status = statusCode;
        return err;
      };

      // Provide better error messages for common S3 errors
      if (isAccessDeniedError(error)) {
        throw createError(`Access denied to bucket "${this.bucket}" - check credentials and permissions`);
      }
      if (isNotFoundError(error)) {
        throw createError(`Bucket "${this.bucket}" not found`);
      }
      const message = error instanceof Error ? error.message : String(error);
      if (statusCode) {
        throw createError(`Failed to access bucket "${this.bucket}" (HTTP ${statusCode}): ${message}`);
      }
      throw error;
    }
  }

  /**
   * Clean up the S3 client.
   * Status management is handled by the base class.
   */
  async destroy(): Promise<void> {
    this._client = null;
  }
}
