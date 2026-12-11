/**
 * E2B Sandbox Provider Tests
 *
 * Tests E2B-specific functionality including:
 * - Constructor options and ID generation
 * - Race condition prevention in start()
 * - Template handling
 * - Environment variable handling
 * - Mount operations (S3, GCS)
 * - Marker file handling
 * - Mount reconciliation
 *
 * Based on the Workspace Filesystem & Sandbox Test Plan.
 */

import { createSandboxLifecycleTests, createMountOperationsTests } from '@internal/workspace-test-utils';
import { SandboxError, SandboxUnsupportedFeatureError } from '@mastra/core/workspace';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';

import { createRepoTemplate } from '../utils/repo-template';
import type { RepoTemplateOptions } from '../utils/repo-template';
import { createDefaultMountableTemplate } from '../utils/template';
import type { NamedTemplateSpec } from '../utils/template';
import { E2BSandbox } from './index';

/** Access to a public repo: a clone URL and no credential. */
const repoAccess = (cloneUrl: string) => async () => ({ cloneUrl });

/** Make the github.com head lookup (REST API) report a fixed sha. */
function mockHead(sha: string): void {
  fetchMock.mockImplementation(async () => new Response(`${sha}\n`, { status: 200 }));
}

/**
 * Resolve a repo template to its named form. Repo templates are always
 * deferred, and the ladder under test is identical once a spec resolves.
 */
async function resolveRepoTemplate(options: RepoTemplateOptions): Promise<NamedTemplateSpec> {
  const spec = createRepoTemplate(options);
  if (!spec) throw new Error('expected a repo template spec');
  return await spec.resolveSpec();
}

// Use vi.hoisted to define the mock before vi.mock is hoisted
const { mockSandbox, createMockSandboxApi, resetMockDefaults, createMockCommandHandle } = vi.hoisted(() => {
  let nextMockPid = 1000;

  /**
   * Create a mock E2B CommandHandle for background process spawning.
   * Emits data through the onStdout/onStderr callbacks when wait() is called
   * (not synchronously — the deferred reference pattern in E2BProcessManager
   * means the handle variable isn't assigned until after commands.run resolves).
   */
  const createMockCommandHandle = (
    result: { exitCode: number; stdout: string; stderr: string },
    opts?: { onStdout?: (data: string) => void; onStderr?: (data: string) => void },
  ) => {
    return {
      pid: nextMockPid++,
      wait: vi.fn().mockImplementation(async () => {
        // Emit data just before resolving (handle is assigned by now)
        if (result.stdout && opts?.onStdout) opts.onStdout(result.stdout);
        if (result.stderr && opts?.onStderr) opts.onStderr(result.stderr);
        return result;
      }),
      kill: vi.fn().mockResolvedValue(true),
    };
  };

  /**
   * Default mock implementation for commands.run that handles both
   * foreground and background modes.
   */
  const createDefaultRunMock = () =>
    vi.fn().mockImplementation((_cmd: string, opts?: any) => {
      const result = { exitCode: 0, stdout: '', stderr: '' };
      if (opts?.background) {
        return Promise.resolve(createMockCommandHandle(result, opts));
      }
      return Promise.resolve(result);
    });

  const mockSandbox = {
    sandboxId: 'mock-sandbox-id',
    getHost: vi.fn((port: number) => `${port}-mock-sandbox-id.e2b.app`),
    commands: {
      run: createDefaultRunMock(),
      list: vi.fn().mockResolvedValue([]),
      kill: vi.fn().mockResolvedValue(true),
      sendStdin: vi.fn().mockResolvedValue(undefined),
    },
    files: {
      write: vi.fn().mockResolvedValue(undefined),
      read: vi.fn().mockResolvedValue(''),
      list: vi.fn().mockResolvedValue([]),
    },
    kill: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn().mockResolvedValue(true),
  };

  // Create a mock template builder with chainable methods
  const createMockTemplateBuilder = () => {
    const builder = {
      templateId: 'mock-template-id',
      fromTemplate: vi.fn().mockReturnThis(),
      fromUbuntuImage: vi.fn().mockReturnThis(),
      aptInstall: vi.fn().mockReturnThis(),
      runCmd: vi.fn().mockReturnThis(),
      setEnvs: vi.fn().mockReturnThis(),
    };
    return builder;
  };

  // Template is both a function and an object with static methods
  const createMockTemplate = () => {
    const templateFn = vi.fn().mockImplementation(() => createMockTemplateBuilder());
    // Add static methods
    templateFn.exists = vi.fn().mockResolvedValue(false);
    templateFn.build = vi.fn().mockResolvedValue({ templateId: 'mock-template-id' });
    templateFn.buildInBackground = vi
      .fn()
      .mockResolvedValue({ templateId: 'mock-template-id', buildId: 'mock-build-id' });
    return templateFn;
  };

  const createMockSandboxApi = () => ({
    Sandbox: {
      create: vi.fn().mockResolvedValue(mockSandbox),
      connect: vi.fn().mockResolvedValue(mockSandbox),
      getInfo: vi.fn().mockResolvedValue({ sandboxId: 'mock-sandbox-id', metadata: {}, state: 'running' }),
      list: vi.fn().mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([]),
      }),
      pause: vi.fn().mockResolvedValue(true),
      kill: vi.fn().mockResolvedValue(true),
    },
    Template: createMockTemplate(),
  });

  /**
   * Re-apply default mock implementations.
   * vi.clearAllMocks() only clears call tracking, not implementations.
   * Tests that override mocks with mockResolvedValue/mockReturnValue leak
   * those overrides into subsequent tests. This function restores defaults.
   */
  const resetMockDefaults = async () => {
    const { Sandbox, Template } = await import('e2b');
    (Sandbox.create as any).mockResolvedValue(mockSandbox);
    (Sandbox.connect as any).mockResolvedValue(mockSandbox);
    ((Sandbox as any).getInfo as any).mockResolvedValue({
      sandboxId: 'mock-sandbox-id',
      metadata: {},
      state: 'running',
    });
    (Sandbox.list as any).mockReturnValue({
      nextItems: vi.fn().mockResolvedValue([]),
    });
    ((Sandbox as any).pause as any).mockResolvedValue(true);
    ((Sandbox as any).kill as any).mockResolvedValue(true);
    (Template.exists as any).mockResolvedValue(false);
    (Template.build as any).mockResolvedValue({ templateId: 'mock-template-id' });
    ((Template as any).buildInBackground as any).mockResolvedValue({
      templateId: 'mock-template-id',
      buildId: 'mock-build-id',
    });
    // Default run mock handles both foreground and background modes
    mockSandbox.commands.run.mockImplementation((_cmd: string, opts?: any) => {
      const result = { exitCode: 0, stdout: '', stderr: '' };
      if (opts?.background) {
        return Promise.resolve(createMockCommandHandle(result, opts));
      }
      return Promise.resolve(result);
    });
    mockSandbox.commands.list.mockResolvedValue([]);
    mockSandbox.commands.kill.mockResolvedValue(true);
    mockSandbox.commands.sendStdin.mockResolvedValue(undefined);
    mockSandbox.files.write.mockResolvedValue(undefined);
    mockSandbox.files.read.mockResolvedValue('');
    mockSandbox.files.list.mockResolvedValue([]);
    mockSandbox.kill.mockResolvedValue(undefined);
    mockSandbox.getHost.mockImplementation((port: number) => `${port}-mock-sandbox-id.e2b.app`);
    nextMockPid = 1000;
  };

  return { mockSandbox, createMockSandboxApi, resetMockDefaults, createMockCommandHandle };
});

// Mock the E2B SDK
vi.mock('e2b', () => createMockSandboxApi());

// Repo templates resolve a github.com head sha through the GitHub REST API.
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

