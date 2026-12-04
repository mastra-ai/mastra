import { createHash } from 'node:crypto';

import type { FilesystemMountConfig } from '@mastra/core/workspace';

import { shellQuote } from '../../utils/shell-quote';
import {
  LOG_PREFIX,
  requireTool,
  validateGCSBucketName,
  validateOwner,
  validatePrefix,
  writeSecretFile,
} from './types';
import type { MountContext, MountOwner } from './types';

/**
 * GCS mount config for the Lambda MicroVM sandbox (mounted via gcsfuse), as `@mastra/gcs`'s `getMountConfig()` gives it.
 *
 * If credentials are not provided, the bucket will be mounted as read-only
 * using anonymous access (for public buckets only).
 */
export interface LambdaMicrovmGCSMountConfig extends FilesystemMountConfig {
  type: 'gcs';
  /** GCS bucket name */
  bucket: string;
  /** Service account key JSON (optional - omit for public buckets) */
  serviceAccountKey?: string;
  /**
   * GCS key prefix to scope the mount (without trailing slash).
   * When set, gcsfuse uses --only-dir to mount only this subdirectory, so
   * sandbox paths map directly to prefixed GCS keys.
   */
  prefix?: string;
  /**
   * Owner of the files inside the mount, as numeric uid/gid.
   * Defaults to the sandbox user's uid/gid (probed with `id -u && id -g`).
   */
  owner?: MountOwner;
}

/**
 * Mount a GCS bucket using gcsfuse.
 *
 * When `config.prefix` is set, gcsfuse uses `--only-dir` to mount only that
 * subdirectory, aligning sandbox paths with the prefixed GCS keys (mirrors the
 * S3 `bucket:/prefix` and Azure `--subdirectory` mounts).
 */
export async function mountGCS(
  mountPath: string,
  config: LambdaMicrovmGCSMountConfig,
  ctx: MountContext,
): Promise<void> {
  const { logger } = ctx;

  // Validate inputs before interpolating into shell commands
  validateGCSBucketName(config.bucket);
  if (config.owner) {
    validateOwner(config.owner);
  }

  await requireTool(ctx, 'gcsfuse', 'GCS buckets');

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

  // Note: gcsfuse uses --uid/--gid flags, not -o uid=X style
  const uidGidFlags = uid && gid ? `--uid=${uid} --gid=${gid}` : '';

  // Scope the mount to a subdirectory when a prefix is set (mirrors S3/Azure mounts).
  // validatePrefix normalizes and guards against path traversal; shellQuote guards the shell.
  const onlyDirFlag = config.prefix ? ` --only-dir=${shellQuote(validatePrefix(config.prefix))}` : '';

  const hasCredentials = !!config.serviceAccountKey;
  let mountCmd: string;

  if (hasCredentials) {
    // Per-mount key file (hashed mountPath), so concurrent mounts never race on one file. Commands run as root, which
    // /dev/fuse needs: no sudo. -o allow_other lets non-root users read the mount.
    const mountHash = createHash('md5').update(mountPath).digest('hex').slice(0, 8);
    const keyPath = `/tmp/gcs-key-${mountHash}.json`;
    await writeSecretFile(ctx, keyPath, config.serviceAccountKey!);
    mountCmd = `gcsfuse --key-file=${keyPath} -o allow_other ${uidGidFlags}${onlyDirFlag} ${config.bucket} ${mountPath}`;
  } else {
    // Public bucket mode - read-only access without credentials (--anonymous-access, not an -o option)
    logger.debug(`${LOG_PREFIX} No credentials provided, mounting GCS as public bucket (read-only)`);
    mountCmd = `gcsfuse --anonymous-access -o ro -o allow_other ${uidGidFlags}${onlyDirFlag} ${config.bucket} ${mountPath}`;
  }

  logger.debug(`${LOG_PREFIX} Mounting GCS:`, mountCmd);

  const result = await ctx.run(mountCmd, { timeoutMs: 60_000 });
  logger.debug(`${LOG_PREFIX} gcsfuse result:`, {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  if (result.exitCode !== 0) {
    throw new Error(`Failed to mount GCS bucket: ${result.stderr || result.stdout}`);
  }
}
