import { createHash } from 'node:crypto';

import type { FilesystemMountConfig } from '@mastra/core/workspace';

import { shellQuote } from '../../utils/shell-quote';
import {
  LOG_PREFIX,
  isMountPointCommand,
  requireTool,
  validateEndpoint,
  validateOwner,
  validatePrefix,
  validateRegion,
  validateS3BucketName,
  writeSecretFile,
} from './types';
import type { MountContext, MountOwner } from './types';

/**
 * S3 mount config for the Lambda MicroVM sandbox (mounted via s3fs-fuse), as `@mastra/s3`'s `getMountConfig()` gives it.
 *
 * If credentials are not provided, the bucket is mounted anonymously with the `public_bucket=1` option (public AWS S3
 * buckets only). Writes then depend on the bucket policy: set `readOnly` to keep the mount read-only.
 *
 * Note: S3-compatible services (R2, MinIO, etc.) always require credentials.
 */
export interface LambdaMicrovmS3MountConfig extends FilesystemMountConfig {
  type: 's3';
  /** S3 bucket name */
  bucket: string;
  /** AWS region */
  region: string;
  /** S3 endpoint for S3-compatible storage (MinIO, etc.) */
  endpoint?: string;
  /** AWS access key ID (optional - omit for public buckets) */
  accessKeyId?: string;
  /** AWS secret access key (optional - omit for public buckets) */
  secretAccessKey?: string;
  /** AWS session token for temporary (STS) credentials. Requires accessKeyId and secretAccessKey. */
  sessionToken?: string;
  /**
   * Optional prefix (subdirectory) to mount instead of the entire bucket.
   * Uses s3fs `bucket:/prefix` syntax. Leading/trailing slashes are normalized.
   */
  prefix?: string;
  /** Mount as read-only (even if credentials have write access) */
  readOnly?: boolean;
  /**
   * Owner of the files inside the mount, as numeric uid/gid.
   * Defaults to the sandbox user's uid/gid (probed with `id -u && id -g`).
   */
  owner?: MountOwner;
}

/** How long the mount check waits for s3fs's startup check (its first requests to the bucket) to finish. */
const INIT_WAIT_SECONDS = 60;

/**
 * Mount an S3 bucket using s3fs-fuse.
 */