describe('E2BSandbox', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  describe('Constructor & Options', () => {
    it('generates unique id if not provided', () => {
      const sandbox1 = new E2BSandbox();
      const sandbox2 = new E2BSandbox();

      expect(sandbox1.id).toMatch(/^e2b-sandbox-/);
      expect(sandbox2.id).toMatch(/^e2b-sandbox-/);
      expect(sandbox1.id).not.toBe(sandbox2.id);
    });

    it('uses provided id', () => {
      const sandbox = new E2BSandbox({ id: 'my-sandbox' });

      expect(sandbox.id).toBe('my-sandbox');
    });

    it('default timeout is 5 minutes', () => {
      const sandbox = new E2BSandbox();

      // Access private timeout field
      expect((sandbox as any).timeout).toBe(300_000);
    });

    it('has correct provider and name', () => {
      const sandbox = new E2BSandbox();

      expect(sandbox.provider).toBe('e2b');
      expect(sandbox.name).toBe('E2BSandbox');
    });

    it('performs no template I/O at construction; resolution happens on create', async () => {
      const { Template } = await import('e2b');
      const sandbox = new E2BSandbox();

      // Construction is pure: no network calls, no builds.
      expect(Template.exists).not.toHaveBeenCalled();
      expect(Template.build).not.toHaveBeenCalled();

      await sandbox.start();
      // Default template resolution ran during create().
      expect(Template.exists).toHaveBeenCalled();
    });

    it('a reconnect-only start never resolves or builds templates', async () => {
      const { Sandbox, Template } = await import('e2b');
      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-1', state: 'running' }]),
      });

      const sandbox = new E2BSandbox({
        id: 'resume-only',
        template: createRepoTemplate({ getRepositoryAccess: repoAccess('https://github.com/octocat/hello.git') }),
      });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('connected');
      expect(Template.exists).not.toHaveBeenCalled();
      expect(Template.build).not.toHaveBeenCalled();
    });

    it('a deferred repo spec pins its name to the resolved head at create time', async () => {
      const { Sandbox, Template } = await import('e2b');
      const { repoTemplateRef } = await import('../utils/repo-template');
      const head = 'd'.repeat(40);
      mockHead(head);
      (Sandbox.list as any).mockReturnValue({ nextItems: vi.fn().mockResolvedValue([]) });
      (Template.exists as any).mockResolvedValue(true);
      (Sandbox.create as any).mockResolvedValue(mockSandbox);

      const sandbox = new E2BSandbox({
        id: 'deferred-1',
        template: createRepoTemplate({
          getRepositoryAccess: repoAccess('https://github.com/octocat/hello.git'),
        }),
      });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe(
        repoTemplateRef({ cloneUrl: 'https://github.com/octocat/hello.git', sha: head }),
      );
    });
  });

  describe('Named template fallback ladder', () => {
    const namedSpec = () => {
      mockHead('a'.repeat(40));
      return resolveRepoTemplate({
        getRepositoryAccess: repoAccess('https://github.com/octocat/hello.git'),
        setupCommand: 'pnpm install',
      });
    };

    it('boots from the stale current build and rebuilds the missing sha ref in the background', async () => {
      const { Sandbox, Template } = await import('e2b');
      mockHead('b'.repeat(40));
      const spec = await resolveRepoTemplate({
        getRepositoryAccess: repoAccess('https://github.com/octocat/stale-first.git'),
        setupCommand: 'pnpm install',
      });
      // The exact sha tag doesn't exist yet, but a previous build does.
      (Template.exists as any).mockImplementation(async (ref: string) => ref === spec.staleRef);

      const sandbox = new E2BSandbox({ id: 'stale-1', template: spec });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      // Boots from the previous build immediately — no blocking build.
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe(spec.staleRef);
      expect(Template.build).not.toHaveBeenCalled();
      // The fresh sha ref rebuilds in the background, moving `current`.
      expect((Template as any).buildInBackground).toHaveBeenCalledTimes(1);
      const [, ref, opts] = ((Template as any).buildInBackground as any).mock.calls[0]!;
      expect(ref).toBe(spec.ref);
      expect(opts).toMatchObject({ tags: ['current'] });
    });

    it('dedupes background rebuild triggers for the same ref', async () => {
      const { Template } = await import('e2b');
      mockHead('c'.repeat(40));
      const spec = await resolveRepoTemplate({
        getRepositoryAccess: repoAccess('https://github.com/octocat/stale-dedupe.git'),
        setupCommand: 'pnpm install',
      });
      (Template.exists as any).mockImplementation(async (ref: string) => ref === spec.staleRef);

      await new E2BSandbox({ id: 'stale-2a', template: spec }).start();
      await new E2BSandbox({ id: 'stale-2b', template: spec }).start();

      expect((Template as any).buildInBackground).toHaveBeenCalledTimes(1);
    });

    it('falls back to the named workspace-base template when the aliased build fails', async () => {
      const { Sandbox, Template } = await import('e2b');
      (Template.exists as any).mockResolvedValue(false);
      (Template.build as any)
        .mockRejectedValueOnce(new Error('BuildError: clone failed'))
        .mockResolvedValueOnce({ templateId: 'fallback-template-id' });

      const sandbox = new E2BSandbox({ id: 'ladder-1', template: await namedSpec() });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe('fallback-template-id');
    });

    it('a sized repo template that falls back builds the default template at the same size', async () => {
      const { Sandbox, Template } = await import('e2b');
      mockHead('d'.repeat(40));
      const spec = await resolveRepoTemplate({
        getRepositoryAccess: repoAccess('https://github.com/octocat/sized.git'),
        memoryMB: 2048,
      });
      (Template.exists as any).mockResolvedValue(false);
      (Template.build as any)
        .mockRejectedValueOnce(new Error('BuildError: clone failed'))
        .mockResolvedValueOnce({ templateId: 'sized-default-id' });

      const sandbox = new E2BSandbox({ id: 'sized-fallback', template: spec });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe('sized-default-id');
      // The default build carried the requested size — a 2 GB session's
      // setup must not land in a 1 GB fallback and OOM.
      const [, defaultId, buildOpts] = (Template.build as any).mock.calls[1]!;
      expect(buildOpts).toMatchObject({ cpuCount: 2, memoryMB: 2048 });
      // Sized defaults are their own template, distinct from the unsized one.
      expect(defaultId).not.toBe(createDefaultMountableTemplate().id);
      expect(defaultId).toBe(createDefaultMountableTemplate({ memoryMB: 2048 }).id);
    });

    it('retries on the fallback when creating from a registered-but-broken name 404s', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await namedSpec();
      // E2B keeps a FAILED build's name visible to Template.exists.
      (Template.exists as any).mockResolvedValue(true);
      (Sandbox.create as any)
        .mockRejectedValueOnce(new Error("404: tag 'default' does not exist for template"))
        .mockResolvedValueOnce(mockSandbox);
      (Template.build as any).mockResolvedValue({ templateId: 'fallback-template-id' });

      const sandbox = new E2BSandbox({ id: 'ladder-2', template: spec });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe(spec.ref);
      // exists(true) for the fallback name too -> retried on the name itself
      expect((Sandbox.create as any).mock.calls[1]![0]).not.toBe(spec.ref);
      expect((sandbox as any)._resolvedTemplateId).not.toBe(spec.ref);
    });

    it('lands on the default mountable template when the repo ref is broken', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await namedSpec();
      (Template.exists as any).mockResolvedValue(true);
      (Sandbox.create as any)
        .mockRejectedValueOnce(new Error('404: template not found'))
        .mockResolvedValueOnce(mockSandbox);

      const sandbox = new E2BSandbox({ id: 'ladder-3', template: spec });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      const calls = (Sandbox.create as any).mock.calls.map((c: unknown[]) => c[0]);
      // Rung identity: repo ref -> default mountable id (repo specs carry no
      // named fallback).
      expect(calls[0]).toBe(spec.ref);
      expect(calls[1]).toBe(createDefaultMountableTemplate().id);
      // Cache coherence: the template that actually produced a sandbox is
      // cached, so a later create on this instance reuses it instead of
      // re-walking the ladder from the broken name.
      expect((sandbox as any)._resolvedTemplateId).toBe(calls[1]);

      // `_stop()` is the status-managed stop seam (public stop() is the raw
      // provider impl); the VM is gone, so the next start must create again.
      await (sandbox as any)._stop();
      (Sandbox.list as any).mockReturnValue({ nextItems: vi.fn().mockResolvedValue([]) });
      await sandbox.start();
      const later = (Sandbox.create as any).mock.calls.map((c: unknown[]) => c[0]);
      expect(later[2]).toBe(calls[1]);
    });

    it('force-rebuilds a registered-but-broken default name as terminal recovery', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await namedSpec();
      // Both the repo ref and the default name are registered (failed
      // builds) and 404 on create; the terminal recovery force-rebuilds the
      // default and succeeds.
      (Template.exists as any).mockResolvedValue(true);
      (Sandbox.create as any)
        .mockRejectedValueOnce(new Error('404: template not found'))
        .mockRejectedValueOnce(new Error('404: template not found'))
        .mockResolvedValue(mockSandbox);
      (Template.build as any).mockResolvedValue({ templateId: 'rebuilt-default-id' });

      const sandbox = new E2BSandbox({ id: 'ladder-6', template: spec });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      const calls = (Sandbox.create as any).mock.calls.map((c: unknown[]) => c[0]);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toBe('rebuilt-default-id');
      expect((sandbox as any)._resolvedTemplateId).toBe('rebuilt-default-id');
    });

    it('a raw TemplateBuilder fallback whose build fails still reaches the default template', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await namedSpec();
      const builderFallback = { ...spec, fallbackTemplate: { runCmd: () => ({}) } as never };
      (Template.exists as any).mockResolvedValue(false);
      (Template.build as any)
        .mockRejectedValueOnce(new Error('BuildError: named build failed'))
        .mockRejectedValueOnce(new Error('BuildError: builder fallback failed'))
        .mockResolvedValueOnce({ templateId: 'default-template-id' });

      const sandbox = new E2BSandbox({ id: 'ladder-5', template: builderFallback });
      const result = await sandbox.start();

      expect(result?.outcome).toBe('created');
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe('default-template-id');
    });

    it('propagates non-404 create errors without retrying on another template', async () => {
      const { Sandbox, Template } = await import('e2b');
      (Template.exists as any).mockResolvedValue(true);
      (Sandbox.create as any).mockRejectedValue(new Error('401: unauthorized'));

      const sandbox = new E2BSandbox({ id: 'ladder-4', template: await namedSpec() });

      await expect(sandbox.start()).rejects.toThrow(/unauthorized/);
      expect(Sandbox.create as any).toHaveBeenCalledTimes(1);
    });
  });

  describe('Named template fail-closed (fallbackTemplate: false)', () => {
    const failClosedSpec = async (repo: string): Promise<NamedTemplateSpec> => {
      mockHead('e'.repeat(40));
      const spec = await resolveRepoTemplate({
        getRepositoryAccess: repoAccess(`https://github.com/octocat/${repo}.git`),
        setupCommand: 'pnpm install',
      });
      return { ...spec, fallbackTemplate: false };
    };

    it('rejects start() with the build error instead of falling back', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await failClosedSpec('fail-closed-build');
      (Template.exists as any).mockResolvedValue(false);
      (Template.build as any).mockRejectedValue(new Error('BuildError: setup failed'));

      const sandbox = new E2BSandbox({ id: 'fail-closed-1', template: spec });

      await expect(sandbox.start()).rejects.toThrow(/setup failed/);
      expect(Template.build as any).toHaveBeenCalledTimes(1);
      expect((Template.build as any).mock.calls[0]![1]).toBe(spec.ref);
      expect(Sandbox.create as any).not.toHaveBeenCalled();
      expect((sandbox as any)._resolvedTemplateId).toBeUndefined();
    });

    it('retries the named build on the next start after rejecting', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await failClosedSpec('fail-closed-retry');
      (Template.exists as any).mockResolvedValue(false);
      (Template.build as any)
        .mockRejectedValueOnce(new Error('BuildError: setup failed'))
        .mockResolvedValueOnce({ templateId: 'named-template-id' });

      const sandbox = new E2BSandbox({ id: 'fail-closed-2', template: spec });
      await expect(sandbox.start()).rejects.toThrow(/setup failed/);

      await sandbox.start();
      expect(Template.build as any).toHaveBeenCalledTimes(2);
      expect((Template.build as any).mock.calls[1]![1]).toBe(spec.ref);
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe(spec.ref);
    });

    it('rejects start() when creating from a registered-but-broken ref 404s', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await failClosedSpec('fail-closed-404');
      (Template.exists as any).mockResolvedValue(true);
      (Sandbox.create as any).mockRejectedValueOnce(new Error("404: tag 'default' does not exist for template"));

      const sandbox = new E2BSandbox({ id: 'fail-closed-3', template: spec });

      await expect(sandbox.start()).rejects.toThrow(/404/);
      expect(Sandbox.create as any).toHaveBeenCalledTimes(1);
      expect((Sandbox.create as any).mock.calls[0]![0]).toBe(spec.ref);
      expect(Template.build as any).not.toHaveBeenCalled();
      expect((sandbox as any)._resolvedTemplateId).toBeUndefined();
    });

    it('applies to a deferred spec whose resolved spec disables fallback', async () => {
      const { Sandbox, Template } = await import('e2b');
      const spec = await failClosedSpec('fail-closed-deferred');
      (Template.exists as any).mockResolvedValue(true);
      (Sandbox.create as any).mockRejectedValueOnce(new Error('404: template not found'));

      const sandbox = new E2BSandbox({ id: 'fail-closed-4', template: { resolveSpec: async () => spec } });

      await expect(sandbox.start()).rejects.toThrow(/404/);
      expect(Sandbox.create as any).toHaveBeenCalledTimes(1);
      expect(Template.build as any).not.toHaveBeenCalled();
    });
  });

  describe('Start - Race Condition Prevention', () => {
    it('concurrent start() calls return same promise', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox();

      // Start two concurrent calls
      const promise1 = sandbox._start();
      const promise2 = sandbox._start();

      const [result1, result2] = await Promise.all([promise1, promise2]);

      // Both promises should resolve to the same value (void)
      expect(result1).toBe(result2);

      // create should only be called once
      expect(Sandbox.create).toHaveBeenCalledTimes(1);
    });

    it('start() is idempotent when already running', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox();

      await sandbox._start();
      expect(Sandbox.create).toHaveBeenCalledTimes(1);

      // Second start should not create another sandbox
      await sandbox._start();
      expect(Sandbox.create).toHaveBeenCalledTimes(1);
    });

    it('status transitions through starting to running', async () => {
      const sandbox = new E2BSandbox();

      expect(sandbox.status).toBe('pending');

      await sandbox._start();

      expect(sandbox.status).toBe('running');
    });
  });

  describe('Start - Sandbox Creation', () => {
    it('creates new sandbox if none exists', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox();

      await sandbox._start();

      expect(Sandbox.create).toHaveBeenCalled();
    });

    it('uses lifecycle onTimeout pause for sandbox persistence', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox();

      await sandbox._start();

      expect(Sandbox.create).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          lifecycle: { onTimeout: 'pause' },
        }),
      );
    });

    it('forwards a custom lifecycle to Sandbox.create', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox({ lifecycle: { onTimeout: 'kill' } });

      await sandbox._start();

      expect(Sandbox.create).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          lifecycle: { onTimeout: 'kill' },
        }),
      );
    });

    it('stores mastra-sandbox-id in metadata', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox({ id: 'test-id' });

      await sandbox._start();

      expect(Sandbox.create).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          metadata: expect.objectContaining({
            'mastra-sandbox-id': 'test-id',
          }),
        }),
      );
    });

    it('forwards network options to Sandbox.create', async () => {
      const { Sandbox } = await import('e2b');
      const network = {
        rules: {
          'api.example.com': [
            {
              transform: {
                headers: { Authorization: 'Bearer token' },
              },
            },
          ],
        },
      };
      const sandbox = new E2BSandbox({ network });

      await sandbox._start();

      expect(Sandbox.create).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ network }));
    });

    it('reconnects to existing sandbox by metadata', async () => {
      const { Sandbox } = await import('e2b');

      // Mock finding existing sandbox
      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox', state: 'running' }]),
      });

      const sandbox = new E2BSandbox({ id: 'existing-id' });
      await sandbox._start();

      expect(Sandbox.connect).toHaveBeenCalledWith('existing-sandbox', expect.any(Object));
    });

    it('forwards the configured timeout when reconnecting to an existing sandbox by metadata', async () => {
      const { Sandbox } = await import('e2b');

      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox', state: 'paused' }]),
      });

      const sandbox = new E2BSandbox({ id: 'existing-id', timeout: 900_000 });
      await sandbox._start();

      // Regression (#24621): without timeoutMs the e2b SDK falls back to its
      // 5-minute default, so a resumed sandbox always came back with a 5-minute
      // window regardless of the configured timeout.
      expect(Sandbox.connect).toHaveBeenCalledWith('existing-sandbox', expect.objectContaining({ timeoutMs: 900_000 }));
    });

    it('forwards the default timeout when reconnecting to an existing sandbox by metadata', async () => {
      const { Sandbox } = await import('e2b');

      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox', state: 'paused' }]),
      });

      const sandbox = new E2BSandbox({ id: 'existing-id' });
      await sandbox._start();

      expect(Sandbox.connect).toHaveBeenCalledWith('existing-sandbox', expect.objectContaining({ timeoutMs: 300_000 }));
    });

    it("reports outcome 'created' when a new sandbox is created", async () => {
      const sandbox = new E2BSandbox();

      await expect(sandbox._start()).resolves.toEqual({ outcome: 'created' });
    });

    it("reports outcome 'connected' when reconnecting to an existing sandbox", async () => {
      const { Sandbox } = await import('e2b');
      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox', state: 'running' }]),
      });

      const sandbox = new E2BSandbox({ id: 'existing-id' });

      await expect(sandbox._start()).resolves.toEqual({ outcome: 'connected' });
    });

    it("reports outcome 'connected' when re-acquiring with an attached instance (find returns it, no API calls)", async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox();
      await sandbox._start();
      const createCalls = (Sandbox.create as any).mock.calls.length;
      const listCalls = (Sandbox.list as any).mock.calls.length;

      // Force a re-acquisition (the base wrapper's already-running shortcut
      // would otherwise skip it): the attached instance short-circuits find(),
      // so no list/create round-trips happen and the outcome is 'connected'.
      (sandbox as any).status = 'stopped';
      await expect(sandbox.start()).resolves.toEqual({ outcome: 'connected' });
      expect((Sandbox.create as any).mock.calls.length).toBe(createCalls);
      expect((Sandbox.list as any).mock.calls.length).toBe(listCalls);
    });
  });

  describe('Start - Preferred Provider Sandbox ID', () => {
    it('connects directly to the preferred sandbox without list() or create()', async () => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockResolvedValue({
        sandboxId: 'sbx_preferred',
        metadata: { 'mastra-sandbox-id': 'my-logical-id' },
        state: 'running',
      });
      (Sandbox.connect as any).mockResolvedValue({ ...mockSandbox, sandboxId: 'sbx_preferred' });

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_preferred' });
      await sandbox._start();

      expect((Sandbox as any).getInfo).toHaveBeenCalledWith('sbx_preferred', expect.any(Object));
      expect(Sandbox.connect).toHaveBeenCalledWith('sbx_preferred', expect.any(Object));
      expect(Sandbox.list).not.toHaveBeenCalled();
      expect(Sandbox.create).not.toHaveBeenCalled();
      expect(sandbox.sandboxId).toBe('sbx_preferred');
    });

    it('forwards the configured timeout when connecting to the preferred sandbox', async () => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockResolvedValue({
        sandboxId: 'sbx_preferred',
        metadata: { 'mastra-sandbox-id': 'my-logical-id' },
        state: 'paused',
      });
      (Sandbox.connect as any).mockResolvedValue({ ...mockSandbox, sandboxId: 'sbx_preferred' });

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_preferred', timeout: 900_000 });
      await sandbox._start();

      // Regression (#24621): the preferred-sandbox resume path also dropped the
      // configured timeout and fell back to the SDK's 5-minute default.
      expect(Sandbox.connect).toHaveBeenCalledWith('sbx_preferred', expect.objectContaining({ timeoutMs: 900_000 }));
    });

    it('attaches to a preferred sandbox that has no mastra-sandbox-id metadata', async () => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockResolvedValue({
        sandboxId: 'sbx_external',
        metadata: {},
        state: 'running',
      });

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_external' });
      await sandbox._start();

      expect(Sandbox.connect).toHaveBeenCalledWith('sbx_external', expect.any(Object));
      expect(Sandbox.create).not.toHaveBeenCalled();
    });

    it('falls through to logical-id discovery when the preferred sandbox is gone', async () => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockRejectedValue(new Error('sandbox "sbx_gone" was not found'));
      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'sbx_logical', state: 'running' }]),
      });

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_gone' });
      await sandbox._start();

      expect(Sandbox.list).toHaveBeenCalled();
      expect(Sandbox.connect).toHaveBeenCalledWith('sbx_logical', expect.any(Object));
      expect(Sandbox.create).not.toHaveBeenCalled();
    });

    it('falls through to create() when the preferred sandbox is gone and no logical match exists', async () => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockRejectedValue(new Error('sandbox "sbx_gone" was not found'));

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_gone' });
      await sandbox._start();

      expect(Sandbox.create).toHaveBeenCalled();
    });

    it.each([
      ['auth', '401 unauthorized: invalid API key'],
      ['rate limit', '429 too many requests'],
      ['timeout', 'request timed out: ETIMEDOUT'],
      ['network', 'getaddrinfo ENOTFOUND api.e2b.app'],
    ])('propagates %s errors without creating a new sandbox', async (_kind, message) => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockRejectedValue(new Error(message));

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_preferred' });
      await expect(sandbox._start()).rejects.toThrow(message);

      expect(Sandbox.list).not.toHaveBeenCalled();
      expect(Sandbox.create).not.toHaveBeenCalled();
    });

    it('refuses a preferred sandbox owned by a different logical id without connecting', async () => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockResolvedValue({
        sandboxId: 'sbx_foreign',
        metadata: { 'mastra-sandbox-id': 'someone-else' },
        state: 'paused',
      });

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_foreign' });
      await expect(sandbox._start()).rejects.toThrow(/belongs to logical sandbox id "someone-else"/);

      expect(Sandbox.connect).not.toHaveBeenCalled();
      expect(Sandbox.create).not.toHaveBeenCalled();
    });

    it('falls through when the preferred sandbox vanishes between getInfo and connect', async () => {
      const { Sandbox } = await import('e2b');
      ((Sandbox as any).getInfo as any).mockResolvedValue({
        sandboxId: 'sbx_racy',
        metadata: {},
        state: 'running',
      });
      (Sandbox.connect as any)
        .mockRejectedValueOnce(new Error('sandbox "sbx_racy" was not found'))
        .mockResolvedValue(mockSandbox);

      const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_racy' });
      await sandbox._start();

      expect(Sandbox.create).toHaveBeenCalled();
    });

    describe("reattach: 'required'", () => {
      it('throws SANDBOX_REATTACH_FAILED instead of discovering or creating when the preferred sandbox is gone', async () => {
        const { Sandbox } = await import('e2b');
        ((Sandbox as any).getInfo as any).mockRejectedValue(new Error('sandbox "sbx_gone" was not found'));
        (Sandbox.list as any).mockReturnValue({
          nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'sbx_logical', state: 'running' }]),
        });

        const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_gone', reattach: 'required' });
        const error = await sandbox._start().catch(e => e);

        expect(error).toBeInstanceOf(SandboxError);
        expect(error.code).toBe('SANDBOX_REATTACH_FAILED');
        expect(error.details).toMatchObject({ provider: 'e2b', sandboxId: 'sbx_gone', logicalId: 'my-logical-id' });
        expect(Sandbox.list).not.toHaveBeenCalled();
        expect(Sandbox.create).not.toHaveBeenCalled();
      });

      it('throws when the preferred sandbox vanishes between getInfo and connect', async () => {
        const { Sandbox } = await import('e2b');
        ((Sandbox as any).getInfo as any).mockResolvedValue({ sandboxId: 'sbx_racy', metadata: {}, state: 'running' });
        (Sandbox.connect as any).mockRejectedValueOnce(new Error('sandbox "sbx_racy" was not found'));

        const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_racy', reattach: 'required' });
        await expect(sandbox._start()).rejects.toMatchObject({ code: 'SANDBOX_REATTACH_FAILED' });
        expect(Sandbox.create).not.toHaveBeenCalled();
      });

      it('propagates non-gone errors unchanged', async () => {
        const { Sandbox } = await import('e2b');
        ((Sandbox as any).getInfo as any).mockRejectedValue(new Error('401 unauthorized: invalid API key'));

        const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_preferred', reattach: 'required' });
        const error = await sandbox._start().catch(e => e);
        expect(error).not.toBeInstanceOf(SandboxError);
        expect(error.message).toContain('401 unauthorized');
      });

      it('reattaches a live preferred sandbox', async () => {
        const { Sandbox } = await import('e2b');
        ((Sandbox as any).getInfo as any).mockResolvedValue({ sandboxId: 'sbx_live', metadata: {}, state: 'running' });

        const sandbox = new E2BSandbox({ id: 'my-logical-id', sandboxId: 'sbx_live', reattach: 'required' });
        await sandbox._start();

        expect(Sandbox.connect).toHaveBeenCalledWith('sbx_live', expect.any(Object));
        expect(Sandbox.create).not.toHaveBeenCalled();
      });

      it('creates normally when no sandboxId is set', async () => {
        const { Sandbox } = await import('e2b');
        const sandbox = new E2BSandbox({ id: 'my-logical-id', reattach: 'required' });
        await sandbox._start();
        expect(Sandbox.create).toHaveBeenCalled();
      });

      it('clone() inherits reattach', async () => {
        const { Sandbox } = await import('e2b');
        ((Sandbox as any).getInfo as any).mockRejectedValue(new Error('sandbox "sbx_child" was not found'));

        const parent = new E2BSandbox({ id: 'parent-id', reattach: 'required' });
        const child = parent.clone({ id: 'child-id', sandboxId: 'sbx_child' });
        await expect(child._start()).rejects.toMatchObject({ code: 'SANDBOX_REATTACH_FAILED' });
        expect(Sandbox.create).not.toHaveBeenCalled();
      });
    });

    it('exposes the resolved provider sandbox ID after create', async () => {
      const sandbox = new E2BSandbox({ id: 'my-logical-id' });
      expect(sandbox.sandboxId).toBeUndefined();

      await sandbox._start();

      expect(sandbox.sandboxId).toBe('mock-sandbox-id');
      const info = await sandbox.getInfo();
      expect(info.metadata?.sandboxId).toBe('mock-sandbox-id');
    });

    it('clone() does not inherit the parent preferred sandboxId but honors an explicit one', async () => {
      const { Sandbox } = await import('e2b');
      const parent = new E2BSandbox({ id: 'parent-id', sandboxId: 'sbx_parent' });

      const child = parent.clone({ id: 'child-id' });
      await child._start();
      expect((Sandbox as any).getInfo).not.toHaveBeenCalled();

      const reattached = parent.clone({ id: 'child2-id', sandboxId: 'sbx_child' });
      await reattached._start();
      expect((Sandbox as any).getInfo).toHaveBeenCalledWith('sbx_child', expect.any(Object));
      expect(Sandbox.connect).toHaveBeenCalledWith('sbx_child', expect.any(Object));
    });
  });

  describe('Start - Template Handling', () => {
    it('uses cached template if exists', async () => {
      const { Template } = await import('e2b');

      // Mock Template.exists to return true (template already cached)
      (Template.exists as any).mockResolvedValueOnce(true);

      const sandbox = new E2BSandbox();
      await sandbox._start();

      // Template.build should NOT be called when template already exists
      expect(Template.build).not.toHaveBeenCalled();
      expect(sandbox.status).toBe('running');
    });

    it('builds default template if not cached', async () => {
      const { Template } = await import('e2b');

      // Mock Template.exists to return false
      (Template.exists as any).mockResolvedValue(false);

      const sandbox = new E2BSandbox();
      await sandbox._start();

      // Template.build should be called to create the template
      expect(Template.build).toHaveBeenCalled();
    });

    it('custom template string is used as-is', async () => {
      const { Sandbox } = await import('e2b');

      const sandbox = new E2BSandbox({ template: 'my-custom-template' });
      await sandbox._start();

      // create should be called with the custom template ID
      expect(Sandbox.create).toHaveBeenCalledWith('my-custom-template', expect.any(Object));
    });
  });

  describe('Start - Mount Processing', () => {
    it('processes pending mounts after start', async () => {
      const sandbox = new E2BSandbox();

      // Add a mock filesystem before starting
      const mockFilesystem = {
        id: 'test-fs',
        name: 'TestFS',
        provider: 'test',
        status: 'ready',
        getMountConfig: () => ({ type: 's3', bucket: 'test' }),
      } as any;

      sandbox.mounts.add({ '/data': mockFilesystem });

      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      await sandbox._start();

      // After start, mount should be processed and state should be 'mounted' or 'error'
      const entry = sandbox.mounts.get('/data');
      expect(entry?.state).not.toBe('pending');
      // On success, the state should be 'mounted'
      expect(['mounted', 'error', 'unsupported']).toContain(entry?.state);
    });
  });

  describe('Environment Variables', () => {
    it('env vars not passed to Sandbox.create', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox({ env: { KEY: 'value' } });

      await sandbox._start();

      // create should NOT have envs option
      expect(Sandbox.create).toHaveBeenCalledWith(
        expect.any(String),
        expect.not.objectContaining({
          envs: expect.any(Object),
        }),
      );
    });

    it('env vars merged and passed per-command', async () => {
      const sandbox = new E2BSandbox({ env: { A: '1', B: '2' } });
      await sandbox._start();

      await sandbox.executeCommand('echo', ['test'], { env: { B: '3', C: '4' } });

      // executeCommand now goes through processes.spawn (background mode)
      expect(mockSandbox.commands.run).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          background: true,
          envs: expect.objectContaining({ A: '1', B: '3', C: '4' }),
        }),
      );
    });

    it('setEnv after construction reaches subsequent commands', async () => {
      // Regression: hosts install rotating credentials (e.g. GH_TOKEN) at
      // runtime; the value must reach every later exec, including when no
      // constructor env was passed.
      const sandbox = new E2BSandbox();
      await sandbox._start();

      sandbox.setEnv(env => ({ ...env, GH_TOKEN: 'tok_1' }));
      await sandbox.executeCommand('echo', ['test']);

      expect(mockSandbox.commands.run).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ envs: expect.objectContaining({ GH_TOKEN: 'tok_1' }) }),
      );

      sandbox.setEnv(env => ({ ...env, GH_TOKEN: 'tok_2' }));
      await sandbox.executeCommand('echo', ['test']);

      expect(mockSandbox.commands.run).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ envs: expect.objectContaining({ GH_TOKEN: 'tok_2' }) }),
      );
    });

    // The SDK's timeoutMs is a deadline on the output stream, not the process:
    // past it the process keeps running with nothing reading its output, and
    // dies unseen on its next write. Timeouts are enforced by killing instead.
    describe('timeouts', () => {
      const deadlines: number[] = [];
      const runForever = () => {
        const killed: number[] = [];
        deadlines.length = 0;
        mockSandbox.commands.run.mockImplementation(async (cmd: string, opts?: any) => {
          // The kill first stops what the process started; that script ends at once.
          if (cmd.startsWith('kill -STOP')) return { pid: 1, wait: async () => ({ exitCode: 0 }), kill: vi.fn() };
          deadlines.push(opts?.timeoutMs);
          return { pid: 4242, wait: () => new Promise(() => {}), kill: vi.fn() };
        });
        mockSandbox.commands.kill.mockImplementation(async (pid: number) => {
          killed.push(pid);
          return true;
        });
        return killed;
      };

      afterEach(() => {
        vi.useRealTimers();
      });

      it('stops a command run to completion at the timeout it was given', async () => {
        const killed = runForever();
        const sandbox = new E2BSandbox({ timeout: 900_000 });
        await sandbox._start();
        vi.useFakeTimers();

        void sandbox.executeCommand!('npm test', [], { timeout: 5_000 });
        await vi.advanceTimersByTimeAsync(4_999);
        expect(killed).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(killed).toEqual([4242]);
        // E2B stops it a little later on its own if the host is gone.
        expect(deadlines).toEqual([10_000]);
      });

      // The sandbox `timeout` is how long the VM lives, not how long a command may run.
      it("doesn't limit a command by the sandbox's lifetime", async () => {
        const killed = runForever();
        const sandbox = new E2BSandbox({ timeout: 60_000 });
        await sandbox._start();
        vi.useFakeTimers();

        void sandbox.executeCommand!('npm test');
        await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
        expect(killed).toEqual([]);
        expect(deadlines).toEqual([0]);
      });

      // A dev server started in the background is meant to keep running.
      it('gives a background process no default timeout', async () => {
        const killed = runForever();
        const sandbox = new E2BSandbox({ timeout: 900_000 });
        await sandbox._start();
        vi.useFakeTimers();

        await sandbox.processes.spawn('npm run dev');
        await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
        expect(killed).toEqual([]);
        expect(deadlines).toEqual([0]);
      });

      it('stops a background process at the timeout it was given', async () => {
        const killed = runForever();
        const sandbox = new E2BSandbox();
        await sandbox._start();
        vi.useFakeTimers();

        await sandbox.processes.spawn('npm test', { timeout: 180_000 });
        await vi.advanceTimersByTimeAsync(179_999);
        expect(killed).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(killed).toEqual([4242]);
        expect(deadlines).toEqual([185_000]);
      });
    });
  });

  describe('Stop/Destroy', () => {
    it('stop pauses the sandbox (snapshot-stop)', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await sandbox._stop();

      expect(mockSandbox.pause).toHaveBeenCalled();
      expect(mockSandbox.kill).not.toHaveBeenCalled();
      expect(sandbox.status).toBe('stopped');
    });

    it('stop propagates pause failure so callers do not assume the sandbox stopped', async () => {
      mockSandbox.pause.mockRejectedValueOnce(new Error('pause failed'));
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await expect(sandbox._stop()).rejects.toThrow('pause failed');
    });

    it('stop pauses a detached running sandbox by identity without resuming', async () => {
      const { Sandbox } = await import('e2b');
      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox-id', state: 'running' }]),
      });

      const sandbox = new E2BSandbox({ id: 'my-preview' });
      await sandbox.stop();

      expect((Sandbox as any).pause).toHaveBeenCalledWith('existing-sandbox-id', expect.any(Object));
      expect(Sandbox.connect).not.toHaveBeenCalled();
    });

    it('stop skips a detached sandbox that is already paused', async () => {
      const { Sandbox } = await import('e2b');
      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox-id', state: 'paused' }]),
      });

      const sandbox = new E2BSandbox({ id: 'my-preview' });
      await sandbox.stop();

      expect((Sandbox as any).pause).not.toHaveBeenCalled();
      expect(Sandbox.connect).not.toHaveBeenCalled();
    });

    it('destroy kills a detached sandbox by identity without resuming', async () => {
      const { Sandbox } = await import('e2b');
      (Sandbox.list as any).mockReturnValue({
        nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox-id', state: 'paused' }]),
      });

      const sandbox = new E2BSandbox({ id: 'my-preview' });
      await sandbox.destroy();

      expect((Sandbox as any).kill).toHaveBeenCalledWith('existing-sandbox-id', expect.any(Object));
      expect(Sandbox.connect).not.toHaveBeenCalled();
    });

    it('destroy kills sandbox', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await sandbox._destroy();

      expect(mockSandbox.kill).toHaveBeenCalled();
      expect(sandbox.status).toBe('destroyed');
    });

    it('destroy propagates kill failure so callers do not assume cleanup completed', async () => {
      mockSandbox.kill.mockRejectedValueOnce(new Error('kill failed'));
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await expect(sandbox._destroy()).rejects.toThrow('kill failed');
    });
  });

  describe('getInfo()', () => {
    it('returns SandboxInfo with all fields', async () => {
      const sandbox = new E2BSandbox({ id: 'test-id' });
      await sandbox._start();

      const info = await sandbox.getInfo();

      expect(info.id).toBe('test-id');
      expect(info.name).toBe('E2BSandbox');
      expect(info.provider).toBe('e2b');
      expect(info.status).toBe('running');
      expect(info.createdAt).toBeInstanceOf(Date);
      expect(info.mounts).toBeDefined();
    });
  });

  describe('getInstructions()', () => {
    it('returns description of sandbox environment', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      const instructions = sandbox.getInstructions();

      expect(instructions).toContain('sandbox');
    });
  });

  describe('isReady()', () => {
    it('returns false when stopped', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();
      await sandbox._stop();

      const ready = await sandbox.isReady();

      expect(ready).toBe(false);
    });
  });

  describe('instance accessor', () => {
    it('throws SandboxNotReadyError if not started', () => {
      const sandbox = new E2BSandbox();

      expect(() => sandbox.instance).toThrow();
    });

    it('returns E2B Sandbox instance when started', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      const instance = sandbox.instance;

      expect(instance).toBe(mockSandbox);
    });
  });

  describe('Command Execution', () => {
    it('executes command and returns result', async () => {
      const expectedResult = { exitCode: 0, stdout: 'hello\n', stderr: '' };
      mockSandbox.commands.run.mockImplementation((_cmd: string, opts?: any) => {
        if (opts?.background) {
          return Promise.resolve(createMockCommandHandle(expectedResult, opts));
        }
        return Promise.resolve(expectedResult);
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      const result = await sandbox.executeCommand('echo', ['hello']);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('hello\n');
      expect(result.success).toBe(true);
    });

    it('captures stderr', async () => {
      const expectedResult = { exitCode: 1, stdout: '', stderr: 'error message' };
      mockSandbox.commands.run.mockImplementation((_cmd: string, opts?: any) => {
        if (opts?.background) {
          return Promise.resolve(createMockCommandHandle(expectedResult, opts));
        }
        return Promise.resolve(expectedResult);
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      const result = await sandbox.executeCommand('sh', ['-c', 'echo error >&2']);

      expect(result.stderr).toContain('error message');
    });

    it('returns non-zero exit code for failing command', async () => {
      const expectedResult = { exitCode: 1, stdout: '', stderr: '' };
      mockSandbox.commands.run.mockImplementation((_cmd: string, opts?: any) => {
        if (opts?.background) {
          // E2B throws for non-zero exit codes in background mode
          const handle = createMockCommandHandle(expectedResult, opts);
          handle.wait.mockRejectedValue(Object.assign(new Error('exit code 1'), { exitCode: 1 }));
          return Promise.resolve(handle);
        }
        return Promise.resolve(expectedResult);
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      const result = await sandbox.executeCommand('exit', ['1']);

      expect(result.exitCode).toBe(1);
      expect(result.success).toBe(false);
    });

    it('respects cwd option', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await sandbox.executeCommand('pwd', [], { cwd: '/tmp' });

      // executeCommand now goes through processes.spawn (background mode)
      expect(mockSandbox.commands.run).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          background: true,
          cwd: '/tmp',
        }),
      );
    });

    it('closes stdin so commands that read it cannot hang', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // `rg`/`grep`/`cat` with no path argument read stdin. executeCommand runs to
      // completion and never feeds stdin, so leaving it attached would block the
      // command forever.
      await sandbox.executeCommand('rg', ['pattern', '--files-with-matches']);

      expect(mockSandbox.commands.run).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ background: true, stdin: false }),
      );
    });

    it('keeps stdin attached for processes.spawn so processes stay drivable', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await sandbox.processes.spawn('node server.js');

      expect(mockSandbox.commands.run).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ background: true, stdin: true }),
      );
    });

    it('rejects sendStdin on an ignore-mode process', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // Spawned with stdin detached, so there is no channel for input. Reject
      // like the local and Docker handles instead of posting an input RPC.
      const handle = await sandbox.processes.spawn('cat', { stdinMode: 'ignore' });

      await expect(handle.sendStdin('data\n')).rejects.toThrow(/stdin/i);
      expect(mockSandbox.commands.sendStdin).not.toHaveBeenCalled();
    });

    it('lists an exited process until its output has been read', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();
      mockSandbox.commands.list.mockResolvedValue([{ pid: 1, cmd: 'node', args: ['server.js'] }]);

      const handle = await sandbox.processes.spawn('echo done');
      await handle.wait();

      expect(await sandbox.processes.list()).toEqual([
        { pid: '1', command: 'node server.js', running: true },
        { pid: handle.pid, command: 'echo done', running: false, exitCode: 0 },
      ]);

      await sandbox.processes.get(handle.pid);
      expect(await sandbox.processes.list()).toEqual([{ pid: '1', command: 'node server.js', running: true }]);
    });

    it('defaults cwd to the configured workingDirectory', async () => {
      const sandbox = new E2BSandbox({ workingDirectory: '/srv/app' });
      await sandbox._start();

      await sandbox.executeCommand('pwd');

      expect(mockSandbox.commands.run).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ background: true, cwd: '/srv/app' }),
      );
      expect(sandbox.workingDirectory).toBe('/srv/app');
    });

    it('per-command cwd wins over the configured workingDirectory', async () => {
      const sandbox = new E2BSandbox({ workingDirectory: '/srv/app' });
      await sandbox._start();

      await sandbox.executeCommand('pwd', [], { cwd: '/tmp' });

      expect(mockSandbox.commands.run).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ background: true, cwd: '/tmp' }),
      );
    });

    it('omits cwd when neither cwd nor workingDirectory is set', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await sandbox.executeCommand('pwd');

      const [, runOpts] = mockSandbox.commands.run.mock.calls.at(-1)!;
      expect(runOpts.cwd).toBeUndefined();
      expect(sandbox.workingDirectory).toBeUndefined();
    });

    it('runs commands as the configured user', async () => {
      const sandbox = new E2BSandbox({ user: 'agent' });
      await sandbox._start();

      await sandbox.executeCommand('pwd');
      expect(mockSandbox.commands.run.mock.calls.at(-1)![1]).toMatchObject({ user: 'agent' });

      // Background processes run as the same user, and so does the kill script
      // that takes their tree down (another user could not signal them).
      const handle = await sandbox.processes.spawn('node server.js');
      expect(mockSandbox.commands.run.mock.calls.at(-1)![1]).toMatchObject({ user: 'agent' });

      // Record the call count first: re-reading the last call would find the
      // spawn above even if kill issued no cleanup command at all.
      const beforeKill = mockSandbox.commands.run.mock.calls.length;
      await handle.kill();

      const killCalls = mockSandbox.commands.run.mock.calls.slice(beforeKill);
      expect(killCalls).toHaveLength(1);
      expect(killCalls[0]![0]).toContain('pgrep -P');
      expect(killCalls[0]![1]).toMatchObject({ user: 'agent' });
    });

    it('leaves the user unset so the template default applies', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      await sandbox.executeCommand('pwd');

      const [, runOpts] = mockSandbox.commands.run.mock.calls.at(-1)!;
      expect(runOpts).not.toHaveProperty('user');
    });
  });
});

