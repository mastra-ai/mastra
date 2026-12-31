import { createHash } from 'node:crypto';

import type { FilesystemMountConfig } from '@mastra/core/workspace';

import { shellQuote } from '../../utils/shell-quote';
import {
  LOG_PREFIX,
  validateEndpoint,
  validateOwner,
  validatePrefix,
  validateRegion,
  validateS3BucketName,
} from './types';
import type { MountContext, MountOwner } from './types';

/**
 * S3 mount config for E2B (mounted via s3fs-fuse).
 *
 * If credentials are not provided, the bucket will be mounted as read-only
 * using the `public_bucket=1` option (for public AWS S3 buckets only).
 *
 * Note: S3-compatible services (R2, MinIO, etc.) always require credentials.
 */
export interface E2BS3MountConfig extends FilesystemMountConfig {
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

/**
 * Mount an S3 bucket using s3fs-fuse.
 */
export async function mountS3(mountPath: string, config: E2BS3MountConfig, ctx: MountContext): Promise<void> {
  const { sandbox, logger } = ctx;

  // Validate inputs before interpolating into shell commands
  validateS3BucketName(config.bucket);
  validateRegion(config.region);
  if (config.endpoint) {
    validateEndpoint(config.endpoint);
  }
  if (config.owner) {
    validateOwner(config.owner);
  }

  // Check if s3fs is installed
  const checkResult = await sandbox.commands.run('which s3fs || echo "not found"');
  if (checkResult.stdout.includes('not found')) {
    logger.warn(`${LOG_PREFIX} s3fs not found, attempting runtime installation...`);
    logger.info(
      `${LOG_PREFIX} Tip: For faster startup, use createMountableTemplate() to pre-install s3fs in your sandbox template`,
    );

    await sandbox.commands.run('sudo apt-get update 2>&1', { timeoutMs: 60000 });

    const installResult = await sandbox.commands.run(
      'sudo apt-get install -y s3fs fuse 2>&1 || sudo apt-get install -y s3fs-fuse fuse 2>&1',
      { timeoutMs: 120000 },
    );

    if (installResult.exitCode !== 0) {
      throw new Error(
        `Failed to install s3fs. ` +
          `For S3 mounting, your template needs s3fs and fuse packages.\n\n` +
          `Option 1: Use createMountableTemplate() helper:\n` +
          `  import { E2BSandbox, createMountableTemplate } from '@mastra/e2b';\n` +
          `  const sandbox = new E2BSandbox({ template: createMountableTemplate() });\n\n` +
          `Option 2: Customize the base template:\n` +
          `  new E2BSandbox({ template: base => base.aptInstall(['your-packages']) })\n\n` +
          `Error details: ${installResult.stderr || installResult.stdout}`,
      );
    }
  }

  // Resolve file ownership: an explicit `owner` wins; otherwise probe the default
  // user's uid/gid so mounted files are owned by that user, not root.
  let uid: string | undefined;
  let gid: string | undefined;
  if (config.owner) {
    uid = String(config.owner.uid);
    gid = String(config.owner.gid);
  } else {
    const idResult = await sandbox.commands.run('id -u && id -g');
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

  // Use a per-mount credentials file. s3fs reads `passwd_file` at mount time, so a
  // single shared path (rewritten rm -> write -> chmod on every mount) lets
  // concurrent mounts race: one mount's write/chmod interleaves with another's rm,
  // causing EACCES or a mount reading another mount's credentials. Hashing the
  // mountPath gives each mount a unique, stable file (same approach as azure.ts).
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
      await sandbox.commands.run(`sudo rm -f ${credentialsPath}`);
    } catch {
      logger.warn(`${LOG_PREFIX} Failed to remove S3 session credentials file`);
    }
  };

