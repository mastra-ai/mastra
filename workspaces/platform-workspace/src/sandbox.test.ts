import { createHash } from 'node:crypto';

import { supportsNetworking } from '@mastra/core/workspace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { E2BExecLease, E2BExecOptions, E2BExecResult, E2BExecRunner } from './e2b-exec.js';
import { PlatformFactorySandbox } from './factory-sandbox.js';
import { commandInCwd, PlatformSandbox } from './sandbox.js';
import { serializeSandboxTemplate, Template } from './template.js';

function json(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
}

/**
 * Wire-shape of a successful `POST /sandbox/:id/exec-lease` response, used
 * across tests that exercise the exec path.
 */
function leaseResponse(overrides: { jwt?: string; expiresAt?: string | null } = {}) {
  return json({
    provider: 'e2b',
    sandboxId: 'sbx_test',
    providerResourceId: 'e2b_sbx_test',
    jwt: overrides.jwt ?? 'jwt.value.here',
    wsEndpoint: 'https://49983-e2b-sbx-test.e2b.app',
    subprotocol: 'e2b-access-token',
    // Explicit key check so `expiresAt: null` isn't collapsed to the default
    // by nullish coalescing (which treats null and undefined the same).
    expiresAt: 'expiresAt' in overrides ? overrides.expiresAt : '2030-01-01T00:00:00.000Z',
  });
}

