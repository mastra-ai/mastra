/**
 * The shared workspace conformance suites, run against the provider with the fake control plane and a real sandboxd per
 * VM on this host. File paths are put under a temporary directory (the fake's rooting proxy); commands run on the host.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFilesystemTestSuite, createSandboxTestSuite } from '@internal/workspace-test-utils';
import { afterAll } from 'vitest';
import { createFakeLambdaMicrovms } from '../testing/fake-lambda-microvms';
import { InMemoryMicrovmRegistry, LambdaMicrovmSandbox } from './index';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lambda-microvms-conformance-')));
const files = createFakeLambdaMicrovms({ root });
const commands = createFakeLambdaMicrovms();
const registry = new InMemoryMicrovmRegistry();
let n = 0;

afterAll(() => {
  files.close();
  commands.close();
  fs.rmSync(root, { recursive: true, force: true });
});

createFilesystemTestSuite({
  suiteName: 'LambdaMicrovmFilesystem Conformance (fake control plane, local sandboxd)',
  createFilesystem: () =>
    new LambdaMicrovmSandbox({ id: `fs-${++n}`, image: 'img', client: files.client, registry }).filesystem,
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
  testTimeout: 30_000,
});

createSandboxTestSuite({
  suiteName: 'LambdaMicrovmSandbox Conformance (fake control plane, local sandboxd)',
  createSandbox: options =>
    new LambdaMicrovmSandbox({
      id: `sandbox-${++n}`,
      image: 'img',
      client: commands.client,
      registry,
      ...(options?.env && { env: options.env }),
    }),
  cleanupSandbox: async sandbox => {
    await sandbox._destroy();
  },
  killSandboxExternally: async sandbox => {
    const id = (sandbox as LambdaMicrovmSandbox).microvmId;
    if (id) commands.endOnItsOwn(id);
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
  testTimeout: 60_000,
});