/**
 * Mount-related tests (unit tests with mocks)
 */
describe('E2BSandbox Mounting', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
    mockSandbox.commands.run.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '' });
  });

  // Mount property tests are covered by the shared conformance suite

  describe('Marker File Helpers', () => {
    it('markerFilename generates consistent filename', () => {
      const sandbox = new E2BSandbox();

      const filename1 = sandbox.mounts.markerFilename('/data/bucket');
      const filename2 = sandbox.mounts.markerFilename('/data/bucket');

      expect(filename1).toBe(filename2);
      expect(filename1).toMatch(/^mount-[a-z0-9]+$/);
    });

    it('markerFilename differs for different paths', () => {
      const sandbox = new E2BSandbox();

      const filename1 = sandbox.mounts.markerFilename('/data/bucket1');
      const filename2 = sandbox.mounts.markerFilename('/data/bucket2');

      expect(filename1).not.toBe(filename2);
    });
  });
});

/**
 * Additional unit tests for race conditions and edge cases
 */
describe('E2BSandbox Race Conditions', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('start() clears _startPromise after completion', async () => {
    const sandbox = new E2BSandbox();

    // Start and complete
    await sandbox._start();

    // Access private _startPromise via any
    const sandboxAny = sandbox as any;
    expect(sandboxAny._startPromise).toBeUndefined();
  });

  it('start() clears _startPromise after error', async () => {
    const { Sandbox } = await import('e2b');
    (Sandbox.create as any).mockRejectedValueOnce(new Error('Creation failed'));

    const sandbox = new E2BSandbox();

    await expect(sandbox._start()).rejects.toThrow('Creation failed');

    // _startPromise should be cleared even on error
    const sandboxAny = sandbox as any;
    expect(sandboxAny._startPromise).toBeUndefined();
  });
});

/**
 * Template handling edge cases
 */
describe('E2BSandbox Template Handling', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('rebuilds template on 404 error', async () => {
    const { Sandbox, Template } = await import('e2b');

    // Template.exists returns true initially (cached)
    (Template.exists as any).mockResolvedValue(true);

    // First call fails with 404 error (matching the implementation check), second succeeds
    let callCount = 0;
    (Sandbox.create as any).mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // Error message must include both '404' and 'not found' to trigger rebuild
        return Promise.reject(new Error('404 template not found'));
      }
      return Promise.resolve(mockSandbox);
    });

    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Template.build should be called to rebuild after 404
    expect(Template.build).toHaveBeenCalled();
    // And create should be called twice (retry after rebuild)
    expect(callCount).toBe(2);
  });

  it('forwards a custom lifecycle on the template rebuild retry', async () => {
    const { Sandbox, Template } = await import('e2b');

    (Template.exists as any).mockResolvedValue(true);

    let callCount = 0;
    (Sandbox.create as any).mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.reject(new Error('404 template not found'));
      }
      return Promise.resolve(mockSandbox);
    });

    const sandbox = new E2BSandbox({ lifecycle: { onTimeout: 'kill' } });
    await sandbox._start();

    expect(callCount).toBe(2);
    expect((Sandbox.create as any).mock.calls[1][1]).toMatchObject({ lifecycle: { onTimeout: 'kill' } });
  });

  it('custom template builder is built', async () => {
    const { Template } = await import('e2b');

    // Create a mock template builder
    const mockBuilder = {
      templateId: 'builder-template-id',
      aptInstall: vi.fn().mockReturnThis(),
    };

    const sandbox = new E2BSandbox({ template: mockBuilder as any });
    await sandbox._start();

    // Template.build should be called with the builder, a name, and connection opts
    expect(Template.build).toHaveBeenCalledWith(
      mockBuilder,
      expect.any(String), // template name
      expect.any(Object), // connection opts
    );
  });

  it('template function customizes base template', async () => {
    const { Template } = await import('e2b');

    // Template function that adds custom packages
    const aptInstallSpy = vi.fn().mockReturnThis();
    const templateFn = (base: any) => {
      // Replace aptInstall with spy so we can verify it was called
      base.aptInstall = aptInstallSpy;
      base.aptInstall(['curl', 'wget']);
      return base;
    };

    const sandbox = new E2BSandbox({ template: templateFn });
    await sandbox._start();

    // Template.build should be called (function creates customized builder)
    expect(Template.build).toHaveBeenCalled();

    // Verify the function's aptInstall was called on the base template
    expect(aptInstallSpy).toHaveBeenCalledWith(['curl', 'wget']);
  });
});