function e2bLeaseResponse() {
  return json({
    provider: 'e2b',
    sandboxId: 'sbx_1',
    providerResourceId: 'e2b_sbx_1',
    jwt: 'envd-access-token',
    wsEndpoint: 'https://49983-e2b-sbx-1.e2b.app',
    subprotocol: 'e2b-access-token',
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
}

/**
 * Build an E2B exec runner that completes every command with the given exit
 * code and output, so tests can exercise `executeCommand` without a real VM.
 * Calls are captured so tests can assert on the lease and options each run used.
 */
function fakeExecRunner(script: { exitCode: number; stdout?: string; stderr?: string }): {
  runner: E2BExecRunner;
  calls: ExecCall[];
} {
  const calls: ExecCall[] = [];
  const runner: E2BExecRunner = async (lease, options) => {
    calls.push({ lease, options });
    return execResult(script);
  };
  return { runner, calls };
}

interface ExecCall {
  lease: E2BExecLease;
  options: E2BExecOptions;
}

function execResult(script: { exitCode: number; stdout?: string; stderr?: string }): E2BExecResult {
  return {
    exitCode: script.exitCode,
    stdout: script.stdout ?? '',
    stderr: script.stderr ?? '',
    truncated: false,
    timedOut: false,
  };
}

/** A run that ended without an exit code and did not time out — a transport failure. */
function transportFailure(closeReason = 'socket hang up'): E2BExecResult {
  return { exitCode: null, stdout: '', stderr: '', truncated: false, timedOut: false, closeReason };
}

const GITHUB_CONFIG_KEYS = [
  'http.https://github.com.extraHeader',
  'http.https://github.com/.extraHeader',
  'http.https://github.com..extraHeader',
  'http.https://github.com./.extraHeader',
  'http.https://api.github.com./.extraHeader',
  'http.https://*.github.com..extraHeader',
  'credential.https://github.com..helper',
  'http.https://user@github.com:443/octocat.extraHeader',
  'http.github.com.extraHeader',
  'http.https://*.github.com.extraHeader',
  'http.https://gist.github.*.extraHeader',
  'http.https://uploads.github.*.extraHeader',
  'http.https://*.*.extraHeader',
  'http.https://api.github.com/.extraheader',
  'http.extraHeader',
  'HTTP.EXTRAHEADER',
  'http.cookieFile',
  'credential.helper',
  'credential.https://github.com.helper',
  'credential.https://github.com/.username',
];
const OTHER_HOST_CONFIG_KEYS = [
  'http.https://gitlab.com.extraHeader',
  'http.https://github.com.evil.example/.extraHeader',
  'http.https://*.gitlab.com.extraHeader',
  'http.https://gist.github.*.example.extraHeader',
  'credential.https://gitlab.com.helper',
  'http.sslVerify',
  'url.https://vault.test/git/.insteadOf',
];

describe('PlatformSandbox', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates a sandbox, mints an exec lease, and runs the command over envd', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox._start();
    const result = await sandbox.executeCommand('echo', ['ok'], { cwd: '/workspace', env: { A: '1' } });

    expect(result).toMatchObject({ success: true, exitCode: 0, stdout: 'ok', stderr: '', command: 'echo ok' });
    // Provision request first.
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    expect(await (fetchMock.mock.calls[0]![1].body as string)).toContain('env_123');
    // Then the exec-lease mint — no /exec HTTP hit.
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/exec-lease',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Exec ran against the leased VM's envd endpoint with the lease's token.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.lease).toMatchObject({
      sandboxId: 'sbx_test',
      jwt: 'jwt.value.here',
      wsEndpoint: 'https://49983-e2b-sbx-test.e2b.app',
    });
    // The command changes into cwd in the shell and carries the per-call env.
    expect(calls[0]!.options).toMatchObject({
      command: commandInCwd('echo ok', '/workspace', undefined),
      env: { A: '1' },
    });
  });

  it('drops GitHub credentials from a call whose own VM acquisition lands on a vault VM', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z', vault: true }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    // Built by a caller that has not seen the VM yet; executeCommand provisions a vault VM.
    await sandbox.executeCommand('git', ['fetch'], {
      env: {
        GH_TOKEN: 'ghs_real',
        GH_TOKEN_2: 'ghs_real_2',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://github.com/octocat/hello.extraHeader',
        GIT_CONFIG_VALUE_0: 'Authorization: Basic secret',
        GIT_TERMINAL_PROMPT: '0',
        GITLAB_HOST_TOKEN: 'glpat_kept',
      },
    });

    expect(sandbox.vault).toBe(true);
    expect(calls[0]!.options.env).toEqual({ GIT_TERMINAL_PROMPT: '0', GITLAB_HOST_TOKEN: 'glpat_kept' });
  });

  it.each([
    ...GITHUB_CONFIG_KEYS.map(key => [key, false] as const),
    ...OTHER_HOST_CONFIG_KEYS.map(key => [key, true] as const),
  ])('sends %s to a vault VM: %s', async (key, kept) => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z', vault: true }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox.executeCommand('git', ['fetch'], {
      env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: 'value', A: '1' },
    });

    expect(calls[0]!.options.env).toEqual(
      kept ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: 'value', A: '1' } : { A: '1' },
    );
  });

  it('drops GITHUB_TOKEN and only the github.com config pairs, renumbering the rest', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z', vault: true }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox.executeCommand('git', ['fetch'], {
      env: {
        GITHUB_TOKEN: 'ghs_real',
        GH_ENTERPRISE_TOKEN: 'ghs_ent',
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'http.https://github.com/octocat/hello.extraHeader',
        GIT_CONFIG_VALUE_0: 'Authorization: Basic secret',
        GIT_CONFIG_KEY_1: 'http.https://gitlab.com/group/proj.extraHeader',
        GIT_CONFIG_VALUE_1: 'Authorization: Basic gitlab',
        GIT_CONFIG_KEY_2: 'HTTP.https://github.com/octocat/hello.git.extraHeader',
        GIT_CONFIG_VALUE_2: 'Authorization: Basic secret',
      },
    });

    expect(calls[0]!.options.env).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://gitlab.com/group/proj.extraHeader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic gitlab',
    });
  });

  it('keeps per-call GitHub credentials for a VM that is not vault', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox.executeCommand('gh', ['pr', 'create'], { env: { GH_TOKEN: 'ghs_real' } });

    expect(sandbox.vault).toBe(false);
    expect(calls[0]!.options.env).toEqual({ GH_TOKEN: 'ghs_real' });
  });

  it('keeps per-call GitHub credentials for a reattached VM whose response does not report vault', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_existing', destroyedAt: null }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      sandboxId: 'sbx_existing',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox.executeCommand('gh', ['pr', 'create'], { env: { GH_TOKEN: 'ghs_real', A: '1' } });

    expect(sandbox.vault).toBe(false);
    expect(calls[0]!.options.env).toEqual({ GH_TOKEN: 'ghs_real', A: '1' });
  });

  it('drops GitHub credentials when the VM is replaced between acquisition and dispatch', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    let sandbox!: PlatformSandbox;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockImplementationOnce(async () => {
        // Another call replaced the VM while this one was waiting for a lease.
        (sandbox as unknown as { _sandboxId: string })._sandboxId = 'sbx_2';
        return leaseResponse();
      });
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox.executeCommand('gh', ['pr', 'create'], { env: { GH_TOKEN: 'ghs_real', A: '1' } });

    expect(sandbox.vault).toBe(false);
    expect(calls[0]!.options.env).toEqual({ A: '1' });
  });

  it('never reuses a cached lease minted for a VM that has been replaced', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.sbx_1' }))
      .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.sbx_2' }));
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });
    await sandbox.executeCommand('true');
    (sandbox as unknown as { _sandboxId: string })._sandboxId = 'sbx_2';

    await sandbox.executeCommand('gh', ['pr', 'create'], { env: { GH_TOKEN: 'ghs_real' } });

    expect(String(fetchMock.mock.calls[2]![0])).toContain('/sandbox/sbx_2/exec-lease');
    expect(calls[1]!.lease.jwt).not.toBe('jwt.sbx_1');
    expect(calls[1]!.options.env).toEqual({ GH_TOKEN: 'ghs_real' });
  });

  it('never joins or caches a lease that is in flight for a VM that has been replaced', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    let releaseOld!: () => void;
    const oldLease = new Promise<Response>(resolve => {
      releaseOld = () => resolve(leaseResponse({ jwt: 'jwt.sbx_1' }));
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockReturnValueOnce(oldLease)
      .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.sbx_2' }));
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });
    const internals = sandbox as unknown as { _sandboxId: string; _lease: { boundTo: string } | null };

    const oldCall = sandbox.executeCommand('gh', ['pr', 'view'], { env: { GH_TOKEN: 'ghs_real', A: '1' } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    internals._sandboxId = 'sbx_2';
    const newCall = sandbox.executeCommand('gh', ['pr', 'create'], { env: { GH_TOKEN: 'ghs_real', A: '1' } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    releaseOld();
    await Promise.all([oldCall, newCall]);

    expect(String(fetchMock.mock.calls[2]![0])).toContain('/sandbox/sbx_2/exec-lease');
    expect(internals._lease?.boundTo).toBe('sbx_2');
    const envs = calls.map(call => call.options.env);
    // The call still holding the old VM's lease gets no GitHub credential; the new VM's call does.
    expect(envs).toContainEqual({ A: '1' });
    expect(envs).toContainEqual({ GH_TOKEN: 'ghs_real', A: '1' });
  });

  it('ignores a late checkpoint answer about a VM that has been replaced', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    let answer!: () => void;
    const checkpoint = new Promise<Response>(resolve => {
      answer = () => resolve(json({ checkpointName: 'mastra-checkpoint-abc123', status: 'skipped' }));
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockReturnValueOnce(checkpoint);
    const sandbox = new PlatformSandbox({
      id: 'mc-session-42',
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });
    await sandbox._start();
    const internals = sandbox as unknown as { _sandboxId: string | undefined };

    const capture = sandbox.captureCheckpoint();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    internals._sandboxId = 'sbx_2';
    sandbox.vault = true;
    answer();
    await capture;

    expect(internals._sandboxId).toBe('sbx_2');
    expect(sandbox.vault).toBe(true);
  });

  it('uses the regional workspace proxy URL for sandbox requests', async () => {
    vi.stubEnv('MASTRA_PLATFORM_REGION', 'eu');
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await sandbox._start();

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://workspaces.eu.mastra.ai/v1/e2b/projects/proj_123/sandbox',
    );
  });

  it('setEnv after construction reaches subsequent execs', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });
    await sandbox._start();

    // Hosts install rotating credentials (e.g. GH_TOKEN) at runtime; the
    // value must reach every later exec without touching the VM's own env.
    sandbox.setEnv(env => ({ ...env, GH_TOKEN: 'ghs_fresh' }));
    await sandbox.executeCommand('gh', ['auth', 'status']);
    expect(calls[0]!.options.env).toEqual({ GH_TOKEN: 'ghs_fresh' });

    // Per-call env wins over the sandbox env; other keys still ride along.
    sandbox.setEnv(env => ({ ...env, GH_TOKEN: 'ghs_rotated' }));
    await sandbox.executeCommand('echo', ['ok'], { env: { A: '1' } });
    expect(calls[1]!.options.env).toEqual({ GH_TOKEN: 'ghs_rotated', A: '1' });
  });

  it('submits the template definition with sandbox creation and propagates it to clones', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const template = Template().setWorkdir('/workspace/repo').runCmd('pnpm build');
    const definition = serializeSandboxTemplate(template);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(json({ id: 'sbx_2', createdAt: '2026-06-26T00:01:00.000Z' }));
    const parent = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      template,
      fetch: fetchMock,
    });

    await parent._start();
    await parent.clone()._start();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, options] of fetchMock.mock.calls) {
      expect(String(url)).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
      expect(JSON.parse(options.body as string)).toMatchObject({
        environmentId: 'env_123',
        templateDefinition: definition,
      });
      expect(JSON.parse(options.body as string)).not.toHaveProperty('templateId');
    }
  });

  it('submits ephemeral template envs separately from the serialized definition and propagates them to clones', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const template = Template().setEnvs({ GH_TOKEN: 'ghs_build_only' }, { ephemeral: true }).runCmd('pnpm build');
    const definition = serializeSandboxTemplate(template);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(json({ id: 'sbx_2', createdAt: '2026-06-26T00:01:00.000Z' }));
    const parent = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      template,
      fetch: fetchMock,
    });

    await parent._start();
    await parent.clone()._start();

    for (const [, options] of fetchMock.mock.calls) {
      expect(JSON.parse(options.body as string)).toMatchObject({
        templateDefinition: definition,
        templateBuildEnvs: { GH_TOKEN: 'ghs_build_only' },
      });
    }
    expect(JSON.stringify(definition)).not.toContain('ghs_build_only');
  });

  it('uses E2B routes for a template-backed sandbox even when a stale SANDBOX_PROVIDER is set', async () => {
    vi.stubEnv('SANDBOX_PROVIDER', 'railway');
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      template: Template().runCmd('true'),
      fetch: fetchMock,
    });

    await sandbox._start();
    await sandbox.getInfo();

    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1');
  });

  it('resolves a lazy template and surfaces templatePending when the platform boots on a fallback', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const template = Template().setWorkdir('/workspace/repo').runCmd('pnpm install');
    const definition = serializeSandboxTemplate(template);
    const resolveTemplate = vi.fn().mockResolvedValue(template);
    const fetchMock = vi.fn().mockResolvedValueOnce(
      json({
        id: 'sbx_1',
        createdAt: '2026-06-26T00:00:00.000Z',
        templatePending: { templateId: 'tpl_pending', retryAfterMs: 5_000 },
      }),
    );
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      template: resolveTemplate,
      fetch: fetchMock,
    });

    expect(resolveTemplate).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    await sandbox._start();

    expect(resolveTemplate).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body).toMatchObject({ templateDefinition: definition });
    expect(body).not.toHaveProperty('templateId');
    expect(sandbox.templatePending).toEqual({ templateId: 'tpl_pending', retryAfterMs: 5_000 });
  });

  it('reuses the resolved template definition when a dead provider sandbox requires fresh provisioning', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const template = Template().runCmd('pnpm install');
    const definition = serializeSandboxTemplate(template);
    const resolveTemplate = vi.fn().mockResolvedValue(template);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(json({ error: { message: 'not found', type: 'not_found' } }, { status: 404 }))
      .mockResolvedValueOnce(json({ id: 'sbx_2', createdAt: '2026-06-26T00:01:00.000Z' }));
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      template: resolveTemplate,
      fetch: fetchMock,
    });

    await sandbox._start();
    sandbox.status = 'stopped';
    await sandbox._start();

    expect(resolveTemplate).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/sandbox/sbx_1');
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body as string)).toMatchObject({
      templateDefinition: definition,
    });
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body as string)).not.toHaveProperty('templateId');
  });

  it('does not resolve a lazy template when reattaching to an existing sandbox', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const resolveTemplate = vi.fn().mockResolvedValue(Template().runCmd('pnpm install'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_existing', createdAt: '2026-06-26T00:00:00.000Z', destroyedAt: null }));
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      sandboxId: 'sbx_existing',
      template: resolveTemplate,
      fetch: fetchMock,
    });

    await sandbox._start();

    expect(resolveTemplate).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_existing',
    );
  });

  it('falls back to ordinary sandbox creation when a lazy template cannot be resolved', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const resolveTemplate = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      template: resolveTemplate,
      fetch: fetchMock,
    });

    await sandbox._start();

    expect(resolveTemplate).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).not.toHaveProperty('templateDefinition');
  });

  it('leaves templatePending undefined when the platform boots on the exact template', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const template = Template().runCmd('pnpm install');
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      template,
      fetch: fetchMock,
    });

    await sandbox._start();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toMatchObject({
      templateDefinition: serializeSandboxTemplate(template),
    });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).not.toHaveProperty('templateId');
    expect(sandbox.templatePending).toBeUndefined();
  });

  describe('vault mode', () => {
    it.each([
      ['carries the acting user on every proxy request of a vault sandbox', 'user_owner', 'user_owner'],
      ['runs a non-vault sandbox with no acting user', undefined, null],
    ])('%s', async (_name, actingUserId, header) => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const vault = actingUserId !== undefined;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_test', vault }))
        .mockResolvedValueOnce(leaseResponse())
        .mockResolvedValueOnce(json({ id: 'sbx_test', status: 'running', vault }))
        .mockResolvedValueOnce(leaseResponse())
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const options = {
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        ...(actingUserId ? { actingUserId } : {}),
        fetch: fetchMock,
      };
      const first = new PlatformSandbox({ ...options, e2bExecRunner: fakeExecRunner({ exitCode: 0 }).runner });
      await first._start();
      await first.executeCommand('true');
      const reattached = new PlatformSandbox({
        ...options,
        sandboxId: 'sbx_test',
        e2bExecRunner: fakeExecRunner({ exitCode: 0 }).runner,
      });
      await reattached._start();
      await reattached.executeCommand('true');
      await reattached._destroy();

      const requests = fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`);
      expect(requests).toEqual([
        expect.stringMatching(/^POST .*\/sandbox$/),
        expect.stringMatching(/^POST .*\/sandbox\/sbx_test\/exec-lease$/),
        expect.stringMatching(/^GET .*\/sandbox\/sbx_test$/),
        expect.stringMatching(/^POST .*\/sandbox\/sbx_test\/exec-lease$/),
        expect.stringMatching(/^DELETE .*\/sandbox\/sbx_test$/),
      ]);
      for (const [, init] of fetchMock.mock.calls) {
        expect((init.headers as Headers).get('x-acting-user-id')).toBe(header);
      }
    });

    const create = (response: Record<string, unknown>, sandboxId?: string, ...later: Record<string, unknown>[]) => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json(response));
      for (const next of later) fetchMock.mockResolvedValueOnce(json(next));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        ...(sandboxId ? { sandboxId } : {}),
        fetch: fetchMock,
      });
      return sandbox;
    };

    it('is unknown before the sandbox starts', () => {
      expect(create({ id: 'sbx_1' }).vault).toBeUndefined();
    });

    it('reports a vault provision', async () => {
      const sandbox = create({ id: 'sbx_1', vault: true });
      await sandbox._start();
      expect(sandbox.vault).toBe(true);
    });

    it('reports a provision without the vault flag as not vault', async () => {
      const sandbox = create({ id: 'sbx_1' });
      await sandbox._start();
      expect(sandbox.vault).toBe(false);
    });

    it('treats a recovery-id reattach as not vault when the sandbox record does not report vault', async () => {
      const sandbox = create({ id: 'sbx_1', reattached: true }, undefined, { id: 'sbx_1' });
      await sandbox._start();
      expect(sandbox.vault).toBe(false);
    });

    it('learns vault from the recovery POST response', async () => {
      const sandbox = create({ id: 'sbx_1', reattached: true, vault: true });
      await sandbox._start();
      expect(sandbox.vault).toBe(true);
    });

    describe('reading the mode after a recovery-id reattach', () => {
      const boom = (status: number) =>
        json({ error: { message: 'boom', type: status === 400 ? 'bad_request' : 'internal_error' } }, { status });
      const reattached = () => json({ id: 'sbx_1', reattached: true });
      let calls: ExecCall[];
      const sandboxWith = (fetchMock: ReturnType<typeof vi.fn>) => {
        vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
        const exec = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
        calls = exec.calls;
        return new PlatformSandbox({
          accessToken: 'sk_test',
          projectId: 'proj_123',
          environmentId: 'env_123',
          fetch: fetchMock,
          e2bExecRunner: exec.runner,
        });
      };
      const vaultReads = (fetchMock: ReturnType<typeof vi.fn>) =>
        fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/sandbox/sbx_1') && !init?.method).length;
      // Runs a command carrying a GitHub token and returns the env the VM received.
      const execEnv = async (sandbox: PlatformSandbox) => {
        await sandbox.executeCommand('gh', ['pr', 'create'], { env: { GH_TOKEN: 'ghs_real', A: '1' } });
        return calls.at(-1)!.options.env;
      };

      beforeEach(() => {
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('retries a 503 and learns vault from the next answer', async () => {
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(reattached())
          .mockResolvedValueOnce(boom(503))
          .mockResolvedValueOnce(json({ id: 'sbx_1', vault: true }))
          .mockResolvedValueOnce(leaseResponse());
        const sandbox = sandboxWith(fetchMock);
        await sandbox.start();
        const refreshed = sandbox.refreshVault();
        await vi.runAllTimersAsync();
        await refreshed;
        expect(vaultReads(fetchMock)).toBe(2);
        expect(sandbox.vault).toBe(true);
        vi.useRealTimers();
        expect(await execEnv(sandbox)).toEqual({ A: '1' });
      });

      it('retries a network error and treats an answer without the flag as not vault', async () => {
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(reattached())
          .mockRejectedValueOnce(new TypeError('fetch failed'))
          .mockResolvedValueOnce(json({ id: 'sbx_1' }))
          .mockResolvedValueOnce(leaseResponse());
        const sandbox = sandboxWith(fetchMock);
        await sandbox.start();
        const refreshed = sandbox.refreshVault();
        await vi.runAllTimersAsync();
        await refreshed;
        expect(vaultReads(fetchMock)).toBe(2);
        expect(sandbox.vault).toBe(false);
        vi.useRealTimers();
        expect(await execEnv(sandbox)).toEqual({ GH_TOKEN: 'ghs_real', A: '1' });
      });

      it.each([true, false, undefined])(
        'uses the recovery POST mode (%s) without an extra GET before credential dispatch',
        async vault => {
          const fetchMock = vi.fn(async (url, init) => {
            if (String(url).endsWith('/exec-lease')) return leaseResponse();
            if (init?.method === 'POST')
              return json({ id: 'sbx_1', reattached: true, ...(vault === undefined ? {} : { vault }) });
            return boom(502);
          });
          const sandbox = sandboxWith(fetchMock);
          const started = sandbox.start();
          await vi.runAllTimersAsync();
          await started;
          expect(sandbox.vault).toBe(vault === true);
          expect(vaultReads(fetchMock)).toBe(0);
          vi.useRealTimers();
          expect(await execEnv(sandbox)).toEqual(vault === true ? { A: '1' } : { GH_TOKEN: 'ghs_real', A: '1' });
        },
      );

      it('does not change the reported token mode when a later read is unavailable', async () => {
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(reattached())
          .mockImplementation(async () => boom(502));
        const sandbox = sandboxWith(fetchMock);
        await sandbox.start();
        const refreshed = expect(sandbox.refreshVault()).rejects.toThrow('boom');
        await vi.runAllTimersAsync();
        await refreshed;
        expect(sandbox.vault).toBe(false);
        expect(vaultReads(fetchMock)).toBe(4);
      });

      it('does not retry a mode read returning 400', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(reattached()).mockResolvedValueOnce(boom(400));
        const sandbox = sandboxWith(fetchMock);
        await sandbox.start();
        await expect(sandbox.refreshVault()).rejects.toThrow('boom');
        expect(vaultReads(fetchMock)).toBe(1);
        expect(sandbox.vault).toBe(false);
      });

      it('treats a 404 as a gone sandbox, so the next start provisions', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(reattached()).mockResolvedValueOnce(boom(404));
        const sandbox = sandboxWith(fetchMock);
        await sandbox.start();
        await expect(sandbox.refreshVault()).rejects.toThrow();
        expect(vaultReads(fetchMock)).toBe(1);
        expect(sandbox.vault).toBeUndefined();
        expect((sandbox as unknown as { _sandboxId?: string })._sandboxId).toBeUndefined();
      });
    });

    it('treats a reattach that does not report vault as not vault', async () => {
      const sandbox = create({ id: 'sbx_existing', destroyedAt: null }, 'sbx_existing');
      await sandbox._start();
      expect(sandbox.vault).toBe(false);
    });

    it('reports a reattach that says the sandbox is not vault', async () => {
      const sandbox = create({ id: 'sbx_existing', destroyedAt: null, vault: false }, 'sbx_existing');
      await sandbox._start();
      expect(sandbox.vault).toBe(false);
    });

    it('reads the mode again with refreshVault', async () => {
      const sandbox = create({ id: 'sbx_existing', destroyedAt: null }, 'sbx_existing', {
        id: 'sbx_existing',
        vault: true,
      });
      await sandbox._start();
      expect(sandbox.vault).toBe(false);
      await expect(sandbox.refreshVault()).resolves.toBe(true);
      expect(sandbox.vault).toBe(true);
    });

    it('propagates a non-retryable refreshVault failure and keeps the mode', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_existing', destroyedAt: null, vault: true }))
        .mockResolvedValueOnce(json({ error: { message: 'boom', type: 'bad_request' } }, { status: 400 }));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        sandboxId: 'sbx_existing',
        fetch: fetchMock,
      });
      await sandbox._start();
      await expect(sandbox.refreshVault()).rejects.toThrow();
      expect(sandbox.vault).toBe(true);
    });

    it('ignores a refreshVault answer for a sandbox that was replaced while it was in flight', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      let answer!: (response: Response) => void;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_old', destroyedAt: null }))
        .mockReturnValueOnce(new Promise<Response>(resolve => (answer = resolve)));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        sandboxId: 'sbx_old',
        fetch: fetchMock,
      });
      await sandbox._start();
      const refresh = sandbox.refreshVault();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      // A replacement vault sandbox is provisioned while the read for the old one is pending.
      (sandbox as unknown as { _sandboxId: string })._sandboxId = 'sbx_new';
      sandbox.vault = true;
      answer(json({ id: 'sbx_old', vault: false }));
      await expect(refresh).resolves.toBe(true);
      expect(sandbox.vault).toBe(true);
    });

    it('takes the mode from a reattach that reports it', async () => {
      const sandbox = create({ id: 'sbx_existing', destroyedAt: null, vault: true }, 'sbx_existing');
      await sandbox._start();
      expect(sandbox.vault).toBe(true);
    });
  });

  it('defaults exec cwd to the configured workingDirectory', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(e2bLeaseResponse());
    const e2bExecRunner = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      workingDirectory: '/srv/app',
      fetch: fetchMock,
      e2bExecRunner,
    });

    await sandbox._start();
    await sandbox.executeCommand('pwd');

    expect(e2bExecRunner).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cwd: '/srv/app' }));
    expect(sandbox.workingDirectory).toBe('/srv/app');
  });

  it('runs a per-command cwd by changing into it from the configured workingDirectory', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(e2bLeaseResponse());
    const e2bExecRunner = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      workingDirectory: '/srv/app',
      fetch: fetchMock,
      e2bExecRunner,
    });

    await sandbox._start();
    await sandbox.executeCommand('pwd', [], { cwd: '/workspace' });

    expect(e2bExecRunner).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ command: commandInCwd('pwd', '/workspace', '/srv/app'), cwd: '/srv/app' }),
    );
  });

  it('omits cwd when neither cwd nor workingDirectory is set', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(e2bLeaseResponse());
    const e2bExecRunner = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner,
    });

    await sandbox._start();
    await sandbox.executeCommand('pwd');

    const [, execOptions] = e2bExecRunner.mock.calls.at(-1)!;
    expect(execOptions).not.toHaveProperty('cwd');
    expect(sandbox.workingDirectory).toBeUndefined();
  });

  it('restores E2B clones from the concrete snapshot id', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_clone' }));
    const parent = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    const clone = parent.clone({ checkpointName: 'snap_123' });
    await clone._start();

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body).toMatchObject({ id: 'snap_123', seedCheckpointName: 'snap_123' });
  });

  it('captures E2B checkpoints even without a caller-supplied recovery id', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1' }))
      .mockResolvedValueOnce(json({ checkpointName: 'snap_123', status: 'captured' }));
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await sandbox._start();
    await expect(sandbox.captureCheckpoint()).resolves.toEqual({ status: 'captured', checkpointName: 'snap_123' });

    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/checkpoint',
    );
    const body = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(body.id).toMatch(/^platform-sandbox-/);
  });

  it('destroy() on E2B only kills the sandbox, even with a recovery id and a captured checkpoint', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1' }))
      .mockResolvedValueOnce(json({ checkpointName: 'snap_123', status: 'captured' }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const sandbox = new PlatformSandbox({
      id: 'mc-session-42',
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await sandbox._start();
    await sandbox.captureCheckpoint();
    await sandbox.destroy();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1');
    expect(fetchMock.mock.calls[2]![1].method).toBe('DELETE');
  });

  it('does not send a template field on the create wire body', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await sandbox._start();

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body.template).toBeUndefined();
  });

  it('sends the caller id on the create wire body so the platform can key recovery on it', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));

    const sandbox = new PlatformSandbox({
      id: 'mc-project-42',
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await sandbox._start();

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body.id).toBe('mc-project-42');
  });

  it('retries sandbox creation when the proxy returns a transient 5xx', async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          json({ error: { message: 'Internal server error', type: 'internal_error' } }, { status: 500 }),
        )
        .mockResolvedValueOnce(json({ id: 'sbx_after_retry', createdAt: '2026-06-26T00:00:00.000Z' }));

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const started = sandbox._start();
      await vi.advanceTimersByTimeAsync(2_000);
      await started;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry sandbox creation on non-transient errors', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(json({ error: { message: 'Environment not found', type: 'not_found' } }, { status: 404 }));

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await expect(sandbox._start()).rejects.toThrow('not_found');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up sandbox creation after exhausting transient retries', async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      // Fresh Response per call — a shared instance would fail on the second
      // body read instead of exercising the retry path.
      const fetchMock = vi
        .fn()
        .mockImplementation(async () =>
          json({ error: { message: 'Internal server error', type: 'internal_error' } }, { status: 500 }),
        );

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const started = sandbox._start();
      const assertion = expect(started).rejects.toThrow('internal_error');
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reattaches when constructed with a sandbox id', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_existing', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      sandboxId: 'sbx_existing',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox._start();
    await sandbox.executeCommand('pwd');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_existing',
    );
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_existing/exec-lease',
    );
  });

  it("reports outcome 'connected' on reattach and 'created' on fresh provision", async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    vi.stubEnv('MASTRA_ENVIRONMENT_ID', 'env_from_process');

    const reattachFetch = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_existing', createdAt: '2026-06-26T00:00:00.000Z' }));
    const reattached = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      sandboxId: 'sbx_existing',
      fetch: reattachFetch,
    });
    await expect(reattached._start()).resolves.toEqual({ outcome: 'connected' });

    // A 404 on the reattach GET falls through to POST /sandbox — a fresh VM.
    const recreateFetch = vi
      .fn()
      .mockResolvedValueOnce(json({ error: { message: 'Sandbox not found', type: 'not_found' } }, { status: 404 }))
      .mockResolvedValueOnce(json({ id: 'sbx_recreated', createdAt: '2026-06-26T00:00:00.000Z' }));
    const recreated = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      sandboxId: 'sbx_stale',
      fetch: recreateFetch,
    });
    await expect(recreated._start()).resolves.toEqual({ outcome: 'created' });
  });

  it('creates a fresh sandbox when the reattached sandbox no longer exists', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    vi.stubEnv('MASTRA_ENVIRONMENT_ID', 'env_from_process');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ error: { message: 'Sandbox not found', type: 'not_found' } }, { status: 404 }))
      .mockResolvedValueOnce(json({ id: 'sbx_recreated', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      sandboxId: 'sbx_stale',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox._start();
    await sandbox.executeCommand('pwd');

    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_stale');
    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)).toMatchObject({
      id: sandbox.id,
      environmentId: 'env_from_process',
    });
    expect(String(fetchMock.mock.calls[2]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_recreated/exec-lease',
    );
  });

  it('resumes through the recovery id when getInfo() runs before start() with a stale hint', async () => {
    // The sequence a resumed Factory session runs: the workspace tools emit
    // metadata (getInfo) before their first exec. The stored hint is unknown
    // to the proxy, so start() must own the 404 and fall through to POST
    // /sandbox keyed by the logical id; getInfo() must not fail the tool first.
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ error: { message: 'Sandbox not found', type: 'not_found' } }, { status: 404 }))
      .mockResolvedValueOnce(json({ id: 'sbx_same_vm', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      id: 'session-1',
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      sandboxId: 'stale-hint',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    const before = await sandbox.getInfo();
    expect(before.status).toBe('pending');
    expect(fetchMock).not.toHaveBeenCalled();

    const result = await sandbox.executeCommand('pwd');
    expect(result.exitCode).toBe(0);

    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/stale-hint');
    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)).toMatchObject({ id: 'session-1' });
    // The confirmed id replaces the hint for the next persist.
    expect(sandbox.sandboxId).toBe('sbx_same_vm');
  });

  it('creates a fresh sandbox when the proxy answers 410 for the reattach id', async () => {
    // The proxy returns 410 sandbox_destroyed for a record it has marked
    // destroyed (idle GC, manual delete). Like a 404, that id is not
    // reattachable; start() must fall through to a fresh provision instead
    // of failing the resumed session.
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json(
          { error: { message: 'Sandbox has been destroyed', type: 'sandbox_destroyed', providerStatus: 'destroyed' } },
          { status: 410 },
        ),
      )
      .mockResolvedValueOnce(json({ id: 'sbx_recreated', createdAt: '2026-06-28T00:00:00.000Z' }));
    const sandbox = new PlatformSandbox({
      id: 'session-1',
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      sandboxId: 'sbx_destroyed',
      fetch: fetchMock,
    });

    await expect(sandbox._start()).resolves.toEqual({ outcome: 'created' });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_destroyed',
    );
    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)).toMatchObject({ id: 'session-1' });
    expect(sandbox.sandboxId).toBe('sbx_recreated');
  });

  it('creates a fresh sandbox when the reattached sandbox record is destroyed', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    vi.stubEnv('MASTRA_ENVIRONMENT_ID', 'env_from_process');
    const fetchMock = vi
      .fn()
      // Idle GC keeps the record around with destroyedAt set — not reattachable.
      .mockResolvedValueOnce(
        json({ id: 'sbx_stale', createdAt: '2026-06-26T00:00:00.000Z', destroyedAt: '2026-06-27T00:00:00.000Z' }),
      )
      .mockResolvedValueOnce(json({ id: 'sbx_recreated', createdAt: '2026-06-28T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      sandboxId: 'sbx_stale',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox._start();
    await sandbox.executeCommand('pwd');

    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
    expect(String(fetchMock.mock.calls[2]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_recreated/exec-lease',
    );
  });

  describe("reattach: 'required'", () => {
    const strictSandbox = (fetchMock: ReturnType<typeof vi.fn>) =>
      new PlatformSandbox({
        id: 'session-1',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        sandboxId: 'sbx_gone',
        reattach: 'required',
        fetch: fetchMock,
      });

    it.each([
      [404, { error: { message: 'Sandbox not found', type: 'not_found' } }],
      [410, { error: { message: 'Sandbox has been destroyed', type: 'sandbox_destroyed' } }],
    ])('throws SANDBOX_REATTACH_FAILED without POST /sandbox on %i', async (status, body) => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockImplementation(async () => json(body, { status }));
      const sandbox = strictSandbox(fetchMock);

      await expect(sandbox._start()).rejects.toMatchObject({
        name: 'SandboxError',
        code: 'SANDBOX_REATTACH_FAILED',
        details: { provider: 'platform', sandboxId: 'sbx_gone', reason: String(status) },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_gone');

      // A retry stays strict: it re-checks the same id and never provisions.
      await expect(sandbox._start()).rejects.toMatchObject({ code: 'SANDBOX_REATTACH_FAILED' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls.every(call => String(call[0]).endsWith('/sandbox/sbx_gone'))).toBe(true);
    });

    it('throws SANDBOX_REATTACH_FAILED when the reattached record is destroyed', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          json({ id: 'sbx_gone', createdAt: '2026-06-26T00:00:00.000Z', destroyedAt: '2026-06-27T00:00:00.000Z' }),
        );
      const sandbox = strictSandbox(fetchMock);

      await expect(sandbox._start()).rejects.toMatchObject({
        code: 'SANDBOX_REATTACH_FAILED',
        details: { reason: 'destroyed' },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rethrows other reattach errors unchanged', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ error: { message: 'Forbidden', type: 'forbidden' } }, { status: 403 }));
      const sandbox = strictSandbox(fetchMock);

      const error = await sandbox._start().catch(e => e);
      expect(error.code).not.toBe('SANDBOX_REATTACH_FAILED');
      expect(error.status).toBe(403);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('reattaches normally when the sandbox is live', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_gone', createdAt: '2026-06-26T00:00:00.000Z', destroyedAt: null }));

      await expect(strictSandbox(fetchMock)._start()).resolves.toEqual({ outcome: 'connected' });
    });

    it('is inherited by clone()', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockImplementation(async () =>
          json({ error: { message: 'Sandbox not found', type: 'not_found' } }, { status: 404 }),
        );
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        reattach: 'required',
        fetch: fetchMock,
      });

      const child = template.clone({ id: 'session-2', sandboxId: 'sbx_gone' });

      await expect(child._start()).rejects.toMatchObject({ code: 'SANDBOX_REATTACH_FAILED' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('never provisions after an exec finds the reattached sandbox gone (410)', async () => {
      // Factory's read-only attach asks for 'required' through the factory
      // context. A 410 used to drop the id, so the next start provisioned.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const gone = () =>
        json({ error: { message: 'Sandbox has been destroyed', type: 'sandbox_destroyed' } }, { status: 410 });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_gone', createdAt: '2026-06-26T00:00:00.000Z', destroyedAt: null }))
        .mockImplementation(async () => gone());
      const { runner, calls } = fakeExecRunner({ exitCode: 0 });
      const sandbox = new PlatformFactorySandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
        // The context's 'required' must win over a host default that allows a replacement.
        reattach: 'best-effort',
      }).create(
        { sessionId: 'session-1', sandboxId: 'sbx_gone', reattach: 'required', getRepositoryAccess: undefined },
        {},
      );

      await expect(sandbox._start()).resolves.toEqual({ outcome: 'connected' });
      await expect(sandbox.executeCommand('git status')).rejects.toMatchObject({
        code: 'SANDBOX_REATTACH_FAILED',
        details: { sandboxId: 'sbx_gone', reason: '410' },
      });
      // The next call restarts against the same id and fails again.
      await expect(sandbox.executeCommand('git status')).rejects.toMatchObject({ code: 'SANDBOX_REATTACH_FAILED' });
      await expect(sandbox.filesystem.readFile('/a.txt')).rejects.toMatchObject({ code: 'SANDBOX_REATTACH_FAILED' });

      expect(calls).toHaveLength(0);
      const urls = fetchMock.mock.calls.map(call => String(call[0]));
      expect(urls.some(url => url.endsWith('/projects/proj_123/sandbox'))).toBe(false);
      expect(urls.every(url => url.includes('/sandbox/sbx_gone'))).toBe(true);
    });

    it('never provisions after a file operation finds the reattached sandbox gone (410)', async () => {
      // File operations mint their lease on their own path, apart from exec.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_gone', createdAt: '2026-06-26T00:00:00.000Z', destroyedAt: null }))
        .mockImplementation(async () =>
          json({ error: { message: 'Sandbox has been destroyed', type: 'sandbox_destroyed' } }, { status: 410 }),
        );
      const sandbox = strictSandbox(fetchMock);

      await expect(sandbox._start()).resolves.toEqual({ outcome: 'connected' });
      await expect(sandbox.filesystem.readFile('/a.txt')).rejects.toMatchObject({
        code: 'SANDBOX_REATTACH_FAILED',
        details: { sandboxId: 'sbx_gone', reason: '410' },
      });
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_gone/exec-lease',
      );
      // The next call starts again against the same id and fails there.
      await expect(sandbox.filesystem.readFile('/a.txt')).rejects.toMatchObject({ code: 'SANDBOX_REATTACH_FAILED' });

      const urls = fetchMock.mock.calls.map(call => String(call[0]));
      expect(urls.some(url => url.endsWith('/projects/proj_123/sandbox'))).toBe(false);
      expect(urls.every(url => url.includes('/sandbox/sbx_gone'))).toBe(true);
    });
  });

  it('exposes the platform-assigned sandbox id via getInfo metadata for reattach persistence', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      // The platform ignores the advisory id in the POST body and assigns its own.
      .mockResolvedValueOnce(json({ id: 'sbx_platform_uuid', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(json({ id: 'sbx_platform_uuid', createdAt: '2026-06-26T00:00:00.000Z', status: 'ready' }));

    const sandbox = new PlatformSandbox({
      id: 'local-construction-id',
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await sandbox._start();
    const info = await sandbox.getInfo();

    // Callers persisting a reattach id (the Factory fleet reads metadata.sandboxId)
    // must get the id the proxy recognizes, not the local construction id.
    expect(info.metadata?.sandboxId).toBe('sbx_platform_uuid');
    expect(sandbox.sandboxId).toBe('sbx_platform_uuid');
  });

  it('getInfo() before start answers locally instead of asking the proxy about the reattach hint', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi.fn();

    // A resumed session hands back whatever id was persisted. Until start()
    // confirms it with the proxy it is only a hint: the workspace tools call
    // getInfo() before their first exec, and a proxy 404 here would fail the
    // tool where start() would have fallen through to a fresh provision.
    const sandbox = new PlatformSandbox({
      id: 'session-1',
      sandboxId: 'stale-or-logical-id',
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    const info = await sandbox.getInfo();
    expect(info.id).toBe('session-1');
    expect(info.status).toBe('pending');
    expect(fetchMock).not.toHaveBeenCalled();
    // The hint is not reported as the physical id either.
    expect(sandbox.sandboxId).toBeUndefined();
  });

  it('clears sandbox state on destroy so stale IDs cannot leak to later calls', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      // start() -> create sbx_1
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      // destroy() -> DELETE 204
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });

    await sandbox._start();
    await sandbox.destroy();

    // DELETE was aimed at sbx_1.
    expect(fetchMock.mock.calls[1]![1].method).toBe('DELETE');
    expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1');

    // getInfo() falls back to the local, no-remote branch because _sandboxId is cleared.
    // (Previously it would GET /sandbox/sbx_1 — a dead resource.)
    const info = await sandbox.getInfo();
    expect(info.id).toBe(sandbox.id);
    expect(fetchMock).toHaveBeenCalledTimes(2); // no third fetch
  });

  it('treats an explicit timeout: 0 as "no timeout" on the exec path', async () => {
    // E2B reads `timeoutMs: 0` as "no limit" but an omitted `timeoutMs` as its
    // 60s default, so the explicit 0 must reach the runner unchanged.
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0 });

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox._start();
    const result = await sandbox.executeCommand('sleep', ['1'], { timeout: 0 });

    // Would have been `timedOut: true, exitCode: 124` if the 0 got converted
    // to a "default short timeout" — the whole point of the original bug.
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(calls[0]!.options).toHaveProperty('timeoutMs', 0);
  });

  it('forwards a positive timeout to the exec runner as its deadline', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
      .mockResolvedValueOnce(leaseResponse());
    const { runner, calls } = fakeExecRunner({ exitCode: 0 });

    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
      e2bExecRunner: runner,
    });

    await sandbox._start();
    await sandbox.executeCommand('sleep', ['1'], { timeout: 5_000 });

    expect(calls[0]!.options).toHaveProperty('timeoutMs', 5_000);
  });

  describe('exec lease', () => {
    it('reuses a cached lease across multiple execs on the same sandbox', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse());
      const { runner, calls } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      await sandbox.executeCommand('echo one');
      // A second exec must NOT round-trip to /exec-lease again; the lease is
      // reused until it expires. Only two fetches total: provision + first lease.
      await sandbox.executeCommand('echo two');
      await sandbox.executeCommand('echo three');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(calls.map(call => call.lease.jwt)).toEqual(['jwt.value.here', 'jwt.value.here', 'jwt.value.here']);
    });

    it('mints a fresh lease when the cached one is within LEASE_REFRESH_MARGIN_MS of expiry', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const expiringSoon = new Date(Date.now() + 10_000).toISOString();
      const freshLater = new Date(Date.now() + 3600_000).toISOString();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.old', expiresAt: expiringSoon }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.new', expiresAt: freshLater }));
      const { runner, calls } = fakeExecRunner({ exitCode: 0 });

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      await sandbox.executeCommand('one');
      await sandbox.executeCommand('two');

      // Second exec re-minted because expiry - margin < now.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(String(fetchMock.mock.calls[2]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/exec-lease',
      );
      // Each run used the token that was current at that moment.
      expect(calls.map(call => call.lease.jwt)).toEqual(['jwt.old', 'jwt.new']);
    });

    it('always re-mints when the lease has a null expiresAt (unknown TTL, refresh eagerly)', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ expiresAt: null }))
        .mockResolvedValueOnce(leaseResponse({ expiresAt: null }));
      const { runner } = fakeExecRunner({ exitCode: 0 });

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      await sandbox.executeCommand('one');
      await sandbox.executeCommand('two');

      // Provision + two lease mints — cache is skipped because expiresAt is null.
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('throws PlatformApiError when /exec-lease returns 404 (no /exec fallback)', async () => {
      // A 404 means the proxy is genuinely misconfigured and should be seen,
      // not masked by a fallback.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ error: { message: 'Not Found', type: 'not_found' } }, { status: 404 }));
      const { runner, calls } = fakeExecRunner({ exitCode: 0 });

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      await expect(sandbox.executeCommand('echo one')).rejects.toThrow(/not_found/);
      // Provision + failed mint only — no /exec request, and nothing ran.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/exec-lease',
      );
      expect(calls).toHaveLength(0);
    });

    it('throws SandboxDestroyedError when /exec-lease returns 410 and clears sandbox state', async () => {
      // 410 = sandbox has been destroyed (idle GC, quota reclamation, etc.).
      // The client cannot recover on its own — the fleet layer must clear
      // the stale binding and reprovision. This test asserts the typed error
      // surfaces + cached sandbox state is nulled so a reused instance
      // re-provisions cleanly on the next call.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ error: { message: 'Gone', type: 'gone' } }, { status: 410 }));
      const { runner, calls } = fakeExecRunner({ exitCode: 0 });

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      const { SandboxDestroyedError } = await import('./sandbox.js');
      await expect(sandbox.executeCommand('echo one', ['arg'])).rejects.toBeInstanceOf(SandboxDestroyedError);
      // Only provision + one failed mint. No /exec fallback, no retry mint —
      // a 410 on the first attempt is terminal for this instance.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(calls).toHaveLength(0);
      // Sandbox id must be cleared so the caller's next executeCommand
      // triggers a fresh ensureRunning + provision cycle instead of picking
      // up the stale id.
      expect((sandbox as unknown as { _sandboxId: unknown })._sandboxId).toBeUndefined();
      // Status must reset too: the next `ensureRunning()` re-runs the full
      // start lifecycle (acquisition + onStart hook), not just a new lease.
      expect(sandbox.status).toBe('stopped');
      // The destroyed VM's credential-vault mode must not carry over to its replacement.
      expect(sandbox.vault).toBeUndefined();
    });

    it('propagates non-410 errors from the exec-lease mint instead of falling back silently', async () => {
      // 500/501 are platform errors that must surface, not be masked by a
      // silent fallback to /exec.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ error: { message: 'boom', type: 'internal_error' } }, { status: 500 }));

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      await sandbox._start();
      await expect(sandbox.executeCommand('echo hi')).rejects.toThrow(/internal_error/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('recovers from a single transient transport failure by minting a fresh lease and retrying', async () => {
      // The first run ends without an exit code (transport hiccup). The
      // client must drop the cached lease, mint a fresh one, and retry on
      // the same sandbox — one bad millisecond must NOT cost the session.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.first' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.second' }));
      const runner = vi.fn<E2BExecRunner>(async lease =>
        lease.jwt === 'jwt.first' ? transportFailure() : execResult({ exitCode: 0, stdout: 'ok' }),
      );

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      const result = await sandbox.executeCommand('echo one');

      expect(result).toMatchObject({ success: true, exitCode: 0, stdout: 'ok' });
      // Fetch sequence: provision, first lease, second lease. No /exec call.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/exec-lease',
      );
      expect(String(fetchMock.mock.calls[2]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/exec-lease',
      );
      // Two attempts: the failed one and the successful retry, each with a
      // distinct token proving the cached lease was dropped between them.
      expect(runner.mock.calls.map(([lease]) => lease.jwt)).toEqual(['jwt.first', 'jwt.second']);
    });

    it('throws SandboxDestroyedError when a transport failure is followed by 410 on the retry mint', async () => {
      // The destroyed-mid-exec scenario: the cached lease's run ends with no
      // exit code (looks like a transport failure), then the retry mint
      // returns 410 (sandbox is actually gone). The error must be
      // SandboxDestroyedError, not SandboxExecTransportError — the caller's
      // recovery strategy is completely different (reprovision, not retry).
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.first' }))
        .mockResolvedValueOnce(json({ error: { message: 'Gone', type: 'gone' } }, { status: 410 }));
      const runner = vi.fn<E2BExecRunner>(async () => transportFailure());

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      const { SandboxDestroyedError } = await import('./sandbox.js');
      await expect(sandbox.executeCommand('echo one')).rejects.toBeInstanceOf(SandboxDestroyedError);
      // provision + first lease (used for the failed run) + retry mint (410).
      expect(fetchMock).toHaveBeenCalledTimes(3);
      // Only one run was made — the retry mint 410'd before a second one.
      expect(runner).toHaveBeenCalledTimes(1);
      // Sandbox id cleared — same invariant as the initial-410 case.
      expect((sandbox as unknown as { _sandboxId: unknown })._sandboxId).toBeUndefined();
    });

    it('throws SandboxExecTransportError when both attempts fail against a live sandbox', async () => {
      // Persistent transport failure with a still-alive sandbox at the
      // control plane (mint keeps succeeding): a loud, typed error the
      // platform team can act on instead of a silent fallback.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.first' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.second' }));
      const runner = vi.fn<E2BExecRunner>(async () => transportFailure('connection reset'));

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      const { SandboxExecTransportError } = await import('./sandbox.js');
      const promise = sandbox.executeCommand('echo one');
      await expect(promise).rejects.toBeInstanceOf(SandboxExecTransportError);
      const error = (await promise.catch(e => e)) as InstanceType<typeof SandboxExecTransportError>;
      expect(error).toMatchObject({
        sandboxId: 'sbx_1',
        command: 'echo one',
        attempts: 2,
        closeReason: 'connection reset',
        wsEndpoint: 'https://49983-e2b-sbx-test.e2b.app',
      });
      expect(error.message).toContain('(connection reset)');
      // provision + two mints. No /exec request.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(runner).toHaveBeenCalledTimes(2);
      for (const call of fetchMock.mock.calls) {
        expect(String(call[0])).not.toMatch(/\/exec$/);
      }

      // The lease from the failed second attempt must be evicted so a caller
      // that catches the transport error and re-runs the command doesn't
      // waste its first attempt on the same implicated token.
      expect((sandbox as unknown as { _lease: unknown })._lease).toBeNull();
    });

    it('coalesces concurrent execs during a transient transport failure into a single retry mint', async () => {
      // Under a normal agent burst (parallel find_files / view / etc), the
      // second-attempt lease mint must be shared by all in-flight execs
      // rather than fanning out into N mints.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      // Delay the retry-mint response so all 10 execs pile into _ensureLease
      // simultaneously and share it.
      let releaseRetryMint!: () => void;
      const retryMintPromise = new Promise<Response>(resolve => {
        releaseRetryMint = () => resolve(leaseResponse({ jwt: 'jwt.retry' }));
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.first' }))
        .mockImplementationOnce(() => retryMintPromise);
      const runner: E2BExecRunner = async lease =>
        lease.jwt === 'jwt.first' ? transportFailure() : execResult({ exitCode: 0, stdout: 'ok' });

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      // Fire 10 execs; all should share the retry mint after their first
      // (cached-lease) run fails.
      const results = Promise.all(Array.from({ length: 10 }, (_, i) => sandbox.executeCommand(`echo ${i}`)));
      // Let them all pile into _ensureLease after their first-attempt
      // failure, then release the shared retry mint.
      await new Promise(r => setTimeout(r, 0));
      releaseRetryMint();
      const finished = await results;

      for (const result of finished) {
        expect(result).toMatchObject({ success: true, exitCode: 0 });
      }
      // provision + first (cached) mint + exactly one retry mint (shared).
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('does not reuse a failed lease after a transport-failure retry succeeds', async () => {
      // After the retry mint replaces the failed lease, the next exec must
      // use the new lease's token — reusing the failed one would re-run the
      // whole retry dance and defeat the point of the retry.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.first' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.second' }));
      const runner = vi.fn<E2BExecRunner>(async lease =>
        lease.jwt === 'jwt.first' ? transportFailure() : execResult({ exitCode: 0, stdout: 'ok' }),
      );

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      await sandbox.executeCommand('echo first');
      await sandbox.executeCommand('echo second');

      // provision + first mint + retry mint. Second exec must reuse the
      // (now cached) jwt.second lease, not mint again and not run on jwt.first.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(runner.mock.calls.map(([lease]) => lease.jwt)).toEqual(['jwt.first', 'jwt.second', 'jwt.second']);
    });

    it('does not evict a concurrently-cached fresh lease when an older attempt fails late', async () => {
      // Race scenario: exec A runs with lease-1, retries and caches lease-2,
      // and meanwhile a concurrent exec has cached a fresh lease. When A's
      // second attempt fails late, A must clear only the lease it failed on;
      // it must not blow away the fresh one. Without the identity guard on
      // `_lease` eviction, A would null the cache and force the next exec
      // into an avoidable extra `/exec-lease` mint.
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.first' }))
        .mockResolvedValueOnce(leaseResponse({ jwt: 'jwt.second' }));
      // Hold every run open so the test body drives the race deterministically.
      const pending: Array<(result: E2BExecResult) => void> = [];
      const runner: E2BExecRunner = () => new Promise(resolve => pending.push(resolve));

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();

      // Kick off exec A. It mints lease-1 and starts its first run.
      const execA = sandbox.executeCommand('echo A').catch(err => err);
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      // A's first run fails. It now mints lease-2 for its retry attempt.
      pending[0]!(transportFailure());
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      const lease2 = (sandbox as unknown as { _lease: { jwt: string } | null })._lease;
      expect(lease2?.jwt).toBe('jwt.second');

      // A concurrent exec caches a fresh lease before A's retry fails.
      const freshLease = { jwt: 'jwt.fresh', expiresAtMs: Date.now() + 60_000 } as const;
      (sandbox as unknown as { _lease: unknown })._lease = freshLease;
      pending[1]!(transportFailure());
      const err = await execA;
      const { SandboxExecTransportError } = await import('./sandbox.js');
      expect(err).toBeInstanceOf(SandboxExecTransportError);
      // The fresh lease must survive A's eviction, because it is not the
      // lease A failed on. Without the identity guard, this would be null.
      expect((sandbox as unknown as { _lease: unknown })._lease).toBe(freshLease);
    });

    it('coalesces concurrent lease mints on a cold cache into a single POST /exec-lease', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      // Delay the lease response so both execs hit `_ensureLease` before it resolves.
      let releaseLease!: () => void;
      const leasePromise = new Promise<Response>(resolve => {
        releaseLease = () => resolve(leaseResponse());
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockImplementationOnce(() => leasePromise);
      const { runner } = fakeExecRunner({ exitCode: 0 });

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      await sandbox._start();
      // Fire two execs in parallel before the lease mint resolves.
      const both = Promise.all([sandbox.executeCommand('echo one'), sandbox.executeCommand('echo two')]);
      // Let both calls reach `_ensureLease`, then release the shared mint.
      await new Promise(r => setTimeout(r, 0));
      releaseLease();
      const [first, second] = await both;

      expect(first).toMatchObject({ exitCode: 0 });
      expect(second).toMatchObject({ exitCode: 0 });
      // Provision + exactly one shared mint (no duplicate) — proves coalescing.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/exec-lease',
      );
    });
  });

  describe('clone', () => {
    it('constructs an unstarted sibling without any I/O', () => {
      const fetchMock = vi.fn();
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const child = template.clone({ id: 'mc-project-1' });

      expect(child).toBeInstanceOf(PlatformSandbox);
      expect(child).not.toBe(template);
      expect(child.id).toBe('mc-project-1');
      expect(child.status).toBe('pending');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not require the template to be started', () => {
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: vi.fn(),
      });
      expect(() => template.clone()).not.toThrow();
    });

    it('inherits credentials and applies env + idle timeout overrides on start', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_child', createdAt: '2026-06-26T00:00:00.000Z' }));
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        actingUserId: 'external-user-42',
        environmentId: 'env_123',
        idleTimeoutMinutes: 30,
        networkIsolation: 'PRIVATE',
        publicPorts: true,
        env: { BASE: '1' },
        fetch: fetchMock,
      });

      const child = template.clone({
        env: { GITHUB_TOKEN: 'ghs_abc' },
        idleTimeoutMinutes: 15,
      });
      await child._start();

      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
      expect((fetchMock.mock.calls[0]![1].headers as Headers).get('x-acting-user-id')).toBe('external-user-42');
      const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      expect(body).toMatchObject({
        environmentId: 'env_123',
        idleTimeoutMinutes: 15,
        networkIsolation: 'PRIVATE',
        publicPorts: true,
        env: { GITHUB_TOKEN: 'ghs_abc' },
      });
    });

    it.each([
      [undefined, undefined],
      [true, true],
      [false, false],
    ])('sends publicPorts=%s when creating a sandbox', async (publicPorts, expected) => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        ...(publicPorts !== undefined && { publicPorts }),
        fetch: fetchMock,
      });
      await sandbox._start();

      const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      expect(body.publicPorts).toBe(expected);
    });

    it('inherits session/thread correlation ids so clone requests carry the headers', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_child', createdAt: '2026-06-26T00:00:00.000Z' }));
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        sessionId: 'sess_42',
        threadId: 'thread_7',
        fetch: fetchMock,
      });

      const child = template.clone({ id: 'mc-project-1' });
      await child._start();

      const headers = fetchMock.mock.calls[0]![1].headers as Headers;
      expect(headers.get('x-mastra-session-id')).toBe('sess_42');
      expect(headers.get('x-mastra-thread-id')).toBe('thread_7');
    });

    it('reattaches to a provider sandbox when sandboxId is passed', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_existing', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(leaseResponse());
      const { runner } = fakeExecRunner({ exitCode: 0, stdout: 'ok' });
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
        e2bExecRunner: runner,
      });

      const child = template.clone({ sandboxId: 'sbx_existing' });
      await child._start();
      await child.executeCommand!('echo hello');

      expect(String(fetchMock.mock.calls[0]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_existing',
      );
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_existing/exec-lease',
      );
      const createCalls = fetchMock.mock.calls.filter(call => {
        const url = String(call[0]);
        return url.endsWith('/sandbox') && (call[1] as RequestInit | undefined)?.method === 'POST';
      });
      expect(createCalls).toHaveLength(0);
    });

    it('keeps E2B routes when cloning an unresolved lazy template', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const resolveTemplate = vi.fn().mockResolvedValue(undefined);
      const fetchMock = vi
        .fn()
        .mockImplementation(() => Promise.resolve(json({ id: 'sbx_child', createdAt: '2026-06-26T00:00:00.000Z' })));
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        template: resolveTemplate,
        fetch: fetchMock,
      });

      const child = template.clone();
      await child._start();
      await child.getInfo();

      expect(resolveTemplate).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_child');
    });

    it('inherits template defaults when no overrides are passed', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_child', createdAt: '2026-06-26T00:00:00.000Z' }));
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        idleTimeoutMinutes: 45,
        env: { BASE: '1' },
        fetch: fetchMock,
      });

      const child = template.clone();
      await child._start();

      const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      expect(body).toMatchObject({
        environmentId: 'env_123',
        idleTimeoutMinutes: 45,
        env: { BASE: '1' },
      });
    });

    it('forwards checkpointName as the create body id so the platform keys recovery on it', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_child', createdAt: '2026-06-26T00:00:00.000Z' }));
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const child = template.clone({ checkpointName: 'mastra-recovery-session-42' });
      await child._start();

      const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      // Recovery-key stability is the whole point: the proxy hashes body.id to
      // look up prior checkpoints, so a session-stable checkpointName MUST
      // round-trip to body.id on start().
      expect(body.id).toBe('mastra-recovery-session-42');
      expect(child.id).toBe('mastra-recovery-session-42');
    });

    it('forwards seedCheckpointName separately from the primary recovery key', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_child', createdAt: '2026-06-26T00:00:00.000Z' }));
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const child = template.clone({ checkpointName: 'session-42', seedCheckpointName: 'repo-base' });
      await child._start();

      const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      expect(body).toMatchObject({ id: 'session-42', seedCheckpointName: 'repo-base' });
    });

    it('prefers an explicit id over checkpointName when both are passed to clone', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_child', createdAt: '2026-06-26T00:00:00.000Z' }));
      const template = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const child = template.clone({ id: 'explicit-id', checkpointName: 'ignored-name' });
      await child._start();

      const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      expect(body.id).toBe('explicit-id');
    });
  });

  describe('boot timing log', () => {
    it('logs one start-complete summary on fresh provision', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_timing', createdAt: '2026-06-26T00:00:00.000Z' }));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        sessionId: 'sess_42',
        fetch: fetchMock,
      });
      const loggerInfoSpy = vi.spyOn((sandbox as any).logger, 'info');

      await sandbox._start();

      expect(loggerInfoSpy).toHaveBeenCalledWith(
        'platform-workspace start complete',
        expect.objectContaining({
          sandboxId: 'sbx_timing',
          sessionId: 'sess_42',
          mode: 'provision',
          totalMs: expect.any(Number),
          requestMs: expect.any(Number),
        }),
      );
      const [, fields] = loggerInfoSpy.mock.calls.find(([message]) => message === 'platform-workspace start complete')!;
      expect(fields).not.toHaveProperty('templateHash');
    });

    it('logs the template hash when a template was resolved for the provision', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const template = Template().setWorkdir('/workspace/repo').runCmd('pnpm build');
      const expected = createHash('sha256')
        .update(JSON.stringify(serializeSandboxTemplate(template)))
        .digest('hex')
        .slice(0, 16);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_hash', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ id: 'sbx_hash_2', createdAt: '2026-06-26T00:00:00.000Z' }));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        template: async () => template,
        fetch: fetchMock,
      });
      const loggerInfoSpy = vi.spyOn((sandbox as any).logger, 'info');

      await sandbox._start();

      expect(loggerInfoSpy).toHaveBeenCalledWith(
        'platform-workspace start complete',
        expect.objectContaining({
          sandboxId: 'sbx_hash',
          mode: 'provision',
          templateHash: expected,
          templateBoot: 'exact',
        }),
      );
      expect(expected).toMatch(/^[0-9a-f]{16}$/);
      const [, exactFields] = loggerInfoSpy.mock.calls.find(
        ([message]) => message === 'platform-workspace start complete',
      )!;
      expect(exactFields).not.toHaveProperty('pendingTemplateId');

      // The same definition hashes the same on a second provision.
      const again = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        template,
        fetch: fetchMock,
      });
      const againSpy = vi.spyOn((again as any).logger, 'info');
      await again._start();
      expect(againSpy).toHaveBeenCalledWith(
        'platform-workspace start complete',
        expect.objectContaining({ templateHash: expected }),
      );
    });

    it('logs the same template hash for definitions differing only by family', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const hashes: unknown[] = [];
      for (const family of ['repo-a', 'repo-b']) {
        const sandbox = new PlatformSandbox({
          accessToken: 'sk_test',
          projectId: 'proj_123',
          environmentId: 'env_123',
          template: Template().setWorkdir('/workspace/repo').runCmd('pnpm build').withFamily(family),
          fetch: vi.fn().mockResolvedValueOnce(json({ id: `sbx_${family}`, createdAt: '2026-06-26T00:00:00.000Z' })),
        });
        const spy = vi.spyOn((sandbox as any).logger, 'info');
        await sandbox._start();
        const [, fields] = spy.mock.calls.find(([message]) => message === 'platform-workspace start complete')!;
        hashes.push((fields as { templateHash?: unknown }).templateHash);
      }
      expect(hashes[0]).toMatch(/^[0-9a-f]{16}$/);
      expect(hashes[1]).toBe(hashes[0]);
    });

    it('logs a pending template boot with the id the platform is still building', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(
        json({
          id: 'sbx_pending',
          createdAt: '2026-06-26T00:00:00.000Z',
          templatePending: { templateId: 'tpl_pending', retryAfterMs: 5_000 },
        }),
      );
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        template: Template().runCmd('pnpm build'),
        fetch: fetchMock,
      });
      const loggerInfoSpy = vi.spyOn((sandbox as any).logger, 'info');

      await sandbox._start();

      expect(loggerInfoSpy).toHaveBeenCalledWith(
        'platform-workspace start complete',
        expect.objectContaining({
          sandboxId: 'sbx_pending',
          mode: 'provision',
          templateBoot: 'pending',
          pendingTemplateId: 'tpl_pending',
        }),
      );
    });

    it('logs one start-complete summary on reattach', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_reattach', createdAt: '2026-06-26T00:00:00.000Z' }));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        sandboxId: 'sbx_reattach',
        fetch: fetchMock,
      });
      const loggerInfoSpy = vi.spyOn((sandbox as any).logger, 'info');

      await sandbox._start();

      expect(loggerInfoSpy).toHaveBeenCalledWith(
        'platform-workspace start complete',
        expect.objectContaining({
          sandboxId: 'sbx_reattach',
          mode: 'reattach',
          totalMs: expect.any(Number),
          requestMs: expect.any(Number),
        }),
      );
      const [, fields] = loggerInfoSpy.mock.calls.find(([message]) => message === 'platform-workspace start complete')!;
      expect(fields).not.toHaveProperty('templateHash');
    });

    it('omits templateHash when the same instance reattaches after provisioning', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_again', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ id: 'sbx_again', createdAt: '2026-06-26T00:00:00.000Z' }));
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        template: Template().runCmd('echo hi'),
        fetch: fetchMock,
      });
      const loggerInfoSpy = vi.spyOn((sandbox as any).logger, 'info');

      await sandbox._start();
      await sandbox._stop();
      await sandbox._start();

      const starts = loggerInfoSpy.mock.calls.filter(([message]) => message === 'platform-workspace start complete');
      expect(starts.map(([, fields]) => (fields as { mode: string }).mode)).toEqual(['provision', 'reattach']);
      expect(starts[0]![1]).toHaveProperty('templateHash');
      expect(starts[1]![1]).not.toHaveProperty('templateHash');
    });
  });

  describe('stop / destroy (checkpoint lifecycle)', () => {
    // These tests pin down the semantic split between stop() and destroy():
    //   stop()    -> nothing sent; the VM and its checkpoint stay, the id is kept for reattach
    //   destroy() -> release the VM (sandbox DELETE)
    // Mastra.shutdown() stops every registered workspace on SIGINT, and the
    // proxy's sandbox DELETE kills the VM on E2B, so a stop() that sent it
    // destroyed every live session on a host restart.
    it('stop() sends nothing to the proxy and keeps the sandbox id for reattach', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));

      const sandbox = new PlatformSandbox({
        // Explicit id so _hasRecoveryKey is true — the destroy() path guards
        // on this, and we want to prove stop() does *not* branch on it.
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      await sandbox._stop();
      expect(sandbox.status).toBe('stopped');

      // Only the create went upstream. A DELETE of the sandbox or its
      // checkpoint here is a regression.
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // The id survives, so the next start() reattaches (GET /sandbox/sbx_1)
      // instead of provisioning (POST /sandbox).
      await sandbox._start();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]![1].method ?? 'GET').toBe('GET');
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1');
    });

    it('destroy() deletes only the VM, leaving the recovery checkpoint to the proxy', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      await sandbox.destroy();

      // Create + VM DELETE only — no /checkpoint call.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1');
      expect(fetchMock.mock.calls[1]![1].method).toBe('DELETE');
    });

    it('destroy() is a no-op when the sandbox was never started (idempotent)', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn();

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      // Never started — no _sandboxId, so nothing upstream to release.
      await sandbox.destroy();

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('stop() awaits an in-flight capture before tearing down so the preserved checkpoint reflects it', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');

      // Gate the capture response so the test can control ordering.
      let releaseCapture!: (value: Response) => void;
      const capturePending = new Promise<Response>(resolve => {
        releaseCapture = resolve;
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockReturnValueOnce(capturePending);

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      // Kick off a capture, then a stop while it's still in flight.
      const capturePromise = sandbox.captureCheckpoint();
      let stopped = false;
      const stopPromise = sandbox.stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();

      // stop() waits for the capture: only the create + the in-flight
      // POST /checkpoint are observable and stop() has not resolved.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(stopped).toBe(false);

      releaseCapture(json({ checkpointName: 'mastra-checkpoint-abc123', status: 'captured' }));
      await Promise.all([capturePromise, stopPromise]);

      // Nothing else went upstream: no sandbox DELETE, no checkpoint DELETE.
      expect(stopped).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('stop() resolves even if the in-flight capture fails (best-effort flush)', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        // Capture blows up with a transport error.
        .mockResolvedValueOnce(new Response('quota exceeded', { status: 429 }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      // Start the capture and let it fail before stop() runs — this puts
      // the rejection on the in-flight promise stop() will await/catch.
      const capturePromise = sandbox.captureCheckpoint();
      await expect(capturePromise).rejects.toMatchObject({ status: 429 });

      // A failed capture must not make stop() throw. The proxy's safety-net
      // timer is the fallback for the checkpoint state.
      await expect(sandbox.stop()).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('captureCheckpoint (public, on-demand)', () => {
    it('delegates snapshot to captureCheckpoint', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();
      const captureCheckpoint = vi.spyOn(sandbox, 'captureCheckpoint').mockResolvedValue({
        status: 'captured',
        checkpointName: 'mastra-checkpoint-abc123',
      });

      await expect(sandbox.snapshot()).resolves.toBeUndefined();

      expect(captureCheckpoint).toHaveBeenCalledOnce();
    });

    it('POSTs to /checkpoint with the recovery key and returns the captured name', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ checkpointName: 'mastra-checkpoint-abc123', status: 'captured' }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      const result = await sandbox.captureCheckpoint();

      expect(result).toEqual({ status: 'captured', checkpointName: 'mastra-checkpoint-abc123' });
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/checkpoint',
      );
      expect(fetchMock.mock.calls[1]![1].method).toBe('POST');
      // The recovery key on the body must be the caller-supplied id, since
      // the proxy hashes that to look up the on-provider checkpoint name.
      const body = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
      expect(body).toEqual({ id: 'mc-session-42' });
    });

    it('returns coalesced with the same name when the proxy reports coalesced', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ checkpointName: 'mastra-checkpoint-abc123', status: 'coalesced' }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      const result = await sandbox.captureCheckpoint();

      expect(result).toEqual({ status: 'coalesced', checkpointName: 'mastra-checkpoint-abc123' });
    });

    it('returns sandbox-not-running when the sandbox has not been started (pre-flight)', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi.fn();

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const result = await sandbox.captureCheckpoint();

      expect(result).toEqual({ status: 'skipped', reason: 'sandbox-not-running' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('coalesces concurrent callers onto a single in-flight POST /checkpoint', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      // Hold the checkpoint response open so both callers observe an
      // in-flight request when the second one arrives.
      let releaseCheckpoint!: (value: Response) => void;
      const held = new Promise<Response>(resolve => {
        releaseCheckpoint = resolve;
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockReturnValueOnce(held);

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      const first = sandbox.captureCheckpoint();
      const second = sandbox.captureCheckpoint();

      releaseCheckpoint(json({ checkpointName: 'mastra-checkpoint-abc123', status: 'captured' }));
      const [firstResult, secondResult] = await Promise.all([first, second]);

      // Both callers observe the same successful outcome.
      expect(firstResult).toEqual({ status: 'captured', checkpointName: 'mastra-checkpoint-abc123' });
      expect(secondResult).toEqual({ status: 'captured', checkpointName: 'mastra-checkpoint-abc123' });
      // Only one upstream POST /checkpoint was issued (plus the initial create).
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('normalizes a 410 to sandbox-not-running and clears local state so ensureSandbox provisions fresh', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        // Capture attempt → 410.
        .mockResolvedValueOnce(new Response('gone', { status: 410 }))
        // Next start() after the destroy discovery must provision fresh
        // (not reattach), so respond as if it's a brand-new POST /sandbox.
        .mockResolvedValueOnce(json({ id: 'sbx_2', createdAt: '2026-06-27T00:00:00.000Z' }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      const result = await sandbox.captureCheckpoint();
      expect(result).toEqual({ status: 'skipped', reason: 'sandbox-not-running' });

      // Next start() takes the fresh-provision branch (POST /sandbox),
      // not the reattach branch (GET /sandbox/sbx_1) — proving _sandboxId
      // was cleared.
      await sandbox._start();
      expect(String(fetchMock.mock.calls[2]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
      expect(fetchMock.mock.calls[2]![1].method).toBe('POST');
    });

    it('normalizes proxy-reported skipped to sandbox-not-running and clears local state', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(json({ checkpointName: 'mastra-checkpoint-abc123', status: 'skipped' }))
        .mockResolvedValueOnce(json({ id: 'sbx_2', createdAt: '2026-06-27T00:00:00.000Z' }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      const result = await sandbox.captureCheckpoint();
      expect(result).toEqual({ status: 'skipped', reason: 'sandbox-not-running' });

      await sandbox._start();
      expect(String(fetchMock.mock.calls[2]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
      expect(fetchMock.mock.calls[2]![1].method).toBe('POST');
    });

    it('propagates non-410 transport failures (e.g. 500, 429) to the caller', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        .mockResolvedValueOnce(new Response('quota exceeded', { status: 429 }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      await expect(sandbox.captureCheckpoint()).rejects.toMatchObject({
        name: 'PlatformApiError',
        status: 429,
      });
    });

    it('releases the in-flight slot after a failure so a subsequent call retries', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }))
        // First capture fails transiently.
        .mockResolvedValueOnce(new Response('boom', { status: 500 }))
        // Second capture succeeds — proves the coalescing slot was released.
        .mockResolvedValueOnce(json({ checkpointName: 'mastra-checkpoint-abc123', status: 'captured' }));

      const sandbox = new PlatformSandbox({
        id: 'mc-session-42',
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });
      await sandbox._start();

      await expect(sandbox.captureCheckpoint()).rejects.toMatchObject({ status: 500 });
      const result = await sandbox.captureCheckpoint();
      expect(result).toEqual({ status: 'captured', checkpointName: 'mastra-checkpoint-abc123' });
    });
  });

  describe('start() coalescing (concurrent-call de-duplication)', () => {
    // These tests pin down that concurrent start() callers coalesce onto a
    // single in-flight attempt instead of racing to POST /sandbox N times.
    // Mirrors OSS @mastra/railway RailwaySandbox._startInFlight after
    // mastra#20739. Without this guard, a fleet that fires N concurrent
    // starts against a fresh instance would burn N proxy provisions and
    // leave (N-1) stray sandboxes behind.

    it('coalesces two concurrent fresh-provision callers onto a single POST /sandbox', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      // Hold the create response open so the second caller enters start()
      // while the first is mid-round-trip. Without coalescing, the second
      // caller would race past the null check and issue its own POST.
      let releaseCreate!: (value: Response) => void;
      const held = new Promise<Response>(resolve => {
        releaseCreate = resolve;
      });
      const fetchMock = vi.fn().mockReturnValueOnce(held);

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const first = sandbox._start();
      const second = sandbox._start();

      releaseCreate(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
      await Promise.all([first, second]);

      // Exactly one upstream call. Two would prove the coalescing guard is
      // missing — the second caller slipped through the null check while
      // the first was awaiting the network.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox');
      expect(fetchMock.mock.calls[0]![1].method).toBe('POST');
    });

    it('coalesces concurrent reattach callers onto a single GET /sandbox/:id', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      let releaseReattach!: (value: Response) => void;
      const held = new Promise<Response>(resolve => {
        releaseReattach = resolve;
      });
      const fetchMock = vi.fn().mockReturnValueOnce(held);

      // sandboxId set from construction → start() takes the reattach GET path.
      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        sandboxId: 'sbx_existing',
        fetch: fetchMock,
      });

      const first = sandbox._start();
      const second = sandbox._start();

      releaseReattach(json({ id: 'sbx_existing', createdAt: '2026-06-26T00:00:00.000Z' }));
      await Promise.all([first, second]);

      // One GET, not two. Reattach is on the same coalescing path as fresh
      // provision — the whole start() body runs under one in-flight guard.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]![0])).toBe(
        'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_existing',
      );
      // Reattach uses default method (GET), not POST.
      expect(fetchMock.mock.calls[0]![1]?.method).toBeUndefined();
    });

    it('propagates a failed shared start to every joined caller', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      let releaseCreate!: (value: Response) => void;
      const held = new Promise<Response>(resolve => {
        releaseCreate = resolve;
      });
      // Non-transient error (404) so the retry loop does not paper over it.
      const fetchMock = vi.fn().mockReturnValueOnce(held);

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      const first = sandbox._start();
      const second = sandbox._start();

      releaseCreate(json({ error: { message: 'Environment not found', type: 'not_found' } }, { status: 404 }));

      // Both callers observe the same failure — joiner does not receive a
      // swallowed error, and the failure is not silently converted to a
      // resolved promise for one of them.
      await expect(first).rejects.toThrow('not_found');
      await expect(second).rejects.toThrow('not_found');
      // Still exactly one upstream call.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('clears the in-flight slot on failure so a subsequent start() retries fresh', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      const fetchMock = vi
        .fn()
        // First start() → non-transient failure. If the coalescing slot
        // leaks the rejected promise, the second start() below joins it
        // and rethrows without making a fresh network call.
        .mockResolvedValueOnce(
          json({ error: { message: 'Environment not found', type: 'not_found' } }, { status: 404 }),
        )
        // Second start() → succeeds. Only reached if the slot was
        // cleared by the finally() in start().
        .mockResolvedValueOnce(json({ id: 'sbx_retry', createdAt: '2026-06-26T00:00:00.000Z' }));

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      await expect(sandbox._start()).rejects.toThrow('not_found');
      await sandbox._start();

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('clears the in-flight slot on success so a second concurrent batch does not reuse the settled promise', async () => {
      vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
      // First batch: two concurrent starts share one POST /sandbox.
      // Second batch (after the first settles and the sandbox is no longer
      // running): the same instance gets a fresh coalescing round. The base
      // MastraSandbox wrapper short-circuits while `status === 'running'`,
      // so we mark the sandbox stopped between batches — what matters is
      // that the settled first-batch promise is not reused.
      let releaseFirst!: (value: Response) => void;
      const firstHeld = new Promise<Response>(resolve => {
        releaseFirst = resolve;
      });
      let releaseSecond!: (value: Response) => void;
      const secondHeld = new Promise<Response>(resolve => {
        releaseSecond = resolve;
      });
      const fetchMock = vi
        .fn()
        .mockReturnValueOnce(firstHeld)
        // Reattach GET after the first start settles + sandboxId is set.
        .mockReturnValueOnce(secondHeld);

      const sandbox = new PlatformSandbox({
        accessToken: 'sk_test',
        projectId: 'proj_123',
        environmentId: 'env_123',
        fetch: fetchMock,
      });

      // First coalescing batch: two callers → one POST.
      const firstA = sandbox.start();
      const firstB = sandbox.start();
      releaseFirst(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
      await Promise.all([firstA, firstB]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Second coalescing batch: two more callers on the same instance.
      // If the slot leaked the settled first-batch promise, both would
      // resolve immediately without a network call (fetch mock stays at
      // 1). What we want is the slot cleared, so this batch takes the
      // reattach GET path and coalesces onto that single call.
      sandbox.status = 'stopped';
      const secondA = sandbox.start();
      const secondB = sandbox.start();
      releaseSecond(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
      await Promise.all([secondA, secondB]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1');
    });
  });
});

describe('PlatformSandbox networking', () => {
  beforeEach(() => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // What the proxy's preview-grants route answers.
  const grant = () =>
    json({
      url: 'https://3000-sbx_1.preview.test/__mastra/grant?g=abc',
      expiresAt: '2026-06-26T00:01:00.000Z',
      cookie: { name: '__mastra_preview', value: 'signed', domain: '3000-sbx_1.preview.test', path: '/' },
    });

  function makeSandbox(...responses: Response[]) {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }));
    for (const response of responses) fetchMock.mockResolvedValueOnce(response);
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      fetch: fetchMock,
    });
    return { sandbox, fetchMock };
  }

  it('is the standard networking capability', () => {
    expect(supportsNetworking(makeSandbox().sandbox)).toBe(true);
  });

  it("returns the port's shareable address, without the one-time sign-in link", async () => {
    const { sandbox, fetchMock } = makeSandbox(grant());
    await sandbox._start();

    await expect(sandbox.networking!.getPortUrl(3000)).resolves.toBe('https://3000-sbx_1.preview.test/');
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(String(url)).toBe('https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/preview-grants');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ port: 3000 });
  });

  it('gives the port auth cookie for a browser you control', async () => {
    const { sandbox, fetchMock } = makeSandbox(grant());
    await sandbox._start();

    await expect(sandbox.getPortAuthCookie(3000)).resolves.toEqual({
      name: '__mastra_preview',
      value: 'signed',
      domain: '3000-sbx_1.preview.test',
      path: '/',
    });
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'https://proxy.test/v1/e2b/projects/proj_123/sandbox/sbx_1/preview-grants',
    );
  });

  it('gives no cookie for a port with no URL', async () => {
    const { sandbox, fetchMock } = makeSandbox();
    await sandbox._start();

    await expect(sandbox.getPortAuthCookie(49983)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is null before the sandbox is running, and doesn't start it", async () => {
    const { sandbox, fetchMock } = makeSandbox();

    await expect(sandbox.networking!.getPortUrl(3000)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([0, -1, 65_536, 3000.5, 49983])('is null for port %s, without asking the platform', async port => {
    const { sandbox, fetchMock } = makeSandbox();
    await sandbox._start();

    await expect(sandbox.networking!.getPortUrl(port)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the sandbox was destroyed', 410],
    ["the platform doesn't serve previews", 404],
  ])('is null when %s', async (_name, status) => {
    const { sandbox } = makeSandbox(json({ error: { message: 'nope', type: 'x' } }, { status }));
    await sandbox._start();

    await expect(sandbox.networking!.getPortUrl(3000)).resolves.toBeNull();
  });

  it('forgets a sandbox the platform says was destroyed', async () => {
    const { sandbox } = makeSandbox(json({ error: { message: 'gone', type: 'sandbox_destroyed' } }, { status: 410 }));
    await sandbox._start();

    await expect(sandbox.networking!.getPortUrl(3000)).resolves.toBeNull();
    expect(sandbox.sandboxId).toBeUndefined();
    expect(sandbox.status).toBe('pending');
  });

  it('passes on other platform errors', async () => {
    const { sandbox } = makeSandbox(json({ error: { message: 'boom', type: 'internal' } }, { status: 500 }));
    await sandbox._start();

    await expect(sandbox.networking!.getPortUrl(3000)).rejects.toThrow();
  });
});
