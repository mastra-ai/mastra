/**
 * Lambda MicroVMs Sandbox Integration Tests
 *
 * These run against real AWS Lambda MicroVMs and launch real VMs (billed). They are skipped unless
 * LAMBDA_MICROVM_IMAGE is set.
 *
 * Required environment variables:
 * - LAMBDA_MICROVM_IMAGE: ARN of a MicroVM image whose VMs run sandboxd as hooks and API server
 * - AWS credentials and region from the AWS SDK's default chain (AWS_REGION, AWS_PROFILE, ...)
 *
 * Optional:
 * - LAMBDA_MICROVM_IMAGE_VERSION: image version to pin
 * - LAMBDA_MICROVM_EXECUTION_ROLE_ARN: role the VMs run with
 * - LAMBDA_MICROVM_EGRESS_CONNECTORS: comma-separated egress network connector ARNs
 */
import {
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
} from '@aws-sdk/client-lambda-microvms';
import { createFilesystemTestSuite, createSandboxTestSuite } from '@internal/workspace-test-utils';
import { describe, expect, it } from 'vitest';
import { InMemoryMicrovmRegistry, LambdaMicrovmSandbox } from './index';
import type { LambdaMicrovmSandboxOptions } from './index';

const image = process.env.LAMBDA_MICROVM_IMAGE;
const registry = new InMemoryMicrovmRegistry();
const uniqueId = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const options = (overrides: Partial<LambdaMicrovmSandboxOptions> = {}): LambdaMicrovmSandboxOptions => ({
  id: uniqueId('mastra-it'),
  image: image!,
  imageVersion: process.env.LAMBDA_MICROVM_IMAGE_VERSION || undefined,
  executionRoleArn: process.env.LAMBDA_MICROVM_EXECUTION_ROLE_ARN || undefined,
  egressNetworkConnectors: process.env.LAMBDA_MICROVM_EGRESS_CONNECTORS?.split(',').filter(Boolean),
  region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
  registry,
  // Short-lived: a test VM that is not destroyed ends on its own within the hour.
  maximumDurationInSeconds: 3600,
  ...overrides,
});

describe.skipIf(!image)('LambdaMicrovmSandbox integration', () => {
  it('runs a command, keeps files across stop and start, and terminates on destroy', async () => {
    const sandbox = new LambdaMicrovmSandbox(options());
    try {
      expect(await sandbox.start()).toEqual({ outcome: 'created' });
      const r = await sandbox.executeCommand!('sh', ['-c', 'echo mastra-lambda-microvms-ok && uname -s']);
      expect(r).toMatchObject({ success: true, exitCode: 0 });
      expect(r.stdout).toContain('mastra-lambda-microvms-ok');

      await sandbox.filesystem.writeFile('/tmp/mastra-it/kept.txt', 'kept');
      // The id is known only while the instance is running, so it's read before stopping.
      const microvmId = sandbox.microvmId;
      expect(microvmId).toBeDefined();
      await sandbox._stop();

      const again = new LambdaMicrovmSandbox(options({ id: sandbox.id }));
      expect(await again.start()).toEqual({ outcome: 'connected' });
      expect(again.microvmId).toBe(microvmId);
      expect(await again.filesystem.readFile('/tmp/mastra-it/kept.txt')).toBe('kept');
    } finally {
      await sandbox._destroy();
    }
    expect(await registry.get(sandbox.id)).toBeUndefined();
  }, 300_000);

  it('resumes a VM suspended from outside (as the idle policy does) for the next call on the same instance', async () => {
    const sandbox = new LambdaMicrovmSandbox(options());
    const client = new LambdaMicrovmsClient({ region: options().region });
    try {
      await sandbox.start();
      expect((await sandbox.executeCommand!('echo before')).stdout).toBe('before\n');
      const microvmIdentifier = sandbox.microvmId!;
      await client.send(new SuspendMicrovmCommand({ microvmIdentifier }));
      for (const end = Date.now() + 120_000; ;) {
        const { state } = await client.send(new GetMicrovmCommand({ microvmIdentifier }));
        if (state === 'SUSPENDED') break;
        if (Date.now() > end) throw new Error(`still ${state}`);
        await new Promise(r => setTimeout(r, 2000));
      }
      expect((await sandbox.executeCommand!('echo after')).stdout).toBe('after\n');
      expect(sandbox.microvmId).toBe(microvmIdentifier);
    } finally {
      client.destroy();
      await sandbox._destroy();
    }
  }, 300_000);
});