/**
 * Mount configuration unit tests
 */
describe('E2BSandbox Mount Configuration', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
    // Mock s3fs as installed
    mockSandbox.commands.run.mockImplementation((cmd: string) => {
      if (cmd.includes('which s3fs')) {
        return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/s3fs', stderr: '' });
      }
      if (cmd.includes('id -u')) {
        return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
      }
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });
  });

  it('S3 endpoint mount includes url, path style, and sigv4 options', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Mock filesystem with endpoint (S3-compatible like R2/MinIO)
    const mockFilesystem = {
      id: 'test-s3',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'auto',
        endpoint: 'https://account.r2.cloudflarestorage.com',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3');

    // Verify s3fs command includes endpoint options
    const calls = mockSandbox.commands.run.mock.calls;
    // Find the actual s3fs mount command (not 'which s3fs')
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3') && !call[0].includes('which'),
    );

    expect(s3fsMountCall).toBeDefined();
    if (s3fsMountCall) {
      expect(s3fsMountCall[0]).toContain('url=');
      expect(s3fsMountCall[0]).toContain('use_path_request_style');
      expect(s3fsMountCall[0]).toContain('sigv4');
      expect(s3fsMountCall[0]).toContain('passwd_file=');
      expect(s3fsMountCall[0]).toMatch(/uid=\d+/);
      expect(s3fsMountCall[0]).toMatch(/gid=\d+/);
    }
  });

  it('S3 readOnly includes ro option in mount command', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-ro',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
        readOnly: true,
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3-ro');

    const calls = mockSandbox.commands.run.mock.calls;
    // Find the actual s3fs mount command (not 'which s3fs')
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-ro') && !call[0].includes('which'),
    );

    expect(s3fsMountCall).toBeDefined();
    if (s3fsMountCall) {
      expect(s3fsMountCall[0]).toMatch(/\bro\b/);
    }
  });

  it('S3 prefix mount uses bucket:/prefix syntax in mount command', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-prefix',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
        prefix: 'workspace/data/',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3-prefix');

    const calls = mockSandbox.commands.run.mock.calls;
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-prefix') && !call[0].includes('which'),
    );

    expect(s3fsMountCall).toBeDefined();
    if (s3fsMountCall) {
      expect(s3fsMountCall[0]).toContain('test-bucket:/workspace/data');
      expect(s3fsMountCall[0]).not.toContain('test-bucket:/workspace/data/');
    }
  });

  it('S3 mount passes region to s3fs as endpoint option', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-region',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'ap-northeast-1',
        endpoint: 'https://example.supabase.co/storage/v1/s3',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3-region');

    const calls = mockSandbox.commands.run.mock.calls;
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-region') && !call[0].includes('which'),
    );

    expect(s3fsMountCall).toBeDefined();
    if (s3fsMountCall) {
      expect(s3fsMountCall[0]).toContain('endpoint=ap-northeast-1');
    }
  });

  it('S3 mount throws when s3fs returns 0 but mountpoint check fails', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Override the default mock to make `mountpoint -q` fail (simulating
    // s3fs daemon dying after fork — the parent returns 0 but no mount attached).
    mockSandbox.commands.run.mockImplementation((cmd: string) => {
      if (cmd.includes('which s3fs')) {
        return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/s3fs', stderr: '' });
      }
      if (cmd.includes('id -u')) {
        return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
      }
      if (cmd.startsWith('mountpoint -q')) {
        return Promise.resolve({ exitCode: 32, stdout: '', stderr: '' });
      }
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });

    const mockFilesystem = {
      id: 'test-s3-silent-fail',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-silent');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a mountpoint/);
  });

  it('S3 mount rejects invalid region before invoking s3fs', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-bad-region',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us east 1; rm -rf /',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-bad-region');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid region/);
    expect(
      mockSandbox.commands.run.mock.calls.some(
        (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-bad-region'),
      ),
    ).toBe(false);
  });

  it('S3 mount rejects missing region (undefined) before invoking s3fs', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-no-region',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: undefined,
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-no-region');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid region/);
    expect(
      mockSandbox.commands.run.mock.calls.some(
        (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-no-region'),
      ),
    ).toBe(false);
  });

  it('S3 mount uses explicit owner uid/gid and skips the id probe', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-owner',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
        owner: { uid: 2001, gid: 2002 },
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3-owner');

    const calls = mockSandbox.commands.run.mock.calls;
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-owner') && !call[0].includes('which'),
    );

    expect(s3fsMountCall).toBeDefined();
    expect(s3fsMountCall?.[0]).toContain('uid=2001');
    expect(s3fsMountCall?.[0]).toContain('gid=2002');
    // The default user's uid/gid probe is skipped when an owner is configured
    expect(calls.some((call: any[]) => call[0] === 'id -u && id -g')).toBe(false);
  });

  it('S3 mount probes the default user uid/gid when no owner is set', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-probe',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3-probe');

    const calls = mockSandbox.commands.run.mock.calls;
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-probe') && !call[0].includes('which'),
    );

    expect(calls.some((call: any[]) => call[0] === 'id -u && id -g')).toBe(true);
    expect(s3fsMountCall?.[0]).toContain('uid=1000');
    expect(s3fsMountCall?.[0]).toContain('gid=1000');
  });
});

/**
 * S3 public bucket mount tests
 */
describe('E2BSandbox S3 Public Bucket Mount', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
    mockSandbox.commands.run.mockImplementation((cmd: string) => {
      if (cmd.includes('which s3fs')) {
        return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/s3fs', stderr: '' });
      }
      if (cmd.includes('id -u')) {
        return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
      }
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });
  });

  it('S3 public bucket includes public_bucket=1 in mount command', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Mock filesystem without credentials (public bucket)
    const mockFilesystem = {
      id: 'test-s3-public',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'public-bucket',
        region: 'us-east-1',
        // No accessKeyId/secretAccessKey
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3-public');

    const calls = mockSandbox.commands.run.mock.calls;
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-public') && !call[0].includes('which'),
    );

    expect(s3fsMountCall).toBeDefined();
    if (s3fsMountCall) {
      expect(s3fsMountCall[0]).toContain('public_bucket=1');
    }
  });

  it('S3 mount uses path-specific credentials file to avoid concurrent mount races', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-creds',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/s3-creds');

    const calls = mockSandbox.commands.run.mock.calls;
    // Mount command should reference a path-specific credentials file (not the shared /tmp/.passwd-s3fs)
    const s3fsMountCall = calls.find(
      (call: any[]) => call[0].includes('s3fs') && call[0].includes('/data/s3-creds') && !call[0].includes('which'),
    );
    expect(s3fsMountCall).toBeDefined();
    if (s3fsMountCall) {
      // Must use a hash-suffixed path, not the generic shared path
      expect(s3fsMountCall[0]).toMatch(/passwd_file=\/tmp\/\.passwd-s3fs-[a-f0-9]+/);
      expect(s3fsMountCall[0]).not.toContain('passwd_file=/tmp/.passwd-s3fs\n');
      expect(s3fsMountCall[0]).not.toMatch(/passwd_file=\/tmp\/\.passwd-s3fs\b(?!-)/);
    }
  });

  it('S3 mount uses session token credentials via env file and use_session_token', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-sts',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'ASIAKEY',
        secretAccessKey: 'secret',
        sessionToken: 'tok/en+value',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-sts');
    expect(result.success).toBe(true);

    const writeCall = mockSandbox.files.write.mock.calls.find((call: any[]) =>
      String(call[0]).startsWith('/tmp/.passwd-s3fs-'),
    );
    expect(writeCall).toBeDefined();
    const [credentialsPath, content] = writeCall!;
    expect(content).toContain('export AWSACCESSKEYID=ASIAKEY');
    expect(content).toContain('export AWSSECRETACCESSKEY=secret');
    expect(content).toContain("export AWSSESSIONTOKEN='tok/en+value'");
    expect(content).toContain("export AWS_SESSION_TOKEN='tok/en+value'");

    const calls = mockSandbox.commands.run.mock.calls.map((call: any[]) => call[0] as string);
    const mountCmd = calls.find(cmd => cmd.includes('s3fs') && cmd.includes('/data/s3-sts'));
    expect(mountCmd).toBeDefined();
    expect(mountCmd).toMatch(/^sudo sh -c /);
    expect(mountCmd).toContain(`. ${credentialsPath} && exec s3fs`);
    expect(mountCmd).toContain('use_session_token');
    expect(mountCmd).not.toContain('passwd_file');
    expect(mountCmd).not.toContain('tok/en+value');
    expect(calls).toContain(`sudo rm -f ${credentialsPath}`);
    expect(calls.lastIndexOf(`sudo rm -f ${credentialsPath}`)).toBeGreaterThan(calls.indexOf(mountCmd!));
  });

  it('S3 mount removes session credentials file when chmod fails', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const originalRun = mockSandbox.commands.run.getMockImplementation();
    mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
      if (cmd.startsWith('chmod 600 /tmp/.passwd-s3fs-')) return Promise.reject(new Error('chmod failed'));
      return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });

    const mockFilesystem = {
      id: 'test-s3-sts-chmod',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'ASIAKEY',
        secretAccessKey: 'secret',
        sessionToken: 'token',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-sts-chmod');
    expect(result.success).toBe(false);

    const writeCall = mockSandbox.files.write.mock.calls.find((call: any[]) =>
      String(call[0]).startsWith('/tmp/.passwd-s3fs-'),
    );
    const credentialsPath = writeCall![0];
    const calls = mockSandbox.commands.run.mock.calls.map((call: any[]) => call[0] as string);
    expect(calls.lastIndexOf(`sudo rm -f ${credentialsPath}`)).toBeGreaterThan(
      calls.indexOf(`chmod 600 ${credentialsPath}`),
    );
    expect(calls.some(cmd => cmd.includes('s3fs') && cmd.includes('/data/s3-sts-chmod'))).toBe(false);
  });

  it('S3 mount rejects an invalid prefix before writing session credentials', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-sts-prefix',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        prefix: 'a/../b',
        accessKeyId: 'ASIAKEY',
        secretAccessKey: 'secret',
        sessionToken: 'token',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-sts-prefix');
    expect(result.success).toBe(false);
    expect(
      mockSandbox.files.write.mock.calls.some((call: any[]) => String(call[0]).startsWith('/tmp/.passwd-s3fs-')),
    ).toBe(false);
  });

  it('S3 mount errors when sessionToken is provided without access keys', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-sts-nokeys',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        sessionToken: 'token',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-sts-nokeys');
    expect(result.success).toBe(false);
    expect(result.error).toContain('sessionToken requires accessKeyId and secretAccessKey');
  });

  it('S3 mount errors when only accessKeyId is provided without secretAccessKey', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-partial-creds',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'key',
        // secretAccessKey missing
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-partial');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Both accessKeyId and secretAccessKey must be provided together');
  });

  it('S3 mount errors when only secretAccessKey is provided without accessKeyId', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-s3-partial-creds2',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        // accessKeyId missing
        secretAccessKey: 'secret',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-partial2');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Both accessKeyId and secretAccessKey must be provided together');
  });
});

/**
 * GCS mount command flag tests
 */
describe('E2BSandbox GCS Mount Configuration', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
    mockSandbox.commands.run.mockImplementation((cmd: string) => {
      if (cmd.includes('which gcsfuse')) {
        return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/gcsfuse', stderr: '' });
      }
      if (cmd.includes('id -u')) {
        return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
      }
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });
  });

  it('GCS with credentials includes --key-file in gcsfuse command', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-gcs-auth',
      name: 'GCSFilesystem',
      provider: 'gcs',
      status: 'ready',
      getMountConfig: () => ({
        type: 'gcs',
        bucket: 'test-bucket',
        serviceAccountKey: JSON.stringify({ type: 'service_account', project_id: 'test' }),
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/gcs-auth');

    const calls = mockSandbox.commands.run.mock.calls;
    const gcsfuseCall = calls.find(
      (call: any[]) => call[0].includes('gcsfuse') && call[0].includes('/data/gcs-auth') && !call[0].includes('which'),
    );

    expect(gcsfuseCall).toBeDefined();
    if (gcsfuseCall) {
      expect(gcsfuseCall[0]).toContain('--key-file=');
    }
  });

  it('GCS without credentials includes --anonymous-access in gcsfuse command', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-gcs-anon',
      name: 'GCSFilesystem',
      provider: 'gcs',
      status: 'ready',
      getMountConfig: () => ({
        type: 'gcs',
        bucket: 'public-bucket',
        // No serviceAccountKey
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/gcs-anon');

    const calls = mockSandbox.commands.run.mock.calls;
    const gcsfuseCall = calls.find(
      (call: any[]) => call[0].includes('gcsfuse') && call[0].includes('/data/gcs-anon') && !call[0].includes('which'),
    );

    expect(gcsfuseCall).toBeDefined();
    if (gcsfuseCall) {
      expect(gcsfuseCall[0]).toContain('--anonymous-access');
    }
  });

  it('GCS mount uses explicit owner uid/gid and skips the id probe', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-gcs-owner',
      name: 'GCSFilesystem',
      provider: 'gcs',
      status: 'ready',
      getMountConfig: () => ({
        type: 'gcs',
        bucket: 'test-bucket',
        serviceAccountKey: JSON.stringify({ type: 'service_account', project_id: 'test' }),
        owner: { uid: 3001, gid: 3002 },
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/gcs-owner');

    const calls = mockSandbox.commands.run.mock.calls;
    const gcsfuseCall = calls.find(
      (call: any[]) => call[0].includes('gcsfuse') && call[0].includes('/data/gcs-owner') && !call[0].includes('which'),
    );

    expect(gcsfuseCall).toBeDefined();
    expect(gcsfuseCall?.[0]).toContain('--uid=3001');
    expect(gcsfuseCall?.[0]).toContain('--gid=3002');
    // The default user's uid/gid probe is skipped when an owner is configured
    expect(calls.some((call: any[]) => call[0] === 'id -u && id -g')).toBe(false);
  });

  it('GCS mount probes the default user uid/gid when no owner is set', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-gcs-probe',
      name: 'GCSFilesystem',
      provider: 'gcs',
      status: 'ready',
      getMountConfig: () => ({
        type: 'gcs',
        bucket: 'test-bucket',
        serviceAccountKey: JSON.stringify({ type: 'service_account', project_id: 'test' }),
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/gcs-probe');

    const calls = mockSandbox.commands.run.mock.calls;
    const gcsfuseCall = calls.find(
      (call: any[]) => call[0].includes('gcsfuse') && call[0].includes('/data/gcs-probe') && !call[0].includes('which'),
    );

    expect(calls.some((call: any[]) => call[0] === 'id -u && id -g')).toBe(true);
    expect(gcsfuseCall?.[0]).toContain('--uid=1000');
    expect(gcsfuseCall?.[0]).toContain('--gid=1000');
  });
});

describe('E2BSandbox Azure Blob Mount Configuration', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
    mockSandbox.commands.run.mockImplementation((cmd: string) => {
      if (cmd.includes('which blobfuse2')) {
        return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/blobfuse2', stderr: '' });
      }
      if (cmd.includes('id -u')) {
        return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
      }
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });
  });

  const findBlobfuseMountCall = (target: string) => {
    return mockSandbox.commands.run.mock.calls.find(
      (call: any[]) =>
        call[0].includes('blobfuse2 mount') && call[0].includes(target) && !call[0].includes('which blobfuse2'),
    );
  };

  const findWrittenConfig = (): string | undefined => {
    const writeCall = mockSandbox.files.write.mock.calls.find((call: any[]) =>
      String(call[0]).includes('.blobfuse2-config'),
    );
    return writeCall?.[1] as string | undefined;
  };

  it('account-key auth writes mode: key with account-name, account-key, container', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-key',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'test-container',
        accountName: 'mystorage',
        accountKey: 'a-secret-key',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/azure-key');

    const mountCall = findBlobfuseMountCall('/data/azure-key');
    expect(mountCall).toBeDefined();
    expect(mountCall![0]).toContain('--config-file=');

    const yaml = findWrittenConfig();
    expect(yaml).toBeDefined();
    expect(yaml).toContain('mode: key');
    expect(yaml).toContain('account-name: "mystorage"');
    expect(yaml).toContain('account-key: "a-secret-key"');
    expect(yaml).toContain('container: "test-container"');
    expect(yaml).toContain('read-only: false');
    expect(yaml).not.toContain('  type: block');
  });

  it('SAS token auth writes mode: sas with sas field (no account-key)', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-sas',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'sas-container',
        accountName: 'mystorage',
        sasToken: 'sv=2022-11-02&ss=b&srt=co&sp=rl&se=2030-01-01T00:00:00Z&sig=xyz',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/azure-sas');

    const yaml = findWrittenConfig();
    expect(yaml).toBeDefined();
    expect(yaml).toContain('mode: sas');
    expect(yaml).toContain('sas: ');
    expect(yaml).not.toContain('account-key:');
  });

  it('useDefaultCredential writes mode: msi (no key, no sas)', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-msi',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'msi-container',
        accountName: 'mystorage',
        useDefaultCredential: true,
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/azure-msi');

    const yaml = findWrittenConfig();
    expect(yaml).toBeDefined();
    expect(yaml).toContain('mode: msi');
    expect(yaml).not.toContain('account-key:');
    expect(yaml).not.toContain('sas:');
  });

  it('connection string is parsed for AccountName, AccountKey, BlobEndpoint', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-cs',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'cs-container',
        connectionString:
          'DefaultEndpointsProtocol=https;AccountName=fromstring;AccountKey=keyvalue;BlobEndpoint=https://fromstring.blob.core.windows.net/;EndpointSuffix=core.windows.net',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/azure-cs');

    const yaml = findWrittenConfig();
    expect(yaml).toBeDefined();
    expect(yaml).toContain('mode: key');
    expect(yaml).toContain('account-name: "fromstring"');
    expect(yaml).toContain('account-key: "keyvalue"');
    expect(yaml).toContain('endpoint: "https://fromstring.blob.core.windows.net"');
  });

  it('connection string synthesizes endpoint from EndpointSuffix when BlobEndpoint is omitted', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-cs-suffix',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'cs-container',
        connectionString:
          'DefaultEndpointsProtocol=https;AccountName=fromstring;AccountKey=keyvalue;EndpointSuffix=core.usgovcloudapi.net',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/azure-cs-suffix');

    const yaml = findWrittenConfig();
    expect(yaml).toBeDefined();
    expect(yaml).toContain('endpoint: "https://fromstring.blob.core.usgovcloudapi.net"');
  });

  it('readOnly writes read-only: true in config', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-ro',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'ro-container',
        accountName: 'mystorage',
        accountKey: 'k',
        readOnly: true,
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/azure-ro');

    const yaml = findWrittenConfig();
    expect(yaml).toBeDefined();
    expect(yaml).toContain('read-only: true');
  });

  it('prefix mount uses blobfuse2 subdirectory flag and a mount-specific cache', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-prefix',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'prefix-container',
        accountName: 'mystorage',
        accountKey: 'k',
        prefix: '/workspace/data/',
      }),
    } as any;

    await sandbox.mount(mockFilesystem, '/data/azure-prefix');

    const mountCall = findBlobfuseMountCall('/data/azure-prefix');
    expect(mountCall).toBeDefined();
    expect(mountCall![0]).toContain('--virtual-directory=true');
    expect(mountCall![0]).toContain('--subdirectory=workspace/data');

    const yaml = findWrittenConfig();
    expect(yaml).toBeDefined();
    expect(yaml).toContain('/tmp/blobfuse2-cache-');
  });

  it('missing credentials produces a clear error', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-nocreds',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'no-creds',
        accountName: 'mystorage',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/azure-nocreds');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/credentials/i);
  });

  it('invalid container name is rejected before any mount command', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFilesystem = {
      id: 'test-azure-bad-name',
      name: 'AzureBlobFilesystem',
      provider: 'azure-blob',
      status: 'ready',
      getMountConfig: () => ({
        type: 'azure-blob',
        container: 'Bad_Name',
        accountName: 'mystorage',
        accountKey: 'k',
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/azure-bad');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid Azure container name/i);
    expect(findBlobfuseMountCall('/data/azure-bad')).toBeUndefined();
  });
});