  if (hasCredentials) {
    // Write credentials file (remove old one first to avoid permission issues)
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
    await sandbox.commands.run(`sudo rm -f ${credentialsPath}`);
    try {
      await sandbox.files.write(credentialsPath, credentialsContent);
      await sandbox.commands.run(`chmod 600 ${credentialsPath}`);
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
    // Public bucket mode - read-only access without credentials
    mountOptions.push('public_bucket=1');
    logger.debug(`${LOG_PREFIX} No credentials provided, mounting as public bucket (read-only)`);
  }

  mountOptions.push('allow_other'); // Allow non-root users to access the mount

  // Set uid/gid so mounted files are owned by user, not root
  if (uid && gid) {
    mountOptions.push(`uid=${uid}`, `gid=${gid}`);
  }

  if (config.endpoint) {
    // For S3-compatible storage (MinIO, R2, etc.)
    const endpoint = config.endpoint.replace(/\/$/, '');
    mountOptions.push(`url=${endpoint}`, 'use_path_request_style', 'sigv4', 'nomultipart');
  }

  // s3fs's `endpoint` option sets the AWS region used for sigv4 signing
  // (confusingly named — distinct from the URL `endpoint` flag above).
  // Default is us-east-1, which produces SignatureDoesNotMatch errors against
  // buckets in other regions or S3-compatible services that validate the region.
  mountOptions.push(`endpoint=${config.region}`);

  if (config.readOnly) {
    mountOptions.push('ro');
    logger.debug(`${LOG_PREFIX} Mounting as read-only`);
  }

  // Mount with sudo (required for /dev/fuse access)
  const s3fsCmd = `s3fs ${shellQuote(bucketArg)} ${shellQuote(mountPath)} -o ${mountOptions.join(' -o ')}`;
  // sudo resets the environment, so source the credentials inside the elevated shell.
  const mountCmd = useSessionToken
    ? `sudo sh -c ${shellQuote(`. ${credentialsPath} && exec ${s3fsCmd}`)}`
    : `sudo ${s3fsCmd}`;
  logger.debug(`${LOG_PREFIX} Mounting S3:`, hasCredentials ? mountCmd.replace(credentialsPath, '***') : mountCmd);

  // Last chance to notice that this mount lost the path while it was preparing:
  // a stale call must not issue its FUSE mount after a newer one succeeded.
  ctx.assertMountStillOwned?.();

  try {
    const result = await sandbox.commands.run(mountCmd, { timeoutMs: 60_000 });
    logger.debug(`${LOG_PREFIX} s3fs result:`, {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    if (result.exitCode !== 0) {
      throw new Error(`Failed to mount S3 bucket: ${result.stderr || result.stdout}`);
    }
  } catch (error: unknown) {
    const errorObj = error as { result?: { exitCode: number; stdout: string; stderr: string } };
    const stderr = errorObj.result?.stderr || '';
    const stdout = errorObj.result?.stdout || '';
    logger.error(`${LOG_PREFIX} s3fs error:`, { stderr, stdout, error: String(error) });
    throw new Error(`Failed to mount S3 bucket: ${stderr || stdout || error}`);
  } finally {
    // The s3fs daemon keeps the exported credentials in its environment; the staging file is no longer needed.
    if (useSessionToken) await removeSessionCredentials();
  }

  // s3fs daemonizes before running its FUSE init, where the bucket check happens.
  // If that check fails (wrong region, bad credentials, unsupported endpoint),
  // the daemon exits but the parent has already returned exit code 0.
  // Verify the mount actually attached.
  const verify = await sandbox.commands.run(`mountpoint -q ${shellQuote(mountPath)}`);
  if (verify.exitCode !== 0) {
    throw new Error(
      `s3fs returned exit 0 but ${mountPath} is not a mountpoint. ` +
        `The s3fs daemon likely failed during FUSE init (common causes: region mismatch, ` +
        `invalid credentials, or an S3-compatible endpoint that rejects the signature). ` +
        `Re-run inside the sandbox with '-f -o dbglevel=info' to see the underlying error.`,
    );
  }
}
