/**
 * Sahara Sandbox Integration Tests
 *
 * Mastra's conformance suites for sandboxes and filesystems, run against a
 * real Sahara install. They are opt-in and skipped unless an install is named.
 *
 * Required environment variables:
 * - SAHARA_API: the install's API address
 * - SAHARA_API_TOKEN: a token of the install
 *
 * Optional, for the mount tests (an S3 bucket mounted with the caller's own credentials):
 * - SAHARA_MOUNT_S3_BUCKET, SAHARA_MOUNT_S3_REGION, SAHARA_MOUNT_S3_PREFIX
 * - SAHARA_MOUNT_S3_ACCESS_KEY_ID, SAHARA_MOUNT_S3_SECRET_ACCESS_KEY, SAHARA_MOUNT_S3_SESSION_TOKEN
 */

import { randomBytes } from 'node:crypto';

import { createFilesystemTestSuite, createSandboxTestSuite } from '@internal/workspace-test-utils';
import type { WorkspaceFilesystem } from '@mastra/core/workspace';
import { S3Filesystem } from '@mastra/s3';
import { describe, it } from 'vitest';

import { client, skip } from '../../test/install';
import { SaharaSandbox } from './index';
import type { SaharaSandboxOptions } from './index';

// The shared harness: it fails the file when SAHARA_REQUIRE_INSTALL is 1 and no install is named.
const hasSaharaCredentials = !skip;

/** The run's name: every sandbox carries it as the label `mastra-test-run`, and the global setup sweeps it. */
const run = process.env.SAHARA_TEST_RUN ?? `r${randomBytes(6).toString('hex')}`;

/**
 * How long one test may take.
 * Placeholder: a resume under load took up to 28 s, and one test may create, pause and resume more than once.
 */
const TEST_MS = Number(process.env.SAHARA_TEST_TIMEOUT_MS ?? 300_000);

let made = 0;
function sandbox(kind: string, options: SaharaSandboxOptions = {}): SaharaSandbox {
  made += 1;
  return new SaharaSandbox({
    id: `${run}-${kind}-${made}`,
    ...options,
    labels: { ...options.labels, 'mastra-test-run': run },
  });
}

/** An S3 filesystem whose mount config the mount tests mount, when the run names a bucket. */
function mountableFilesystem(): (() => WorkspaceFilesystem) | undefined {
  const bucket = process.env.SAHARA_MOUNT_S3_BUCKET;
  if (!bucket) {
    return undefined;
  }
  return () =>
    new S3Filesystem({
      id: `${run}-s3`,
      bucket,
      region: process.env.SAHARA_MOUNT_S3_REGION ?? 'us-east-1',
      prefix: `${process.env.SAHARA_MOUNT_S3_PREFIX ?? ''}${run}`,
      accessKeyId: process.env.SAHARA_MOUNT_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.SAHARA_MOUNT_S3_SECRET_ACCESS_KEY,
      sessionToken: process.env.SAHARA_MOUNT_S3_SESSION_TOKEN,
    });
}

/**
 * Placeholder suite so the file always registers at least one suite. Without it,
 * vitest fails the file when credentials are missing and every other suite is skipped.
 */
describe.skipIf(hasSaharaCredentials)('SaharaSandbox Integration (skipped without credentials)', () => {
  it('requires SAHARA_API and SAHARA_API_TOKEN', () => {});
});

if (hasSaharaCredentials) {
  const createMountableFilesystem = mountableFilesystem();

  createSandboxTestSuite({
    suiteName: 'SaharaSandbox Conformance',
    createSandbox: options => sandbox('sandbox', options?.env === undefined ? {} : { env: options.env }),
    createInvalidSandbox: () => sandbox('invalid', { image: 'no-such-image' }),
    ...(createMountableFilesystem && { createMountableFilesystem }),
    // stop() pauses: only destroy() closes a sandbox, so each one is destroyed.
    cleanupSandbox: async made => {
      await made._destroy();
    },
    killSandboxExternally: async made => {
      const sandboxId = (made as SaharaSandbox).sandboxId;
      if (sandboxId !== undefined) {
        await client().close(sandboxId);
      }
    },
    capabilities: {
      supportsMounting: true,
      supportsReconnection: true,
      supportsConcurrency: true,
      supportsEnvVars: true,
      supportsWorkingDirectory: true,
      supportsTimeout: true,
      supportsStreaming: true,
      supportsStdin: true,
      supportsCloseStdin: true,
    },
    testTimeout: TEST_MS,
  });

  const owners = new Map<WorkspaceFilesystem, SaharaSandbox>();
  createFilesystemTestSuite({
    suiteName: 'SaharaFilesystem Conformance',
    createFilesystem: () => {
      const owner = sandbox('files');
      owners.set(owner.filesystem, owner);
      return owner.filesystem;
    },
    cleanupFilesystem: async files => {
      await owners.get(files)?._destroy();
    },
    capabilities: {
      supportsAppend: true,
      supportsSymlinks: true,
      supportsBinaryFiles: true,
      supportsPermissions: false,
      supportsCaseSensitive: true,
      supportsConcurrency: true,
      supportsMounting: false,
      supportsForceDelete: true,
      supportsOverwrite: true,
      supportsEmptyDirectories: true,
      deleteThrowsOnMissing: true,
    },
    testDomains: { mountConfig: false },
    testTimeout: TEST_MS,
  });
}