/**
 * Error handling unit tests
 */
describe('E2BSandbox Error Handling', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('SandboxNotReadyError thrown if instance accessed before start', () => {
    const sandbox = new E2BSandbox();

    // Accessing instance directly before start throws SandboxNotReadyError
    expect(() => sandbox.instance).toThrow(/not started|not ready|Sandbox/i);
  });

  it('executeCommand auto-starts sandbox if not running', async () => {
    const sandbox = new E2BSandbox();

    // executeCommand should auto-start the sandbox
    const result = await sandbox.executeCommand('echo', ['test']);

    // Should succeed (auto-started)
    expect(result.success).toBe(true);
  });

  it('clear error for S3-compatible without credentials', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Spy on the logger to verify error is logged
    const loggerErrorSpy = vi.spyOn((sandbox as any).logger, 'error');

    const mockFilesystem = {
      id: 'test-s3-compat',
      name: 'S3Filesystem',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'auto',
        endpoint: 'https://account.r2.cloudflarestorage.com',
        // No credentials
      }),
    } as any;

    const result = await sandbox.mount(mockFilesystem, '/data/s3-compat');

    expect(result.success).toBe(false);
    expect(result.error).toContain('credentials');
    expect(result.error).toContain('endpoint');
    // Should mention public_bucket only works for AWS S3
    expect(result.error).toContain('public_bucket');
    // Should log the error
    expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Error mounting'), expect.any(Error));

    loggerErrorSpy.mockRestore();
  });
});

/**
 * Reconcile mounts unit tests
 */
describe('E2BSandbox Reconcile Mounts', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('reconcileMounts is called on reconnect before processPending', async () => {
    const { Sandbox } = await import('e2b');

    // Mock finding existing sandbox
    (Sandbox.list as any).mockReturnValue({
      nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox', state: 'running' }]),
    });

    const sandbox = new E2BSandbox({ id: 'existing-id' });

    // Track call order
    const callOrder: string[] = [];
    const reconcileSpy = vi.spyOn(sandbox, 'reconcileMounts').mockImplementation(async () => {
      callOrder.push('reconcile');
    });
    const processPendingSpy = vi.spyOn(sandbox.mounts, 'processPending').mockImplementation(async () => {
      callOrder.push('processPending');
    });

    await sandbox._start();

    // reconcileMounts should be called during reconnect
    expect(reconcileSpy).toHaveBeenCalled();
    // reconcileMounts must run before processPending
    expect(callOrder.indexOf('reconcile')).toBeLessThan(callOrder.indexOf('processPending'));

    reconcileSpy.mockRestore();
    processPendingSpy.mockRestore();

    // Reset mock
    (Sandbox.list as any).mockReturnValue({
      nextItems: vi.fn().mockResolvedValue([]),
    });
  });

  it('unmounts stale managed FUSE mounts but keeps expected ones', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Both mounts have marker files (we created both), but only /data/keep is expected
    const keepMarker = sandbox.mounts.markerFilename('/data/keep');
    const staleMarker = sandbox.mounts.markerFilename('/data/stale');

    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        return { exitCode: 0, stdout: '/data/keep\n/data/stale\n', stderr: '' };
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        return { exitCode: 0, stdout: `${keepMarker}\n${staleMarker}`, stderr: '' };
      }
      if (cmd.includes('cat') && cmd.includes(keepMarker)) {
        return { exitCode: 0, stdout: '/data/keep|hash1', stderr: '' };
      }
      if (cmd.includes('cat') && cmd.includes(staleMarker)) {
        return { exitCode: 0, stdout: '/data/stale|hash2', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await sandbox.reconcileMounts(['/data/keep']);

    // fusermount should only be called for /data/stale, not /data/keep
    const fusermountCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('fusermount'));
    expect(fusermountCalls.length).toBe(1);
    expect(fusermountCalls[0][0]).toContain('/data/stale');
  });

  it('never unmounts non-FUSE mounts or unmanaged FUSE mounts', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // grep for fuse mounts returns only FUSE mounts (ext4 etc are filtered by grep).
    // /data/fuse-stale is a FUSE mount but has no marker file — it's external.
    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        return { exitCode: 0, stdout: '/data/fuse-stale\n', stderr: '' };
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        // No marker files — we didn't create this mount
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await sandbox.reconcileMounts([]);

    // No fusermount calls — the FUSE mount is external (no marker)
    const fusermountCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('fusermount'));
    expect(fusermountCalls).toHaveLength(0);
  });

  it('leaves all mounts alone when all are expected', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        return { exitCode: 0, stdout: '/data/mount1\n/data/mount2\n', stderr: '' };
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await sandbox.reconcileMounts(['/data/mount1', '/data/mount2']);

    // No fusermount calls
    const fusermountCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('fusermount'));
    expect(fusermountCalls).toHaveLength(0);
  });

  it('cleans up orphaned marker files and directories', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Generate the marker filename for /data/orphaned to match what reconcileMounts expects
    const orphanMarker = sandbox.mounts.markerFilename('/data/orphaned');

    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        return { exitCode: 0, stdout: '', stderr: '' }; // no active FUSE mounts
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        return { exitCode: 0, stdout: orphanMarker, stderr: '' };
      }
      if (cmd.includes('cat') && cmd.includes(orphanMarker)) {
        return { exitCode: 0, stdout: '/data/orphaned|abc123hash', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await sandbox.reconcileMounts([]); // no expected mounts

    // Marker file should be deleted
    const rmCalls = mockSandbox.commands.run.mock.calls.filter(
      (c: any[]) => c[0].includes('rm -f') && c[0].includes(orphanMarker),
    );
    expect(rmCalls.length).toBe(1);

    // Orphaned directory should be cleaned up
    const rmdirCalls = mockSandbox.commands.run.mock.calls.filter(
      (c: any[]) => c[0].includes('rmdir') && c[0].includes('/data/orphaned'),
    );
    expect(rmdirCalls.length).toBe(1);
  });

  it('deletes malformed marker files without error', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        return { exitCode: 0, stdout: 'mount-badfile', stderr: '' };
      }
      if (cmd.includes('cat') && cmd.includes('mount-badfile')) {
        // Malformed content — no pipe separator
        return { exitCode: 0, stdout: 'garbage-content-no-pipe', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    // Should not throw
    await sandbox.reconcileMounts([]);

    // Malformed marker should be deleted
    const rmCalls = mockSandbox.commands.run.mock.calls.filter(
      (c: any[]) => c[0].includes('rm -f') && c[0].includes('mount-badfile'),
    );
    expect(rmCalls.length).toBe(1);
  });

  it('does not unmount external FUSE mounts (no marker file)', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // The sandbox has two FUSE mounts: one managed by us (has marker), one external (no marker)
    const managedMarker = sandbox.mounts.markerFilename('/data/managed');

    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        // Both show up as FUSE mounts
        return { exitCode: 0, stdout: '/data/managed\n/data/external\n', stderr: '' };
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        // Only /data/managed has a marker file
        return { exitCode: 0, stdout: managedMarker, stderr: '' };
      }
      if (cmd.includes('cat') && cmd.includes(managedMarker)) {
        return { exitCode: 0, stdout: '/data/managed|abc123hash', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    // Neither mount is "expected" (simulating a config change that removed both)
    await sandbox.reconcileMounts([]);

    // Only the managed mount should be unmounted
    const fusermountCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('fusermount'));
    expect(fusermountCalls.length).toBe(1);
    expect(fusermountCalls[0][0]).toContain('/data/managed');
    // /data/external should NOT appear in any fusermount call
    expect(fusermountCalls.every((c: any[]) => !c[0].includes('/data/external'))).toBe(true);
  });

  it('treats mount as external when marker file read fails', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // A FUSE mount exists, and a marker file exists, but reading the marker fails
    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        return { exitCode: 0, stdout: '/data/mystery\n', stderr: '' };
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        return { exitCode: 0, stdout: 'mount-broken', stderr: '' };
      }
      if (cmd.includes('cat') && cmd.includes('mount-broken')) {
        // Read fails — empty output
        return { exitCode: 1, stdout: '', stderr: 'No such file' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await sandbox.reconcileMounts([]);

    // Mount should NOT be unmounted — we can't confirm we own it
    const fusermountCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('fusermount'));
    expect(fusermountCalls).toHaveLength(0);
  });

  it('does not clean up marker files for expected mounts', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const expectedMarker = sandbox.mounts.markerFilename('/data/expected');

    mockSandbox.commands.run.mockImplementation(async (cmd: string) => {
      if (cmd.includes('/proc/mounts')) {
        return { exitCode: 0, stdout: '/data/expected\n', stderr: '' };
      }
      if (cmd.includes('ls /tmp/.mastra-mounts')) {
        return { exitCode: 0, stdout: expectedMarker, stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await sandbox.reconcileMounts(['/data/expected']);

    // No rm calls for the expected marker
    const rmCalls = mockSandbox.commands.run.mock.calls.filter(
      (c: any[]) => c[0].includes('rm -f') && c[0].includes(expectedMarker),
    );
    expect(rmCalls).toHaveLength(0);
  });
});

/**
 * Stop/destroy only unmount managed mounts
 */
describe('E2BSandbox stop/destroy only unmount managed mounts', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  const makeS3Filesystem = () =>
    ({
      id: 'fs1',
      name: 'FS1',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'k',
        secretAccessKey: 's',
      }),
    }) as any;

  /** Make every commands.run() call whose command matches reject. */
  const failCommandsMatching = async (match: string) => {
    const originalRun = mockSandbox.commands.run.getMockImplementation();
    mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) =>
      cmd.includes(match)
        ? Promise.reject(new Error(`command failed: ${cmd}`))
        : originalRun
          ? originalRun(cmd, ...args)
          : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
    );
  };

  it('stop() only unmounts mounts in the manager, not all FUSE mounts', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Mount one filesystem through the manager
    const mockFs = {
      id: 'fs1',
      name: 'FS1',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b1', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' }),
    } as any;

    await sandbox.mount(mockFs, '/data/managed');

    // Clear to track only stop() calls
    mockSandbox.commands.run.mockClear();

    await sandbox._stop();

    // Should only unmount /data/managed — no query of /proc/mounts
    const procMountsCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('/proc/mounts'));
    expect(procMountsCalls).toHaveLength(0);

    // fusermount should be called for the managed mount
    const fusermountCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('fusermount'));
    expect(fusermountCalls.length).toBeGreaterThanOrEqual(1);
    expect(fusermountCalls[0][0]).toContain('/data/managed');
  });

  it('destroy() only unmounts mounts in the manager, not all FUSE mounts', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    const mockFs = {
      id: 'fs1',
      name: 'FS1',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b1', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' }),
    } as any;

    await sandbox.mount(mockFs, '/data/managed');

    mockSandbox.commands.run.mockClear();

    await sandbox._destroy();

    // Should not query /proc/mounts during destroy
    const procMountsCalls = mockSandbox.commands.run.mock.calls.filter((c: any[]) => c[0].includes('/proc/mounts'));
    expect(procMountsCalls).toHaveLength(0);

    // Destroy is terminal: registrations are not preserved for a restart.
    expect(sandbox.mounts.get('/data/managed')).toBeUndefined();
  });

  it('unmount() forgets the registration before artifact cleanup', async () => {
    // Either cleanup step can fail; neither may leave the removed mount registered.
    for (const failingCommand of ['rm -f "/tmp/.mastra-mounts/', 'sudo rmdir "/data"']) {
      await resetMockDefaults();
      const sandbox = new E2BSandbox();
      await sandbox._start();
      await sandbox.mount(makeS3Filesystem(), '/data');
      await failCommandsMatching(failingCommand);

      // The remote failure still surfaces to the caller...
      await expect(sandbox.unmount('/data')).rejects.toThrow();

      // ...but the mount is no longer wanted, so the registration must be gone.
      // Otherwise the next start() remounts a filesystem the caller removed.
      expect(sandbox.mounts.has('/data'), `after ${failingCommand} failed`).toBe(false);
    }
  });

  it('unmount() keeps the registration when the remote unmount itself fails', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();
    await sandbox.mount(makeS3Filesystem(), '/data');
    await failCommandsMatching('umount');

    await expect(sandbox.unmount('/data')).rejects.toThrow();

    // The mount may still be attached, so it stays registered for a retry.
    expect(sandbox.mounts.has('/data')).toBe(true);
  });

  it('stop() keeps the registration pending when detaching fails', async () => {
    for (const failingCommand of ['umount', 'sudo rmdir "/data"']) {
      await resetMockDefaults();
      const sandbox = new E2BSandbox();
      const fs = makeS3Filesystem();
      await sandbox._start();
      await sandbox.mount(fs, '/data');
      await failCommandsMatching(failingCommand);

      await sandbox._stop();

      // stop() is best-effort per path: the sandbox is paused and the mount is
      // still described as pending so the next start() retries it.
      const afterStop = sandbox.mounts.get('/data');
      expect(afterStop?.state).toBe('pending');
      expect(afterStop?.filesystem).toBe(fs);
    }
  });

  it('keeps the desired registration when an automatic remount cannot clean up', async () => {
    const sandbox = new E2BSandbox();
    const fs = makeS3Filesystem();
    await sandbox._start();

    // A stale marker makes checkExistingMount() report a config mismatch, so the
    // remount detaches the mount it found before mounting over it.
    const originalRun = mockSandbox.commands.run.getMockImplementation();
    mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
      if (cmd.includes('mountpoint -q "/data"')) {
        return Promise.resolve({ exitCode: 0, stdout: 'mounted\n', stderr: '' });
      }
      if (cmd.includes('cat "/tmp/.mastra-mounts/')) {
        return Promise.resolve({ exitCode: 0, stdout: '/data|stale-config-hash\n', stderr: '' });
      }
      return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });
    await failCommandsMatching('sudo rmdir "/data"');

    sandbox.mounts.add({ '/data': fs });
    await sandbox.mounts.processPending();

    // This is the automatic remount of a desired mount, not an explicit removal:
    // a rejected artifact cleanup must not drop the registration, and the mount
    // itself still has to be recorded.
    const entry = sandbox.mounts.get('/data');
    expect(entry?.filesystem).toBe(fs);
    expect(entry?.state).toBe('mounted');
  });
});

/**
 * Mount registrations survive stop so a restart remounts them (#30682)
 */
