import { createHash } from 'node:crypto';

import type { FilesystemMountConfig } from '@mastra/core/workspace';

import { shellQuote } from '../../utils/shell-quote';
import { LOG_PREFIX, validateGCSBucketName, validateOwner, validatePrefix } from './types';
import type { MountContext, MountOwner } from './types';

/**
 * GCS mount config for E2B (mounted via gcsfuse).
 *
 * If credentials are not provided, the bucket will be mounted as read-only
 * using anonymous access (for public buckets only).
 */
export interface E2BGCSMountConfig extends FilesystemMountConfig {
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
export async function mountGCS(mountPath: string, config: E2BGCSMountConfig, ctx: MountContext): Promise<void> {
  const { sandbox, logger } = ctx;

  // Validate inputs before interpolating into shell commands
  validateGCSBucketName(config.bucket);
  if (config.owner) {
    validateOwner(config.owner);
  }

  // Install gcsfuse if not present
  const checkResult = await sandbox.commands.run('which gcsfuse || echo "not found"');
  if (checkResult.stdout.includes('not found')) {
    // Detect Ubuntu codename for the gcsfuse repo (default to jammy if unknown)
    const codenameResult = await sandbox.commands.run('lsb_release -cs 2>/dev/null || echo jammy');
    const codename = codenameResult.stdout.trim() || 'jammy';

    // Use signed-by keyring instead of deprecated apt-key
    await sandbox.commands.run(
      'curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | sudo gpg --dearmor -o /etc/apt/keyrings/gcsfuse.gpg && ' +
        `echo "deb [signed-by=/etc/apt/keyrings/gcsfuse.gpg] https://packages.cloud.google.com/apt gcsfuse-${codename} main" | sudo tee /etc/apt/sources.list.d/gcsfuse.list && ` +
        'sudo apt-get update && sudo apt-get install -y gcsfuse',
      { timeoutMs: 120_000 },
    );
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

  // Build gcsfuse flags
  // Note: gcsfuse uses --uid/--gid flags, not -o uid=X style
  const uidGidFlags = uid && gid ? `--uid=${uid} --gid=${gid}` : '';

  // Scope the mount to a subdirectory when a prefix is set (mirrors S3/Azure mounts).
  // validatePrefix normalizes and guards against path traversal; shellQuote guards the shell.
  const onlyDirFlag = config.prefix ? ` --only-dir=${shellQuote(validatePrefix(config.prefix))}` : '';

  const hasCredentials = !!config.serviceAccountKey;
  let mountCmd: string;

  if (hasCredentials) {
    // Write service account key with root ownership so sudo gcsfuse can read it.
    // Per-mount path (hashed mountPath) so concurrent mounts don't race on a single
    // shared rm -> write -> chmod sequence (same approach as azure.ts).
    const mountHash = createHash('md5').update(mountPath).digest('hex').slice(0, 8);
    const keyPath = `/tmp/gcs-key-${mountHash}.json`;
    await sandbox.commands.run(`sudo rm -f ${keyPath}`);
    await sandbox.files.write(keyPath, config.serviceAccountKey!);
    // Make readable by root (sudo gcsfuse runs as root)
    await sandbox.commands.run(`sudo chown root:root ${keyPath} && sudo chmod 600 ${keyPath}`);

    // Mount with credentials using --key-file flag
    // Use sudo for /dev/fuse access (same as s3fs)
    // -o allow_other lets non-root users access the FUSE mount
    mountCmd = `sudo gcsfuse --key-file=${keyPath} -o allow_other ${uidGidFlags}${onlyDirFlag} ${config.bucket} ${mountPath}`;
  } else {
    // Public bucket mode - read-only access without credentials
    // Use --anonymous-access flag (not -o option)
    // Use sudo for /dev/fuse access (same as s3fs)
    logger.debug(`${LOG_PREFIX} No credentials provided, mounting GCS as public bucket (read-only)`);

    mountCmd = `sudo gcsfuse --anonymous-access -o allow_other ${uidGidFlags}${onlyDirFlag} ${config.bucket} ${mountPath}`;
  }

  logger.debug(`${LOG_PREFIX} Mounting GCS:`, mountCmd);

  // Last chance to notice that this mount lost the path while it was preparing:
  // a stale call must not issue its FUSE mount after a newer one succeeded.
  ctx.assertMountStillOwned?.();

  try {
    const result = await sandbox.commands.run(mountCmd, { timeoutMs: 60_000 });
    logger.debug(`${LOG_PREFIX} gcsfuse result:`, {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    if (result.exitCode !== 0) {
      throw new Error(`Failed to mount GCS bucket: ${result.stderr || result.stdout}`);
    }
  } catch (error: unknown) {
    const errorObj = error as { result?: { exitCode: number; stdout: string; stderr: string } };
    const stderr = errorObj.result?.stderr || '';
    const stdout = errorObj.result?.stdout || '';
    logger.error(`${LOG_PREFIX} gcsfuse error:`, { stderr, stdout, error: String(error) });
    throw new Error(`Failed to mount GCS bucket: ${stderr || stdout || error}`);
  }
}