export async function mountS3(mountPath: string, config: LambdaMicrovmS3MountConfig, ctx: MountContext): Promise<void> {
  const { logger } = ctx;

  // Validate inputs before interpolating into shell commands
  validateS3BucketName(config.bucket);
  validateRegion(config.region);
  if (config.endpoint) {
    validateEndpoint(config.endpoint);
  }
  if (config.owner) {
    validateOwner(config.owner);
  }

  await requireTool(ctx, 's3fs', 'S3 buckets');

  // Resolve file ownership: an explicit `owner` wins; otherwise probe the default
  // user's uid/gid so mounted files are owned by that user.
  let uid: string | undefined;
  let gid: string | undefined;
  if (config.owner) {
    uid = String(config.owner.uid);
    gid = String(config.owner.gid);
  } else {
    const idResult = await ctx.run('id -u && id -g');
    [uid, gid] = idResult.stdout.trim().split('\n');
  }

  // Validate credentials before any network calls — this gives the user a clear,
  // immediate error instead of a confusing connectivity failure.
  const hasAccessKey = !!config.accessKeyId;
  const hasSecretKey = !!config.secretAccessKey;
  if (hasAccessKey !== hasSecretKey) {
    throw new Error('Both accessKeyId and secretAccessKey must be provided together.');
  }
  const hasCredentials = hasAccessKey && hasSecretKey;
  if (config.sessionToken && !hasCredentials) {
    throw new Error('sessionToken requires accessKeyId and secretAccessKey.');
  }
  const useSessionToken = hasCredentials && !!config.sessionToken;

  // A per-mount credentials file, so concurrent mounts never read each other's.
  const mountHash = createHash('md5').update(mountPath).digest('hex').slice(0, 8);
  const credentialsPath = `/tmp/.passwd-s3fs-${mountHash}`;

  // S3-compatible services (R2, MinIO, etc.) require credentials
  // public_bucket=1 only works for truly public AWS S3 buckets
  if (!hasCredentials && config.endpoint) {
    throw new Error(
      `S3-compatible storage requires credentials. ` +
        `Detected endpoint: ${config.endpoint}. ` +
        `The public_bucket option only works for AWS S3 public buckets, not R2, MinIO, etc.`,
    );
  }

  // Build the s3fs bucket argument — supports optional prefix via `bucket:/path` syntax.
  // Validated before credentials are written so invalid input can't leave them on disk.
  let bucketArg = config.bucket;
  if (config.prefix) {
    const normalizedPrefix = validatePrefix(config.prefix);
    bucketArg = `${config.bucket}:/${normalizedPrefix}`;
  }

  const removeSessionCredentials = async () => {
    try {
      await ctx.run(`rm -f ${credentialsPath}`);
    } catch {
      logger.warn(`${LOG_PREFIX} Failed to remove S3 session credentials file`);
    }
  };

  if (hasCredentials) {
    // s3fs's colon-delimited passwd_file format cannot carry a session token, so temporary
    // credentials are written as a sourceable env file instead (keeps secrets out of the command line).
    const credentialsContent = useSessionToken
      ? [
          `export AWSACCESSKEYID=${shellQuote(config.accessKeyId!)}`,
          `export AWSSECRETACCESSKEY=${shellQuote(config.secretAccessKey!)}`,
          `export AWSSESSIONTOKEN=${shellQuote(config.sessionToken!)}`,
          `export AWS_ACCESS_KEY_ID=${shellQuote(config.accessKeyId!)}`,
          `export AWS_SECRET_ACCESS_KEY=${shellQuote(config.secretAccessKey!)}`,
          `export AWS_SESSION_TOKEN=${shellQuote(config.sessionToken!)}`,
        ].join('\n')
      : `${config.accessKeyId}:${config.secretAccessKey}`;
    try {
      await writeSecretFile(ctx, credentialsPath, credentialsContent);
    } catch (error) {
      if (useSessionToken) await removeSessionCredentials();
      throw error;
    }
  }

  // Build mount options
  const mountOptions: string[] = [];

  if (hasCredentials) {
    mountOptions.push(useSessionToken ? 'use_session_token' : `passwd_file=${credentialsPath}`);
  } else {
    // Public bucket mode: anonymous access, writable only where the bucket policy allows it
    mountOptions.push('public_bucket=1');
    logger.debug(`${LOG_PREFIX} No credentials provided, mounting as public bucket (anonymous)`);
  }

  mountOptions.push('allow_other'); // Allow non-root users to access the mount

  // Set uid/gid so mounted files are owned by that user
  if (uid && gid) {
    mountOptions.push(`uid=${uid}`, `gid=${gid}`);
  }

  if (config.endpoint) {
    // For S3-compatible storage (MinIO, R2, etc.)
    const endpoint = config.endpoint.replace(/\/$/, '');
    mountOptions.push(`url=${endpoint}`, 'use_path_request_style', 'sigv4', 'nomultipart');
  } else {
    // AWS S3: the bucket's regional endpoint. s3fs's default URL is the global one (https://s3.amazonaws.com); with it,
    // s3fs can mount a bucket outside us-east-1 and then fail every listing with 403 "No AWSAccessKey was presented"
    // (which s3fs reports as EPERM). The regional URL lists, reads and writes.
    const domain = config.region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
    mountOptions.push(`url=https://s3.${config.region}.${domain}`);
  }

  // s3fs's `endpoint` option sets the AWS region used for sigv4 signing
  // (confusingly named — distinct from the URL `endpoint` flag above).
  // Default is us-east-1, which produces SignatureDoesNotMatch errors against
  // buckets in other regions or S3-compatible services that validate the region.
  mountOptions.push(`endpoint=${config.region}`);

  // s3fs looks for a `prefix/` folder object at startup and exits when there is none, which is how an empty prefix
  // looks, and one that @mastra/s3 or the AWS CLI wrote to (they write no folder objects). compat_dir lets it find the
  // directory by listing instead.
  if (config.prefix) mountOptions.push('compat_dir');

  if (config.readOnly) {
    mountOptions.push('ro');
    logger.debug(`${LOG_PREFIX} Mounting as read-only`);
  }

  // Commands run as root in the VM, which /dev/fuse needs: no sudo.
  const s3fsCmd = `s3fs ${shellQuote(bucketArg)} ${shellQuote(mountPath)} -o ${mountOptions.join(' -o ')}`;
  const mountCmd = useSessionToken ? `sh -c ${shellQuote(`. ${credentialsPath} && exec ${s3fsCmd}`)}` : s3fsCmd;
  logger.debug(`${LOG_PREFIX} Mounting S3:`, hasCredentials ? mountCmd.replace(credentialsPath, '***') : mountCmd);

  try {
    const result = await ctx.run(mountCmd, { timeoutMs: 60_000 });
    logger.debug(`${LOG_PREFIX} s3fs result:`, {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    if (result.exitCode !== 0) {
      throw new Error(`Failed to mount S3 bucket: ${result.stderr || result.stdout}`);
    }
  } finally {
    // The s3fs daemon keeps the exported credentials in its environment; the staging file is no longer needed.
    if (useSessionToken) await removeSessionCredentials();
  }

  // s3fs daemonizes before running its FUSE init (s3fs_init), where the bucket and prefix check happens.
  // If that check fails (wrong region, bad credentials, unsupported endpoint, a prefix it can't find),
  // the daemon exits but the parent has already returned exit code 0, and the mount point can still
  // show in /proc/self/mountinfo until it does. The kernel holds every request on the mount until INIT
  // is answered, so a stat of the mount root waits for that check, and fails ("Software caused
  // connection abort") when the daemon exits. Unlike a listing, its cost doesn't grow with the bucket:
  // s3fs's readdir fetches every listing page and a HEAD per uncached entry. SIGKILL, as a stat
  // blocked on a dead FUSE mount may ignore SIGTERM; the limit covers the startup check's requests.
  const probe = await ctx.run(
    `timeout -s KILL ${INIT_WAIT_SECONDS} stat -c %i ${shellQuote(`${mountPath}/.`)} >/dev/null`,
    { timeoutMs: (INIT_WAIT_SECONDS + 5) * 1000 },
  );
  if (probe.exitCode !== 0) {
    // Take the mount down (a daemon that is still starting keeps it attached), so the path isn't left as a mount that
    // fails every call. One that can't be unmounted is left for the caller to record as this sandbox's.
    await ctx
      .run(`fusermount -u ${shellQuote(mountPath)} 2>/dev/null || umount -l ${shellQuote(mountPath)}`)
      .catch(() => undefined);
    throw new Error(
      `s3fs mounted ${mountPath}, but it doesn't answer (${(probe.stderr || probe.stdout).trim() || `exit ${probe.exitCode}`}). ` +
        `The s3fs daemon likely exited during its startup check (common causes: region mismatch, invalid credentials, ` +
        `or an S3-compatible endpoint that rejects the signature). ` +
        `Re-run inside the sandbox with '-f -o dbglevel=info' to see the underlying error.`,
    );
  }

  // Verify the mount actually attached: a listing of the plain directory under it succeeds too.
  const verify = await ctx.run(isMountPointCommand(mountPath));
  if (verify.exitCode !== 0) {
    throw new Error(
      `s3fs returned exit 0 but ${mountPath} is not a mountpoint. ` +
        `The s3fs daemon likely failed during FUSE init (common causes: region mismatch, ` +
        `invalid credentials, or an S3-compatible endpoint that rejects the signature). ` +
        `Re-run inside the sandbox with '-f -o dbglevel=info' to see the underlying error.`,
    );
  }
}