describe('E2BSandbox stop preserves mount registrations for restart', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  const mockFilesystem = () =>
    ({
      id: 'fs1',
      name: 'FS1',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({
        type: 's3',
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'k',
        secretAccessKey: 's',
      }),
    }) as any;

  it('remounts a registered filesystem after stop() then start()', async () => {
    // The base constructor binds this.mount into the manager, so the spy must
    // be installed before the sandbox is constructed.
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');

    try {
      const sandbox = new E2BSandbox();
      const fs = mockFilesystem();
      sandbox.mounts.add({ '/data': fs });

      // First start processes the pending registration.
      await sandbox._start();
      expect(mountSpy).toHaveBeenCalledTimes(1);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');

      await sandbox._stop();

      // The registration must survive stop with the same filesystem object,
      // reset to pending so the next start() remounts it.
      const afterStop = sandbox.mounts.get('/data');
      expect(afterStop).toBeDefined();
      expect(afterStop?.filesystem).toBe(fs);
      expect(afterStop?.state).toBe('pending');

      // Second start remounts it.
      await sandbox._start();
      expect(mountSpy).toHaveBeenCalledTimes(2);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mountSpy.mockRestore();
    }
  });

  it('preserves every registration across a stop()/start() cycle', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');

    try {
      const sandbox = new E2BSandbox();
      const fsA = mockFilesystem();
      const fsB = mockFilesystem();
      sandbox.mounts.add({ '/data/a': fsA, '/data/b': fsB });

      await sandbox._start();
      expect(mountSpy).toHaveBeenCalledTimes(2);

      await sandbox._stop();

      // Both paths survive, each keeping its own filesystem.
      expect(sandbox.mounts.get('/data/a')?.filesystem).toBe(fsA);
      expect(sandbox.mounts.get('/data/b')?.filesystem).toBe(fsB);
      expect(sandbox.mounts.get('/data/a')?.state).toBe('pending');
      expect(sandbox.mounts.get('/data/b')?.state).toBe('pending');

      await sandbox._start();
      expect(mountSpy).toHaveBeenCalledTimes(4);
      expect(sandbox.mounts.get('/data/a')?.state).toBe('mounted');
      expect(sandbox.mounts.get('/data/b')?.state).toBe('mounted');
    } finally {
      mountSpy.mockRestore();
    }
  });

  it('leaves stop() a no-op on an empty manager', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    await sandbox._stop();

    expect(sandbox.mounts.entries.size).toBe(0);
  });

  it('keeps registrations pending when pause fails during stop()', async () => {
    const sandbox = new E2BSandbox();
    const fs = mockFilesystem();
    sandbox.mounts.add({ '/data': fs });
    await sandbox._start();

    mockSandbox.pause.mockRejectedValueOnce(new Error('pause failed'));

    await expect(sandbox._stop()).rejects.toThrow('pause failed');

    // The mounts were already unmounted, so the registration must still be
    // present and pending for a later restart.
    const afterStop = sandbox.mounts.get('/data');
    expect(afterStop).toBeDefined();
    expect(afterStop?.filesystem).toBe(fs);
    expect(afterStop?.state).toBe('pending');
  });

  it('keeps a replacement registered while stop() is waiting on pause', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Hold pause() open so a replacement can be registered mid-stop.
      let pauseReached!: () => void;
      const pauseReachedPromise = new Promise<void>(resolve => (pauseReached = resolve));
      let releasePause!: () => void;
      const pauseReleased = new Promise<void>(resolve => (releasePause = resolve));
      mockSandbox.pause.mockImplementationOnce(async () => {
        pauseReached();
        await pauseReleased;
        return true;
      });

      const stopping = sandbox._stop();
      await pauseReachedPromise;

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      sandbox.mounts.add({ '/data': replacement });

      releasePause();
      await stopping;

      // The newer registration must win over the snapshot.
      const afterStop = sandbox.mounts.get('/data');
      expect(afterStop?.filesystem).toBe(replacement);
      expect(afterStop?.state).toBe('pending');

      await sandbox._start();

      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(replacement);
    } finally {
      mountSpy.mockRestore();
    }
  });

  it('keeps a replacement registered while a stop() unmount is in flight', async () => {
    const sandbox = new E2BSandbox();
    const fsA = mockFilesystem();
    const fsB = mockFilesystem();
    sandbox.mounts.add({ '/data/a': fsA, '/data/b': fsB });
    await sandbox._start();

    // Hold the unmount of the first path so a replacement can be registered for
    // the second path before stop() reaches it.
    const originalRun = mockSandbox.commands.run.getMockImplementation();
    let detachReached!: () => void;
    const detachReachedPromise = new Promise<void>(resolve => (detachReached = resolve));
    let releaseDetach!: () => void;
    const detachReleased = new Promise<void>(resolve => (releaseDetach = resolve));
    mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
      if (cmd.includes('fusermount -u "/data/a"')) {
        detachReached();
        return detachReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
      }
      return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    });

    try {
      const stopping = sandbox._stop();
      await detachReachedPromise;

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      sandbox.mounts.add({ '/data/b': replacement });

      releaseDetach();
      await stopping;

      expect(sandbox.mounts.get('/data/a')?.filesystem).toBe(fsA);
      expect(sandbox.mounts.get('/data/a')?.state).toBe('pending');
      expect(sandbox.mounts.get('/data/b')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data/b')?.state).toBe('pending');

      await sandbox._start();
      expect(sandbox.mounts.get('/data/b')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data/b')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
    }
  });

  it('does not resurrect a mount removed while stop() is waiting on pause', async () => {
    const sandbox = new E2BSandbox();
    sandbox.mounts.add({ '/data': mockFilesystem() });
    await sandbox._start();

    let pauseReached!: () => void;
    const pauseReachedPromise = new Promise<void>(resolve => (pauseReached = resolve));
    let releasePause!: () => void;
    const pauseReleased = new Promise<void>(resolve => (releasePause = resolve));
    mockSandbox.pause.mockImplementationOnce(async () => {
      pauseReached();
      await pauseReleased;
      return true;
    });

    const stopping = sandbox._stop();
    await pauseReachedPromise;

    // An explicit unmount during the in-flight stop is the newer desired state.
    await sandbox.unmount('/data');

    releasePause();
    await stopping;

    expect(sandbox.mounts.get('/data')).toBeUndefined();
    expect(sandbox.mounts.entries.size).toBe(0);
  });

  it('restores the replacement filesystem after a failed remount', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      const replacement = { ...mockFilesystem(), id: 'replacement' };
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();
      await sandbox._stop();

      // The remount fails, so the original registration is retained in error.
      mountSpy.mockRejectedValueOnce(new Error('remount failed'));
      await sandbox._start();
      expect(sandbox.mounts.get('/data')?.state).toBe('error');
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(original);

      // A direct mount then replaces it. The manager must describe the
      // replacement, not the retained original, or restart remounts the old one.
      await sandbox.mount(replacement, '/data');
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);

      await sandbox._stop();
      await sandbox._start();

      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(replacement);
    } finally {
      mountSpy.mockRestore();
    }
  });

  it('records a replacement when the remote mount already matches', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      const replacement = { ...mockFilesystem(), id: 'replacement' };
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // From here the path reports itself as already mounted with the wanted
      // config, so mount() takes the "matching" path and skips the mount.
      const marker = `/data|${sandbox.mounts.computeConfigHash(replacement.getMountConfig())}`;
      const originalRun = mockSandbox.commands.run.getMockImplementation();
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('mountpoint -q "/data"')) {
          return Promise.resolve({ exitCode: 0, stdout: 'mounted\n', stderr: '' });
        }
        if (cmd.includes('cat "/tmp/.mastra-mounts/')) {
          return Promise.resolve({ exitCode: 0, stdout: marker, stderr: '' });
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      // The manager must describe the replacement, not the registration it
      // found at the path.
      await sandbox.mount(replacement, '/data');
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);

      await sandbox._stop();
      await sandbox._start();

      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(replacement);
    } finally {
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('records a replacement filesystem that has no mount config', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // The requested filesystem cannot be mounted at all, which is still a
      // replacement for the registration that sits at this path.
      const replacement = { ...mockFilesystem(), id: 'replacement', getMountConfig: () => undefined };
      const result = await sandbox.mount(replacement, '/data');
      expect(result.success).toBe(false);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);

      await sandbox._stop();
      await sandbox._start();

      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(replacement);
    } finally {
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('remounts a replacement that completed while stop() was detaching', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Hold the directory cleanup of stop()'s detach, so a replacement mount can
      // finish while the stop is still detaching this path.
      let cleanupReached!: () => void;
      const cleanupReachedPromise = new Promise<void>(resolve => (cleanupReached = resolve));
      let releaseCleanup!: () => void;
      const cleanupReleased = new Promise<void>(resolve => (releaseCleanup = resolve));
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('sudo rmdir "/data"')) {
          cleanupReached();
          return cleanupReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const stopping = sandbox._stop();
      await cleanupReachedPromise;

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      const result = await sandbox.mount(replacement, '/data');

      releaseCleanup();
      await stopping;

      // stop() detached every mount before pausing, so the replacement is not
      // attached when stop() returns: it has to come back up on the next start().
      expect(result.success).toBe(false);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('keeps a mount pending when it starts during a stop and finishes after it', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Hold pause() open, so the replacement mount below starts while stop() is
      // already in flight.
      let pauseReached!: () => void;
      const pauseReachedPromise = new Promise<void>(resolve => (pauseReached = resolve));
      let releasePause!: () => void;
      const pauseReleased = new Promise<void>(resolve => (releasePause = resolve));
      mockSandbox.pause.mockImplementationOnce(async () => {
        pauseReached();
        await pauseReleased;
        return true;
      });

      // Hold the replacement's directory creation, so its mount only completes
      // after stop() has returned.
      let mkdirReached!: () => void;
      const mkdirReachedPromise = new Promise<void>(resolve => (mkdirReached = resolve));
      let releaseMkdir!: () => void;
      const mkdirReleased = new Promise<void>(resolve => (releaseMkdir = resolve));
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('sudo mkdir -p "/data"')) {
          mkdirReached();
          return mkdirReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const stopping = sandbox._stop();
      await pauseReachedPromise;

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      const mounting = sandbox.mount(replacement, '/data');
      await mkdirReachedPromise;

      releasePause();
      await stopping;

      // stop() has requeued this path by now, so the mount that started mid-stop
      // must not flip it back to mounted when its response lands.
      releaseMkdir();
      const result = await mounting;

      expect(result.success).toBe(false);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('does not resurrect a path removed while its mount was in flight', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Hold the FUSE mount itself, so the mount only completes after stop().
      let mountReached!: () => void;
      const mountReachedPromise = new Promise<void>(resolve => (mountReached = resolve));
      let releaseMount!: () => void;
      const mountReleased = new Promise<void>(resolve => (releaseMount = resolve));
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('sudo s3fs')) {
          mountReached();
          return mountReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      const mounting = sandbox.mount(replacement, '/data');
      await mountReachedPromise;

      // stop() crosses the in-flight mount; the caller then removes the path while
      // the mount is still on its way back.
      await sandbox._stop();
      await sandbox.unmount('/data');
      expect(sandbox.mounts.get('/data')).toBeUndefined();

      releaseMount();
      const result = await mounting;

      expect(result.success).toBe(false);
      // The mount that finished after the removal must not bring the path back.
      expect(sandbox.mounts.get('/data')).toBeUndefined();

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBe(callsBeforeRestart);
      expect(sandbox.mounts.get('/data')).toBeUndefined();
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('does not recreate a path removed while the mount was checking the sandbox', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();
    const issued: string[] = [];

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Hold the preflight command checkExistingMount() runs, so the mount stays
      // suspended inside its directory checks until after stop(), unmount() and
      // a restart have all happened.
      let preflightReached!: () => void;
      const preflightReachedPromise = new Promise<void>(resolve => (preflightReached = resolve));
      let releasePreflight!: () => void;
      const preflightReleased = new Promise<void>(resolve => (releasePreflight = resolve));
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        issued.push(cmd);
        if (cmd.includes('mountpoint -q "/data"')) {
          preflightReached();
          return preflightReleased.then(() => ({ exitCode: 0, stdout: 'not mounted\n', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      const mounting = sandbox.mount(replacement, '/data');
      await preflightReachedPromise;

      await sandbox._stop();
      await sandbox.unmount('/data');
      await sandbox._start();
      expect(sandbox.mounts.get('/data')).toBeUndefined();

      // Everything from here on is the stale mount's own tail: stop(), the
      // removal and the restart already ran, so nothing may create the mount
      // directory or run the FUSE mount for a path the caller removed.
      issued.length = 0;
      releasePreflight();
      const result = await mounting;

      expect(result.success).toBe(false);
      expect(sandbox.mounts.get('/data')).toBeUndefined();
      expect(issued.some(cmd => cmd.includes('sudo mkdir -p "/data"'))).toBe(false);
      expect(issued.some(cmd => cmd.includes('sudo s3fs'))).toBe(false);

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBe(callsBeforeRestart);
      expect(sandbox.mounts.get('/data')).toBeUndefined();
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('keeps a newer registration when an older mount finishes after stop()', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Hold the FUSE mount itself, so the mount only completes after stop().
      let mountReached!: () => void;
      const mountReachedPromise = new Promise<void>(resolve => (mountReached = resolve));
      let releaseMount!: () => void;
      const mountReleased = new Promise<void>(resolve => (releaseMount = resolve));
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('sudo s3fs')) {
          mountReached();
          return mountReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const older = { ...mockFilesystem(), id: 'older' };
      const mounting = sandbox.mount(older, '/data');
      await mountReachedPromise;

      await sandbox._stop();
      // A newer desired registration for the same path lands while the older
      // mount is still in flight.
      const newer = { ...mockFilesystem(), id: 'newer' };
      sandbox.mounts.add({ '/data': newer });

      releaseMount();
      const result = await mounting;

      expect(result.success).toBe(false);
      // The late completion must not replace the newer registration.
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(newer);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('does not let an earlier unmount() block a later mount of the same path', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Remove the path, then mount a replacement: that removal is behind us, so
      // a stop crossing the new mount must still requeue it for the next start().
      await sandbox.unmount('/data');
      expect(sandbox.mounts.get('/data')).toBeUndefined();

      let mountReached!: () => void;
      const mountReachedPromise = new Promise<void>(resolve => (mountReached = resolve));
      let releaseMount!: () => void;
      const mountReleased = new Promise<void>(resolve => (releaseMount = resolve));
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('sudo s3fs')) {
          mountReached();
          return mountReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      const mounting = sandbox.mount(replacement, '/data');
      await mountReachedPromise;

      await sandbox._stop();
      releaseMount();
      const result = await mounting;

      expect(result.success).toBe(false);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      await sandbox._start();

      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('keeps a path pending when a matching response arrives after stop() requeued it', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      const marker = `/data|${sandbox.mounts.computeConfigHash(replacement.getMountConfig())}`;

      // Hold the marker read that decides "already matching", so mount() only
      // finishes after stop() requeued the path.
      let markerReached!: () => void;
      const markerReachedPromise = new Promise<void>(resolve => (markerReached = resolve));
      let releaseMarker!: () => void;
      const markerReleased = new Promise<void>(resolve => (releaseMarker = resolve));
      let holdMarker = true;
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('mountpoint -q "/data"')) {
          return Promise.resolve({ exitCode: 0, stdout: 'mounted\n', stderr: '' });
        }
        if (holdMarker && cmd.includes('cat "/tmp/.mastra-mounts/')) {
          holdMarker = false;
          markerReached();
          return markerReleased.then(() => ({ exitCode: 0, stdout: marker, stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const mounting = sandbox.mount(replacement, '/data');
      await markerReachedPromise;

      await sandbox._stop();

      releaseMarker();
      const result = await mounting;

      expect(result.success).toBe(false);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('keeps a path pending when a mount fails after stop() requeued it', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      const original = mockFilesystem();
      sandbox.mounts.add({ '/data': original });
      await sandbox._start();

      // Hold the directory creation of a replacement so its failure only lands
      // after stop() requeued the path. An errored entry would never be retried.
      let mkdirReached!: () => void;
      const mkdirReachedPromise = new Promise<void>(resolve => (mkdirReached = resolve));
      let releaseMkdir!: () => void;
      const mkdirReleased = new Promise<void>(resolve => (releaseMkdir = resolve));
      let failMkdir = true;
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (failMkdir && cmd.includes('sudo mkdir -p "/data"')) {
          failMkdir = false;
          mkdirReached();
          return mkdirReleased.then(() => Promise.reject(new Error('mkdir failed')));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const replacement = { ...mockFilesystem(), id: 'replacement' };
      const mounting = sandbox.mount(replacement, '/data');
      await mkdirReachedPromise;

      await sandbox._stop();

      releaseMkdir();
      const result = await mounting;

      expect(result.success).toBe(false);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(replacement);
      expect(sandbox.mounts.get('/data')?.state).toBe('pending');

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('forgets the registration when unmount() is called after stop()', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');

    try {
      const sandbox = new E2BSandbox();
      const fs = mockFilesystem();
      sandbox.mounts.add({ '/data': fs });
      await sandbox._start();
      await sandbox._stop();

      await sandbox.unmount('/data');

      expect(sandbox.mounts.get('/data')).toBeUndefined();

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._start();

      // The caller removed the mount while the sandbox was stopped, so the next
      // start() must not remount it.
      expect(mountSpy.mock.calls.length).toBe(callsBeforeRestart);
    } finally {
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('lets the newest of two overlapping direct mounts own the path', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // Hold each call's preflight so both mounts are in flight at the same time,
      // and release the older one first: the older call finishes first, but the
      // newer one started later and owns the path.
      let preflights = 0;
      let releaseOlder!: () => void;
      let releaseNewer!: () => void;
      const olderReleased = new Promise<void>(resolve => (releaseOlder = resolve));
      const newerReleased = new Promise<void>(resolve => (releaseNewer = resolve));
      let bothReached!: () => void;
      const bothReachedPromise = new Promise<void>(resolve => (bothReached = resolve));

      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('mountpoint -q "/data"')) {
          preflights += 1;
          const held = preflights === 1 ? olderReleased : newerReleased;
          if (preflights === 2) {
            bothReached();
          }
          return held.then(() => ({ exitCode: 0, stdout: 'not mounted\n', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const older = { ...mockFilesystem(), id: 'older-overlap' };
      const newer = { ...mockFilesystem(), id: 'newer-overlap' };

      const mountingOlder = sandbox.mount(older, '/data');
      const mountingNewer = sandbox.mount(newer, '/data');
      await bothReachedPromise;

      releaseOlder();
      const olderResult = await mountingOlder;
      releaseNewer();
      const newerResult = await mountingNewer;

      // The newer call owns the path, so the older one must not report success or
      // leave its filesystem registered.
      expect(olderResult.success).toBe(false);
      expect(newerResult.success).toBe(true);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._stop();
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(newer);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('lets the newest direct mount own the path when the older one is past its preflight', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // The older call is held after its first ownership check, so it passed that
      // check before the newer call existed. The newer call is held in its own
      // preflight, and the older one is released first.
      let preflights = 0;
      let holdOlderMkdir = true;
      let releaseOlder!: () => void;
      let releaseNewer!: () => void;
      const olderReleased = new Promise<void>(resolve => (releaseOlder = resolve));
      const newerReleased = new Promise<void>(resolve => (releaseNewer = resolve));
      let olderReached!: () => void;
      let newerReached!: () => void;
      const olderReachedPromise = new Promise<void>(resolve => (olderReached = resolve));
      const newerReachedPromise = new Promise<void>(resolve => (newerReached = resolve));

      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (holdOlderMkdir && cmd.includes('sudo mkdir -p "/data"')) {
          holdOlderMkdir = false;
          olderReached();
          return olderReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
        }
        if (cmd.includes('mountpoint -q "/data"')) {
          preflights += 1;
          if (preflights === 2) {
            newerReached();
            return newerReleased.then(() => ({ exitCode: 0, stdout: 'not mounted\n', stderr: '' }));
          }
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const older = { ...mockFilesystem(), id: 'older-past-preflight' };
      const newer = { ...mockFilesystem(), id: 'newer-past-preflight' };

      const mountingOlder = sandbox.mount(older, '/data');
      await olderReachedPromise;
      const mountingNewer = sandbox.mount(newer, '/data');
      await newerReachedPromise;

      releaseOlder();
      const olderResult = await mountingOlder;
      releaseNewer();
      const newerResult = await mountingNewer;

      expect(olderResult.success).toBe(false);
      expect(newerResult.success).toBe(true);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._stop();
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });
  it('does not issue a stale mount when a newer mount takes the path', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // The older call is held in its provider setup (before its FUSE mount
      // command), so it has already passed the ownership checks mount() makes.
      const issued: string[] = [];
      let holdOlderSetup = true;
      let releaseOlder!: () => void;
      const olderReleased = new Promise<void>(resolve => (releaseOlder = resolve));
      let olderReached!: () => void;
      const olderReachedPromise = new Promise<void>(resolve => (olderReached = resolve));

      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        issued.push(cmd);
        if (holdOlderSetup && cmd.includes('which s3fs')) {
          holdOlderSetup = false;
          olderReached();
          return olderReleased.then(() => ({ exitCode: 0, stdout: 's3fs\n', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const older = {
        ...mockFilesystem(),
        id: 'older-provider',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'older-bucket',
          region: 'us-east-1',
          accessKeyId: 'k',
          secretAccessKey: 's',
        }),
      };
      const newer = {
        ...mockFilesystem(),
        id: 'newer-provider',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'newer-bucket',
          region: 'us-east-1',
          accessKeyId: 'k',
          secretAccessKey: 's',
        }),
      };

      const mountingOlder = sandbox.mount(older, '/data');
      await olderReachedPromise;

      const newerResult = await sandbox.mount(newer, '/data');
      expect(newerResult.success).toBe(true);

      releaseOlder();
      const olderResult = await mountingOlder;

      // The newer mount owns the path, so the older call must not issue its FUSE
      // mount after the newer one already succeeded.
      expect(olderResult.success).toBe(false);
      const fuseCommands = issued.filter(cmd => cmd.includes('sudo s3fs'));
      expect(fuseCommands).toHaveLength(1);
      expect(fuseCommands[0]).toContain('newer-bucket');
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');

      // A restart mounts the filesystem the path now describes.
      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._stop();
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(mountSpy.mock.calls.at(-1)?.[0]).toBe(newer);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('keeps a direct mount when an older manager remount finishes later', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // The manager's remount is held in its provider setup, so processPending()
      // has already captured the registration it will write its result onto.
      const issued: string[] = [];
      let holdManagerSetup = true;
      let releaseManager!: () => void;
      const managerReleased = new Promise<void>(resolve => (releaseManager = resolve));
      let managerReached!: () => void;
      const managerReachedPromise = new Promise<void>(resolve => (managerReached = resolve));

      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        issued.push(cmd);
        if (holdManagerSetup && cmd.includes('which s3fs')) {
          holdManagerSetup = false;
          managerReached();
          return managerReleased.then(() => ({ exitCode: 0, stdout: 's3fs\n', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const shared = mockFilesystem();
      sandbox.mounts.add({ '/data': shared });

      const managerRemount = sandbox.mounts.processPending();
      await managerReachedPromise;

      const directResult = await sandbox.mount(shared, '/data');
      expect(directResult.success).toBe(true);

      releaseManager();
      await managerRemount;

      // The manager's older call lost the path, so its completion may not write
      // over the mount that succeeded here.
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(shared);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
      expect(issued.filter(cmd => cmd.includes('sudo s3fs'))).toHaveLength(1);

      const callsBeforeRestart = mountSpy.mock.calls.length;
      await sandbox._stop();
      await sandbox._start();

      expect(mountSpy.mock.calls.length).toBeGreaterThan(callsBeforeRestart);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(shared);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('releases each path claim once the mount is done', async () => {
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      const paths = ['/data/a', '/data/b', '/data/c'];
      const filesystems = paths.map((_, index) => ({ ...mockFilesystem(), id: `cycle-${index}` }));

      for (const [index, mountPath] of paths.entries()) {
        const result = await sandbox.mount(filesystems[index]!, mountPath);
        expect(result.success).toBe(true);
      }

      expect(sandbox.mounts.entries.size).toBe(3);

      for (const mountPath of paths) {
        await sandbox.unmount(mountPath);
      }

      // A finished mount does not keep its path claimed: with the registrations
      // gone there is nothing left holding those filesystems.
      expect(sandbox.mounts.entries.size).toBe(0);
      expect((sandbox as any)._mountClaims.size).toBe(0);
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      await resetMockDefaults();
    }
  });

  it('does not keep a claim when the mount preflight fails', async () => {
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // The preflight is a remote command; when it rejects the operation ends
      // without an outcome, and the path must not stay claimed by it.
      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (cmd.includes('mountpoint -q "/data"')) {
          return Promise.reject(new Error('mountpoint failed'));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      await expect(sandbox.mount(mockFilesystem(), '/data')).rejects.toThrow();

      expect((sandbox as any)._mountClaims.size).toBe(0);
      expect(sandbox.mounts.get('/data')).toBeUndefined();
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      await resetMockDefaults();
    }
  });

  it('keeps rejecting an operation superseded by a mount that already finished', async () => {
    const mountSpy = vi.spyOn(E2BSandbox.prototype, 'mount');
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      const issued: string[] = [];
      let holdOlderSetup = true;
      let releaseOlder!: () => void;
      const olderReleased = new Promise<void>(resolve => (releaseOlder = resolve));
      let olderReached!: () => void;
      const olderReachedPromise = new Promise<void>(resolve => (olderReached = resolve));

      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        issued.push(cmd);
        if (holdOlderSetup && cmd.includes('which s3fs')) {
          holdOlderSetup = false;
          olderReached();
          return olderReleased.then(() => ({ exitCode: 0, stdout: 's3fs\n', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const older = {
        ...mockFilesystem(),
        id: 'older-claim-released',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'older-released-bucket',
          region: 'us-east-1',
          accessKeyId: 'k',
          secretAccessKey: 's',
        }),
      };
      const newer = {
        ...mockFilesystem(),
        id: 'newer-claim-released',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'newer-released-bucket',
          region: 'us-east-1',
          accessKeyId: 'k',
          secretAccessKey: 's',
        }),
      };

      const mountingOlder = sandbox.mount(older, '/data');
      await olderReachedPromise;

      const newerResult = await sandbox.mount(newer, '/data');
      expect(newerResult.success).toBe(true);

      // The newer operation is done and has released its claim, and the older
      // call is still in its provider setup: it is still not its path to mount.
      expect((sandbox as any)._mountClaims.size).toBe(0);

      releaseOlder();
      const olderResult = await mountingOlder;

      expect(olderResult.success).toBe(false);
      const fuseCommands = issued.filter(cmd => cmd.includes('sudo s3fs'));
      expect(fuseCommands).toHaveLength(1);
      expect(fuseCommands[0]).toContain('newer-released-bucket');
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
      expect((sandbox as any)._mountClaims.size).toBe(0);
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      mountSpy.mockRestore();
      await resetMockDefaults();
    }
  });

  it('does not keep a claim when a filesystem cannot describe itself', async () => {
    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // getMountConfig() runs before the first remote command, so a filesystem
      // that throws there leaves no registration behind - and must not leave a
      // claim holding it either.
      const paths = ['/data/a', '/data/b', '/data/c'];

      for (const mountPath of paths) {
        const filesystem = {
          ...mockFilesystem(),
          id: `throwing-${mountPath}`,
          getMountConfig: () => {
            throw new Error('no mount config here');
          },
        };

        await expect(sandbox.mount(filesystem, mountPath)).rejects.toThrow('no mount config here');
        expect(sandbox.mounts.get(mountPath)).toBeUndefined();
      }

      expect((sandbox as any)._mountClaims.size).toBe(0);
    } finally {
      await resetMockDefaults();
    }
  });

  it("does not release a newer call's claim when an earlier mount fails", async () => {
    const originalRun = mockSandbox.commands.run.getMockImplementation();

    try {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      let holdOlderPreflight = true;
      let rejectOlder!: () => void;
      const olderRejected = new Promise<void>(resolve => (rejectOlder = resolve));
      let olderReached!: () => void;
      const olderReachedPromise = new Promise<void>(resolve => (olderReached = resolve));

      let holdNewerMkdir = true;
      let releaseNewer!: () => void;
      const newerReleased = new Promise<void>(resolve => (releaseNewer = resolve));
      let newerReached!: () => void;
      const newerReachedPromise = new Promise<void>(resolve => (newerReached = resolve));

      mockSandbox.commands.run.mockImplementation((cmd: string, ...args: any[]) => {
        if (holdOlderPreflight && cmd.includes('mountpoint -q "/data"')) {
          holdOlderPreflight = false;
          olderReached();
          return olderRejected.then(() => Promise.reject(new Error('mountpoint failed')));
        }
        if (holdNewerMkdir && cmd.includes('sudo mkdir -p "/data"')) {
          holdNewerMkdir = false;
          newerReached();
          return newerReleased.then(() => ({ exitCode: 0, stdout: '', stderr: '' }));
        }
        return originalRun ? originalRun(cmd, ...args) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const older = { ...mockFilesystem(), id: 'older-failing' };
      const newer = { ...mockFilesystem(), id: 'newer-held' };

      const mountingOlder = sandbox.mount(older, '/data');
      await olderReachedPromise;

      const mountingNewer = sandbox.mount(newer, '/data');
      await newerReachedPromise;

      // The newer call owns the path and is still working on it.
      expect((sandbox as any)._mountClaims.size).toBe(1);

      rejectOlder();
      await expect(mountingOlder).rejects.toThrow('mountpoint failed');

      // The failed call released its own claim only: the newer one still holds
      // the path and goes on to mount.
      expect((sandbox as any)._mountClaims.size).toBe(1);

      releaseNewer();
      const newerResult = await mountingNewer;

      expect(newerResult.success).toBe(true);
      expect(sandbox.mounts.get('/data')?.filesystem).toBe(newer);
      expect(sandbox.mounts.get('/data')?.state).toBe('mounted');
      expect((sandbox as any)._mountClaims.size).toBe(0);
    } finally {
      mockSandbox.commands.run.mockImplementation(originalRun as any);
      await resetMockDefaults();
    }
  });
});

/**
 * Stop behavior unit tests
 */
describe('E2BSandbox Stop Behavior', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('stop() unmounts all filesystems', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    // Add mock mounts to the manager
    const mockFilesystem1 = {
      id: 'fs1',
      name: 'FS1',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b1', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' }),
    } as any;

    const mockFilesystem2 = {
      id: 'fs2',
      name: 'FS2',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b2', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' }),
    } as any;

    await sandbox.mount(mockFilesystem1, '/data/mount1');
    await sandbox.mount(mockFilesystem2, '/data/mount2');

    // Reset mock to track stop calls
    mockSandbox.commands.run.mockClear();

    await sandbox._stop();

    // fusermount -u should be called for each mount
    const fusermountCalls = mockSandbox.commands.run.mock.calls.filter((call: any[]) => call[0].includes('fusermount'));

    expect(fusermountCalls.length).toBeGreaterThanOrEqual(2);
  });
});

/**
 * Runtime Installation unit tests
 *
 * Tests that verify FUSE tools (s3fs, gcsfuse) are installed at runtime
 * if not present in the sandbox template.
 */
describe('E2BSandbox Runtime Installation', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  describe('S3 (s3fs)', () => {
    it('installs s3fs if not present', async () => {
      // Track which commands have been run
      const commandsRun: string[] = [];

      mockSandbox.commands.run.mockImplementation((cmd: string) => {
        commandsRun.push(cmd);

        // First 'which s3fs' returns not found, after install it's found
        if (cmd.includes('which s3fs')) {
          const alreadyInstalled = commandsRun.some(c => c.includes('apt-get install'));
          if (alreadyInstalled) {
            return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/s3fs', stderr: '' });
          }
          return Promise.resolve({ exitCode: 0, stdout: 'not found', stderr: '' });
        }

        // apt-get commands succeed
        if (cmd.includes('apt-get')) {
          return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
        }

        // id command
        if (cmd.includes('id -u')) {
          return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
        }

        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      // Spy on logger to verify startup warning
      const loggerWarnSpy = vi.spyOn((sandbox as any).logger, 'warn');
      const loggerInfoSpy = vi.spyOn((sandbox as any).logger, 'info');

      const mockFilesystem = {
        id: 'test-s3',
        name: 'S3Filesystem',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'test-bucket',
          region: 'us-east-1',
          accessKeyId: 'key',
          secretAccessKey: 'secret',
        }),
      } as any;

      await sandbox.mount(mockFilesystem, '/data/s3');

      // Verify apt-get install was called for s3fs
      const installCommand = commandsRun.find(cmd => cmd.includes('apt-get install') && cmd.includes('s3fs'));
      expect(installCommand).toBeDefined();

      // Verify warning about runtime installation and startup tip
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('s3fs not found'));
      expect(loggerInfoSpy).toHaveBeenCalledWith(expect.stringContaining('createMountableTemplate'));

      loggerWarnSpy.mockRestore();
      loggerInfoSpy.mockRestore();
    });

    it('gives helpful error if s3fs installation fails', async () => {
      mockSandbox.commands.run.mockImplementation((cmd: string) => {
        // which s3fs returns not found
        if (cmd.includes('which s3fs')) {
          return Promise.resolve({ exitCode: 0, stdout: 'not found', stderr: '' });
        }

        // apt-get update succeeds
        if (cmd.includes('apt-get update')) {
          return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
        }

        // apt-get install fails
        if (cmd.includes('apt-get install')) {
          return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'E: Unable to locate package s3fs' });
        }

        return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      const mockFilesystem = {
        id: 'test-s3',
        name: 'S3Filesystem',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'test-bucket',
          region: 'us-east-1',
          accessKeyId: 'key',
          secretAccessKey: 'secret',
        }),
      } as any;

      const result = await sandbox.mount(mockFilesystem, '/data/s3');

      // Should fail with helpful error message
      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to install s3fs');
      // Should mention createMountableTemplate as a solution
      expect(result.error).toContain('createMountableTemplate');
    });

    it('skips installation if s3fs is already present', async () => {
      const commandsRun: string[] = [];

      mockSandbox.commands.run.mockImplementation((cmd: string) => {
        commandsRun.push(cmd);

        // s3fs is already installed
        if (cmd.includes('which s3fs')) {
          return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/s3fs', stderr: '' });
        }

        if (cmd.includes('id -u')) {
          return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
        }

        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      const mockFilesystem = {
        id: 'test-s3',
        name: 'S3Filesystem',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'test-bucket',
          region: 'us-east-1',
          accessKeyId: 'key',
          secretAccessKey: 'secret',
        }),
      } as any;

      await sandbox.mount(mockFilesystem, '/data/s3');

      // apt-get install should NOT be called
      const installCommand = commandsRun.find(cmd => cmd.includes('apt-get install'));
      expect(installCommand).toBeUndefined();
    });
  });

  describe('GCS (gcsfuse)', () => {
    it('installs gcsfuse if not present', async () => {
      const commandsRun: string[] = [];

      mockSandbox.commands.run.mockImplementation((cmd: string) => {
        commandsRun.push(cmd);

        // First 'which gcsfuse' returns not found, after install it's found
        if (cmd.includes('which gcsfuse')) {
          const alreadyInstalled = commandsRun.some(c => c.includes('apt-get install') && c.includes('gcsfuse'));
          if (alreadyInstalled) {
            return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/gcsfuse', stderr: '' });
          }
          return Promise.resolve({ exitCode: 0, stdout: 'not found', stderr: '' });
        }

        // apt-get and other setup commands succeed
        if (cmd.includes('apt-get') || cmd.includes('tee') || cmd.includes('apt-key')) {
          return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
        }

        if (cmd.includes('id -u')) {
          return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
        }

        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      const mockFilesystem = {
        id: 'test-gcs',
        name: 'GCSFilesystem',
        provider: 'gcs',
        status: 'ready',
        getMountConfig: () => ({
          type: 'gcs',
          bucket: 'test-bucket',
          serviceAccountKey: JSON.stringify({ type: 'service_account', project_id: 'test' }),
        }),
      } as any;

      await sandbox.mount(mockFilesystem, '/data/gcs');

      // Verify gcsfuse installation commands were run
      const installCommand = commandsRun.find(cmd => cmd.includes('apt-get install') && cmd.includes('gcsfuse'));
      expect(installCommand).toBeDefined();

      // Also verify the apt repo was added
      const repoCommand = commandsRun.find(cmd => cmd.includes('gcsfuse-jammy'));
      expect(repoCommand).toBeDefined();
    });

    it('skips installation if gcsfuse is already present', async () => {
      const commandsRun: string[] = [];

      mockSandbox.commands.run.mockImplementation((cmd: string) => {
        commandsRun.push(cmd);

        // gcsfuse is already installed
        if (cmd.includes('which gcsfuse')) {
          return Promise.resolve({ exitCode: 0, stdout: '/usr/bin/gcsfuse', stderr: '' });
        }

        if (cmd.includes('id -u')) {
          return Promise.resolve({ exitCode: 0, stdout: '1000\n1000', stderr: '' });
        }

        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const sandbox = new E2BSandbox();
      await sandbox._start();

      const mockFilesystem = {
        id: 'test-gcs',
        name: 'GCSFilesystem',
        provider: 'gcs',
        status: 'ready',
        getMountConfig: () => ({
          type: 'gcs',
          bucket: 'test-bucket',
          serviceAccountKey: JSON.stringify({ type: 'service_account', project_id: 'test' }),
        }),
      } as any;

      await sandbox.mount(mockFilesystem, '/data/gcs');

      // apt-get install should NOT be called
      const installCommand = commandsRun.find(cmd => cmd.includes('apt-get install'));
      expect(installCommand).toBeUndefined();
    });
  });
});

/**
 * Internal method tests
 *
 * Tests for private/internal methods that handle error detection,
 * state management, and retry logic.
 */
describe('E2BSandbox Internal Methods', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  describe('isSandboxDeadError()', () => {
    it.each([
      'sandbox was not found',
      'Sandbox not found',
      'Sandbox sbx_123 not found',
      'Paused sandbox sbx_123 not found',
      'Sandbox is probably not running',
      'sandbox has been killed',
    ])('returns true for "%s"', errorMessage => {
      const sandbox = new E2BSandbox();
      expect((sandbox as any).isSandboxDeadError(new Error(errorMessage))).toBe(true);
    });

    it('returns false for regular errors', () => {
      const sandbox = new E2BSandbox();
      expect((sandbox as any).isSandboxDeadError(new Error('timeout'))).toBe(false);
      expect((sandbox as any).isSandboxDeadError(new Error('command failed'))).toBe(false);
      expect((sandbox as any).isSandboxDeadError(new Error('port is not open'))).toBe(false);
    });

    it('returns false for null/undefined', () => {
      const sandbox = new E2BSandbox();
      expect((sandbox as any).isSandboxDeadError(null)).toBe(false);
      expect((sandbox as any).isSandboxDeadError(undefined)).toBe(false);
    });
  });

  describe('handleSandboxTimeout()', () => {
    it('clears sandbox instance and sets status to stopped', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      expect(sandbox.status).toBe('running');
      expect((sandbox as any)._sandbox).not.toBeNull();

      (sandbox as any).handleSandboxTimeout();

      expect((sandbox as any)._sandbox).toBeNull();
      expect(sandbox.status).toBe('stopped');
    });

    it.each([
      { state: 'mounted', expectedState: 'pending', error: undefined },
      { state: 'mounting', expectedState: 'pending', error: undefined },
      { state: 'error', expectedState: 'pending', error: 'transient mount failure' },
      { state: 'unsupported', expectedState: 'unsupported', error: 'unsupported filesystem' },
      { state: 'unavailable', expectedState: 'unavailable', error: 'filesystem unavailable' },
    ] as const)('handles $state mounts correctly and preserves their metadata', ({ state, expectedState, error }) => {
      const config = { type: 's3', bucket: 'test-bucket', region: 'us-east-1' } as const;
      const filesystem = {
        id: 'test-s3',
        name: 'S3Filesystem',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => config,
      } as any;
      const sandbox = new E2BSandbox();
      sandbox.mounts.add({ '/data': filesystem });
      sandbox.mounts.set('/data', { state, config, error });
      const configHash = sandbox.mounts.get('/data')?.configHash;
      expect(configHash).toBeDefined();

      (sandbox as any).handleSandboxTimeout();

      const entry = sandbox.mounts.get('/data');
      expect(entry?.filesystem).toBe(filesystem);
      expect(entry?.config).toBe(config);
      expect(entry?.configHash).toBe(configHash);
      expect(entry?.state).toBe(expectedState);
      expect(entry?.error).toBe(expectedState === 'pending' ? undefined : error);
    });
  });

  describe('executeCommand retry on dead sandbox', () => {
    it('retries once when sandbox is dead', async () => {
      const { Sandbox } = await import('e2b');
      const sandbox = new E2BSandbox();
      await sandbox._start();

      const filesystem = {
        id: 'test-s3',
        name: 'S3Filesystem',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => ({
          type: 's3',
          bucket: 'test-bucket',
          region: 'us-east-1',
          accessKeyId: 'test-key',
          secretAccessKey: 'test-secret',
        }),
      } as any;
      sandbox.mounts.add({ '/data': filesystem });
      sandbox.mounts.set('/data', { state: 'error', error: 'transient mount failure' });

      let callCount = 0;
      mockSandbox.commands.run.mockImplementation((_cmd: string, opts?: any) => {
        callCount++;
        if (callCount === 1) {
          throw new Error('Sandbox sbx_123 not found');
        }
        const result = { exitCode: 0, stdout: 'ok', stderr: '' };
        if (opts?.background) {
          return Promise.resolve(createMockCommandHandle(result, opts));
        }
        return Promise.resolve(result);
      });

      const result = await sandbox.executeCommand('echo', ['test']);

      // Should succeed on retry (auto-restarts sandbox)
      expect(result.success).toBe(true);
      // create called once in initial start(), once in retry start()
      expect(Sandbox.create).toHaveBeenCalledTimes(2);
      expect(sandbox.mounts.get('/data')).toMatchObject({
        filesystem,
        state: 'mounted',
      });
      expect(sandbox.mounts.get('/data')?.error).toBeUndefined();
    });

    it('does not retry infinitely (only once)', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // Always throw dead sandbox error
      mockSandbox.commands.run.mockImplementation(() => {
        throw new Error('sandbox was not found');
      });

      // Second attempt also fails — should throw (not retry forever)
      await expect(sandbox.executeCommand('echo', ['test'])).rejects.toThrow('sandbox was not found');
    });

    it('extracts result from E2B error object', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      // Simulate E2B error with embedded result — spawn throws with result attached
      const e2bError = Object.assign(new Error('Command failed'), {
        result: { exitCode: 127, stdout: '', stderr: 'command not found' },
      });
      mockSandbox.commands.run.mockImplementationOnce((_cmd: string, opts?: any) => {
        if (opts?.background) {
          // E2B handle.wait() rejects with the error
          const handle = createMockCommandHandle({ exitCode: 0, stdout: '', stderr: '' }, opts);
          handle.wait.mockRejectedValue(e2bError);
          return Promise.resolve(handle);
        }
        return Promise.reject(e2bError);
      });

      const result = await sandbox.executeCommand('nonexistent');

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(127);
      expect(result.stderr).toContain('command not found');
    });

    it('applies retention limits to output attached to an E2B error', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      const onStdout = vi.fn();
      const onStderr = vi.fn();
      const e2bError = Object.assign(new Error('Command failed'), {
        result: { exitCode: 1, stdout: 'abcdef', stderr: 'warning' },
      });
      mockSandbox.commands.run.mockImplementationOnce((_cmd: string, opts?: any) => {
        const handle = createMockCommandHandle({ exitCode: 0, stdout: '', stderr: '' }, opts);
        handle.wait.mockRejectedValue(e2bError);
        return Promise.resolve(handle);
      });

      const result = await sandbox.executeCommand('failing-command', [], {
        maxRetainedBytes: 4,
        onStdout,
        onStderr,
      });

      expect(result).toMatchObject({
        success: false,
        exitCode: 1,
        stdout: 'cdef',
        stderr: 'ning\nError: Command failed',
        stdoutTruncated: true,
        stderrTruncated: true,
      });
      expect(onStdout).toHaveBeenCalledOnce();
      expect(onStdout).toHaveBeenCalledWith('abcdef');
      expect(onStderr).toHaveBeenCalledOnce();
      expect(onStderr).toHaveBeenCalledWith('warning');
    });

    it('does not duplicate streamed output and preserves the terminal error', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      mockSandbox.commands.run.mockImplementationOnce((_cmd: string, opts?: any) => {
        const handle = createMockCommandHandle({ exitCode: 0, stdout: '', stderr: '' }, opts);
        handle.wait.mockImplementation(async () => {
          opts?.onStdout?.('partial result');
          opts?.onStderr?.('cleanup warning');
          throw Object.assign(new Error('Sandbox is probably not running anymore'), {
            result: { exitCode: 137, stdout: 'partial result', stderr: 'cleanup warning' },
          });
        });
        return Promise.resolve(handle);
      });

      const result = await sandbox.executeCommand('long-running-command');

      expect(result).toMatchObject({
        success: false,
        exitCode: 137,
        stdout: 'partial result',
        stderr: 'cleanup warning\nError: Sandbox is probably not running anymore',
      });
    });
  });

  describe('mount() unsupported type', () => {
    it('returns failure for unsupported mount config type', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      const mockFilesystem = {
        id: 'test-unknown',
        name: 'UnknownFS',
        provider: 'unknown',
        status: 'ready',
        getMountConfig: () => ({ type: 'ftp', bucket: 'test' }),
      } as any;

      mockSandbox.commands.run.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '' });

      const result = await sandbox.mount(mockFilesystem, '/data/ftp');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Unsupported mount type');
      expect(result.error).toContain('ftp');
    });
  });

  describe('mount() non-empty directory safety check', () => {
    it('rejects mounting to non-empty directory', async () => {
      const sandbox = new E2BSandbox();
      await sandbox._start();

      mockSandbox.commands.run.mockImplementation((cmd: string) => {
        // Safety check: directory exists and is non-empty
        if (cmd.includes('ls -A')) {
          return Promise.resolve({ exitCode: 0, stdout: 'non-empty', stderr: '' });
        }
        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      });

      const mockFilesystem = {
        id: 'fs',
        name: 'FS',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's' }),
      } as any;

      const result = await sandbox.mount(mockFilesystem, '/data/existing');

      expect(result.success).toBe(false);
      expect(result.error).toContain('not empty');
    });
  });
});

/**
 * Self-hosted connection options tests
 */
describe('E2BSandbox Self-Hosted Connection Options', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('forwards domain/apiUrl/apiKey/accessToken to Sandbox.create', async () => {
    const { Sandbox } = await import('e2b');
    const sandbox = new E2BSandbox({
      domain: 'custom.dev',
      apiUrl: 'http://localhost:3000',
      apiKey: 'test-key',
      accessToken: 'test-token',
    });

    await sandbox._start();

    expect(Sandbox.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        domain: 'custom.dev',
        apiUrl: 'http://localhost:3000',
        apiKey: 'test-key',
        accessToken: 'test-token',
      }),
    );
  });

  it('forwards connection opts to Sandbox.list', async () => {
    const { Sandbox } = await import('e2b');
    const sandbox = new E2BSandbox({
      domain: 'custom.dev',
      apiKey: 'test-key',
    });

    await sandbox._start();

    expect(Sandbox.list).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: 'custom.dev',
        apiKey: 'test-key',
      }),
    );
  });

  it('forwards connection opts to Sandbox.connect', async () => {
    const { Sandbox } = await import('e2b');

    // Mock finding existing sandbox so connect is called
    (Sandbox.list as any).mockReturnValue({
      nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox', state: 'running' }]),
    });

    const sandbox = new E2BSandbox({
      id: 'connect-test',
      domain: 'custom.dev',
      apiKey: 'test-key',
    });

    await sandbox._start();

    expect(Sandbox.connect).toHaveBeenCalledWith(
      'existing-sandbox',
      expect.objectContaining({
        domain: 'custom.dev',
        apiKey: 'test-key',
      }),
    );

    // Reset mock
    (Sandbox.list as any).mockReturnValue({
      nextItems: vi.fn().mockResolvedValue([]),
    });
  });

  it('forwards connection opts to Template.exists and Template.build', async () => {
    const { Template } = await import('e2b');

    // Template.exists returns false so build is called
    (Template.exists as any).mockResolvedValue(false);

    const sandbox = new E2BSandbox({
      domain: 'custom.dev',
      apiKey: 'test-key',
    });

    await sandbox._start();

    expect(Template.exists).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        domain: 'custom.dev',
        apiKey: 'test-key',
      }),
    );

    expect(Template.build).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({
        domain: 'custom.dev',
        apiKey: 'test-key',
      }),
    );
  });

  it('omits connection opts when not configured', async () => {
    const { Sandbox, Template } = await import('e2b');

    (Template.exists as any).mockResolvedValue(false);

    const sandbox = new E2BSandbox();
    await sandbox._start();

    // create should not contain domain/apiUrl/apiKey/accessToken
    const createOpts = (Sandbox.create as any).mock.calls[0][1];
    expect(createOpts).not.toHaveProperty('domain');
    expect(createOpts).not.toHaveProperty('apiUrl');
    expect(createOpts).not.toHaveProperty('apiKey');
    expect(createOpts).not.toHaveProperty('accessToken');

    // list should not contain connection opts
    const listOpts = (Sandbox.list as any).mock.calls[0][0];
    expect(listOpts).not.toHaveProperty('domain');
    expect(listOpts).not.toHaveProperty('apiUrl');
    expect(listOpts).not.toHaveProperty('apiKey');
    expect(listOpts).not.toHaveProperty('accessToken');
  });
});

