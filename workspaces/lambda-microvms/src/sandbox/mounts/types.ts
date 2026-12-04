/**
 * Shared types for mounting Mastra's portable workspace filesystems (S3, GCS, Azure Blob) in the MicroVM with FUSE.
 * Ported from @mastra/e2b's mounts, with the same configs, checks and error messages where they apply. What differs:
 * commands run as root (no sudo), and a FUSE tool missing from the image is reported, never installed at runtime (the
 * image is the owner's, and Amazon Linux has no package for most of them).
 */
import type { VmCommandOptions, VmCommandResult } from '../vm-command';
import type { LambdaMicrovmAzureBlobMountConfig } from './azure';
import type { LambdaMicrovmGCSMountConfig } from './gcs';
import type { LambdaMicrovmS3MountConfig } from './s3';

export const LOG_PREFIX = '[@mastra/lambda-microvms]';

/**
 * Union of mount configs supported by the Lambda MicroVM sandbox.
 */
export type LambdaMicrovmMountConfig =
  | LambdaMicrovmS3MountConfig
  | LambdaMicrovmGCSMountConfig
  | LambdaMicrovmAzureBlobMountConfig;

/**
 * Context for mount operations: a command run to its end in the VM, as root.
 */
export interface MountContext {
  run: (command: string, options?: VmCommandOptions) => Promise<VmCommandResult>;
  logger: {
    debug: (message: string, ...args: unknown[]) => void;
    info: (message: string, ...args: unknown[]) => void;
    warn: (message: string, ...args: unknown[]) => void;
    error: (message: string, ...args: unknown[]) => void;
  };
}

/**
 * A FUSE tool the mount needs is not in the image. The sandbox reports the mount as `unavailable`, as Mastra's local
 * sandbox does, rather than as an error: the workspace still works through its filesystem's own API.
 */
export class MountToolMissingError extends Error {
  constructor(tool: string, what: string) {
    super(
      `${tool} is not installed in the MicroVM image. To mount ${what}, add ${tool} and FUSE to the image and create ` +
        `the image with additionalOsCapabilities: ["ALL"] (see the Storage section of the provider's docs).`,
    );
    this.name = 'MountToolMissingError';
  }
}

/** Fail with MountToolMissingError when `tool` is not on the VM's PATH. */
export async function requireTool(ctx: MountContext, tool: string, what: string): Promise<void> {
  const r = await ctx.run(`command -v ${tool}`);
  if (r.exitCode !== 0) throw new MountToolMissingError(tool, what);
}

/**
 * A shell test that `path` is a mount point, from /proc/self/mountinfo with bash alone (the image may have no
 * util-linux `mountpoint`). `path` must be shell-safe: mount paths are checked against SAFE_MOUNT_PATH first.
 */
export function isMountPointCommand(path: string): string {
  return `while read -r _ _ _ _ mp _; do [ "$mp" = ${path} ] && exit 0; done < /proc/self/mountinfo; exit 1`;
}

/**
 * Write a secret file only root can read, from stdin, so the secret never shows in a process list or on disk with
 * looser permissions for a moment.
 */
export async function writeSecretFile(ctx: MountContext, path: string, content: string): Promise<void> {
  const r = await ctx.run(`umask 077 && rm -f ${path} && cat > ${path}`, { stdin: content });
  if (r.exitCode !== 0) throw new Error(`Could not write ${path}: ${r.stderr || r.stdout}`);
}

/**
 * Owner of the files inside a FUSE mount, as numeric uid/gid.
 *
 * Set this when commands run as a different OS user than the one the sandbox
 * mounts as, so that user can read and write the mounted files. Without it the
 * mount probes `id -u && id -g` and the files are owned by the default user.
 */
export interface MountOwner {
  uid: number;
  gid: number;
}

const SAFE_S3_BUCKET_NAME = /^[a-z0-9][a-z0-9.\-]{1,61}[a-z0-9]$/;
const SAFE_GCS_BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;

export function validateS3BucketName(bucket: string): void {
  if (!SAFE_S3_BUCKET_NAME.test(bucket)) {
    throw new Error(
      `Invalid S3 bucket name: "${bucket}". Bucket names must be 3-63 characters, lowercase alphanumeric, hyphens, or dots.`,
    );
  }
}

export function validateGCSBucketName(bucket: string): void {
  if (!SAFE_GCS_BUCKET_NAME.test(bucket)) {
    throw new Error(
      `Invalid GCS bucket name: "${bucket}". Bucket names must be 3-63 characters, lowercase alphanumeric, hyphens, underscores, or dots.`,
    );
  }
}

/**
 * Validate an endpoint URL before interpolating into shell commands.
 */
/** An http(s) URL with a host, port and path only: it goes into a mount command and a config file as it is. */
const SAFE_ENDPOINT = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;

export function validateEndpoint(endpoint: string): void {
  if (!SAFE_ENDPOINT.test(endpoint)) {
    throw new Error(`Invalid endpoint URL: "${endpoint}" (an http or https URL with a host, port and path only)`);
  }
}

/**
 * Validate an AWS region (or R2's "auto") before interpolating into shell commands.
 * Accepts standard AWS region codes like "us-east-1", "ap-northeast-1", and "auto".
 */
const SAFE_REGION = /^[a-z0-9-]{2,32}$/;

export function validateRegion(region: unknown): asserts region is string {
  if (typeof region !== 'string' || !SAFE_REGION.test(region)) {
    throw new Error(
      `Invalid region: ${JSON.stringify(region)}. Region must be a string of lowercase alphanumeric or hyphens (e.g., "us-east-1", "ap-northeast-1", "auto").`,
    );
  }
}

/**
 * Validate a mount owner before interpolating uid/gid into shell commands.
 */
export function validateOwner(owner: unknown): asserts owner is MountOwner {
  if (owner === undefined) {
    throw new Error('Invalid mount owner: expected an object with numeric "uid" and "gid".');
  }
  const { uid, gid } = owner as { uid?: unknown; gid?: unknown };
  if (!Number.isInteger(uid) || (uid as number) < 0 || !Number.isInteger(gid) || (gid as number) < 0) {
    throw new Error(
      `Invalid mount owner: ${JSON.stringify(owner)}. "uid" and "gid" must both be non-negative integers.`,
    );
  }
}

/**
 * Validate and normalize a mount prefix before interpolating into shell commands.
 * Returns the normalized prefix (no leading/trailing slashes).
 *
 * Shell safety is handled by shellQuote() at the call site, so this function
 * only enforces path-level rules (no traversal, no empty result, no control chars).
 */
export function validatePrefix(prefix: string): string {
  // Trim leading/trailing slashes
  let normalized = prefix;
  while (normalized.startsWith('/')) normalized = normalized.slice(1);
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);

  if (!normalized) {
    throw new Error('Mount prefix cannot be empty after normalization.');
  }
  if (normalized.includes('//') || normalized.split('/').some(s => s === '.' || s === '..')) {
    throw new Error(`Invalid mount prefix: "${prefix}". Path traversal is not allowed.`);
  }
  // Block control characters (U+0000–U+001F, U+007F) which are invalid in filesystem paths
  if (/[\x00-\x1f\x7f]/.test(normalized)) {
    throw new Error(`Invalid mount prefix: "${prefix}". Control characters are not allowed.`);
  }
  return normalized;
}