if (image) {
  createSandboxTestSuite({
    suiteName: 'LambdaMicrovmSandbox Conformance',
    createSandbox: createOptions =>
      new LambdaMicrovmSandbox(
        options({ id: uniqueId('conformance'), ...(createOptions?.env && { env: createOptions.env }) }),
      ),
    createInvalidSandbox: () =>
      new LambdaMicrovmSandbox(options({ id: uniqueId('bad-config'), image: 'mastra-nonexistent-image-12345' })),
    // A VM that could not be ended is still billed: the suite reports it, with the sandbox that held it.
    cleanupSandbox: async sandbox => {
      try {
        await sandbox._destroy();
      } catch (e) {
        throw new Error(`Could not end the MicroVM of sandbox ${sandbox.id}`, { cause: e });
      }
    },
    // As AWS ends a VM at its maximum duration: from outside the sandbox, which finds out from GetMicrovm. The VM
    // still answers for a few seconds after TerminateMicrovm returns, so this waits until it's gone: otherwise the
    // tests' next commands run on the ending VM, and a later test's process dies with it.
    killSandboxExternally: async sandbox => {
      const microvmIdentifier = (sandbox as LambdaMicrovmSandbox).microvmId;
      if (!microvmIdentifier) return;
      const client = new LambdaMicrovmsClient({ region: options().region });
      try {
        await client.send(new TerminateMicrovmCommand({ microvmIdentifier }));
        for (const end = Date.now() + 120_000; ;) {
          const state = await client.send(new GetMicrovmCommand({ microvmIdentifier })).then(
            r => r.state,
            (e: unknown) => {
              if ((e as Error).name === 'ResourceNotFoundException') return 'TERMINATED';
              throw e;
            },
          );
          if (state === 'TERMINATED') break;
          if (Date.now() > end) throw new Error(`still ${state}`);
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      } finally {
        client.destroy();
      }
    },
    capabilities: {
      supportsMounting: false,
      supportsReconnection: true,
      supportsConcurrency: true,
      supportsEnvVars: true,
      supportsWorkingDirectory: true,
      supportsTimeout: true,
      supportsStreaming: true,
      supportsStdin: true,
      supportsCloseStdin: true,
      defaultCommandTimeout: 30_000,
    },
    testTimeout: 120_000,
  });

  // The suite can create more than one filesystem (its lifecycle tests make a second), so each one's sandbox is kept.
  const fsSandboxes: LambdaMicrovmSandbox[] = [];
  createFilesystemTestSuite({
    suiteName: 'LambdaMicrovmFilesystem Conformance',
    createFilesystem: () => {
      const sandbox = new LambdaMicrovmSandbox(options({ id: uniqueId('fs-conformance') }));
      fsSandboxes.push(sandbox);
      return sandbox.filesystem;
    },
    cleanupFilesystem: async () => {
      await Promise.all(fsSandboxes.splice(0).map(sandbox => sandbox._destroy()));
    },
    capabilities: {
      supportsAppend: true,
      supportsBinaryFiles: true,
      supportsForceDelete: true,
      supportsOverwrite: true,
      supportsEmptyDirectories: true,
      deleteThrowsOnMissing: true,
      supportsConcurrency: true,
      supportsPermissions: false,
      supportsMounting: false,
    },
    testTimeout: 120_000,
  });
}