describe('networking', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('getPortUrl returns an https URL built from getHost', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();

    await expect(sandbox.networking.getPortUrl(3000)).resolves.toBe('https://3000-mock-sandbox-id.e2b.app');
    expect(mockSandbox.getHost).toHaveBeenCalledWith(3000);
  });

  it('getPortUrl returns null before the sandbox is started', async () => {
    const sandbox = new E2BSandbox();
    await expect(sandbox.networking.getPortUrl(3000)).resolves.toBeNull();
  });

  it('getPortUrl derives the URL by identity lookup when detached, without connecting', async () => {
    const { Sandbox } = await import('e2b');
    (Sandbox.list as any).mockReturnValue({
      nextItems: vi.fn().mockResolvedValue([{ sandboxId: 'existing-sandbox-id', state: 'paused' }]),
    });

    const sandbox = new E2BSandbox({ id: 'my-preview' });

    await expect(sandbox.networking.getPortUrl(4111)).resolves.toBe('https://4111-existing-sandbox-id.e2b.app');
    expect(Sandbox.connect).not.toHaveBeenCalled();
  });

  it('getPortUrl returns null when getHost throws', async () => {
    mockSandbox.getHost.mockImplementation(() => {
      throw new Error('no host');
    });

    const sandbox = new E2BSandbox();
    await sandbox._start();

    await expect(sandbox.networking.getPortUrl(3000)).resolves.toBeNull();
  });
});

describe('writeFiles()', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await resetMockDefaults();
  });

  it('forwards string files to the SDK bulk write', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();
    await sandbox.writeFiles([
      { path: '/app/index.mjs', content: 'export {}' },
      { path: '/app/package.json', content: '{}' },
    ]);

    expect(mockSandbox.files.write).toHaveBeenCalledTimes(1);
    expect(mockSandbox.files.write).toHaveBeenCalledWith([
      { path: '/app/index.mjs', data: 'export {}' },
      { path: '/app/package.json', data: '{}' },
    ]);
  });

  it('converts Buffer content to a Blob', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();
    await sandbox.writeFiles([{ path: '/app/data.bin', content: Buffer.from([1, 2, 3]) }]);

    const entries = mockSandbox.files.write.mock.calls[0]![0];
    expect(entries[0].path).toBe('/app/data.bin');
    expect(entries[0].data).toBeInstanceOf(Blob);
    expect(new Uint8Array(await entries[0].data.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('starts the sandbox if not already running', async () => {
    const sandbox = new E2BSandbox();
    await sandbox.writeFiles([{ path: '/app/a.txt', content: 'hi' }]);

    const { Sandbox } = await import('e2b');
    expect(Sandbox.create as any).toHaveBeenCalledTimes(1);
    expect(mockSandbox.files.write).toHaveBeenCalled();
  });

  it('rejects an explicit per-file mode without uploading', async () => {
    const sandbox = new E2BSandbox();
    await sandbox._start();
    await expect(sandbox.writeFiles([{ path: '/app/a.txt', content: 'hi', mode: 0o600 }])).rejects.toThrow(
      SandboxUnsupportedFeatureError,
    );
    expect(mockSandbox.files.write).not.toHaveBeenCalled();
  });
});

/**
 * Shared conformance tests from _test-utils.
 * These validate that E2BSandbox conforms to the WorkspaceSandbox contract.
 */
describe('E2BSandbox Shared Conformance', () => {
  let sandbox: E2BSandbox;

  beforeAll(async () => {
    sandbox = new E2BSandbox({ id: `conformance-${Date.now()}` });
    await sandbox._start();
  });

  afterAll(async () => {
    if (sandbox?.destroy) await sandbox._destroy();
  });

  const getContext = () => ({
    sandbox: sandbox as any,
    capabilities: {
      supportsMounting: true,
      supportsReconnection: false,
      supportsConcurrency: true,
      supportsEnvVars: true,
      supportsWorkingDirectory: true,
      supportsTimeout: true,
      defaultCommandTimeout: 5000,
      supportsStreaming: true,
    },
    testTimeout: 5000,
    fastOnly: false,
    createSandbox: () => new E2BSandbox(),
  });

  createSandboxLifecycleTests(getContext);
  createMountOperationsTests(getContext);
});

describe('E2BSandbox.clone', () => {
  it('constructs an unstarted sibling without any I/O', () => {
    const template = new E2BSandbox({ apiKey: 'e2b-key', template: 'base-tpl', timeout: 120_000 });

    const child = template.clone({ id: 'mc-project-1' });

    expect(child).toBeInstanceOf(E2BSandbox);
    expect(child).not.toBe(template);
    expect(child.id).toBe('mc-project-1');
    expect(child.status).toBe('pending');
  });

  it('inherits template config and applies env override', () => {
    const template = new E2BSandbox({ apiKey: 'e2b-key', template: 'base-tpl', env: { BASE: '1' } });

    const child = template.clone({ env: { GITHUB_TOKEN: 'ghs_abc' } });

    expect(child['_constructorOptions']).toMatchObject({
      apiKey: 'e2b-key',
      template: 'base-tpl',
      env: { GITHUB_TOKEN: 'ghs_abc' },
    });
  });

  it('maps idleTimeoutMinutes to the E2B timeout in milliseconds', () => {
    const template = new E2BSandbox({ apiKey: 'e2b-key', timeout: 120_000 });

    const child = template.clone({ idleTimeoutMinutes: 15 });

    expect(child['_constructorOptions']).toMatchObject({ timeout: 900_000 });
  });

  it('inherits the configured lifecycle', () => {
    const template = new E2BSandbox({ apiKey: 'e2b-key', lifecycle: { onTimeout: 'kill' } });

    const child = template.clone({ id: 'mc-project-1' });

    expect(child['_constructorOptions']).toMatchObject({ lifecycle: { onTimeout: 'kill' } });
  });

  it('inherits template defaults when no overrides are passed', () => {
    const template = new E2BSandbox({ apiKey: 'e2b-key', timeout: 120_000, env: { BASE: '1' } });

    const child = template.clone();

    expect(child.id).not.toBe(template.id);
    expect(child['_constructorOptions']).toMatchObject({ apiKey: 'e2b-key', timeout: 120_000, env: { BASE: '1' } });
  });
});
