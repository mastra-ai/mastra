/**
 * Fallback coverage for `teardown-context.ts` (https://github.com/mastra-ai/mastra/issues/30683).
 *
 * `MastraSandbox.ensureRunning()` attributes re-entrant teardown traffic with an
 * `AsyncLocalStorage` scope, resolved lazily through `process.getBuiltinModule`
 * (supported Node baseline: >= 22.13.0). Import-only and browser-like runtimes
 * have no `getBuiltinModule`, so the scope must degrade to the previous behavior
 * instead of throwing or deadlocking: `stopping` passes through, `destroying`
 * rejects.
 *
 * Patching `process.getBuiltinModule` is process-wide, and the storage lookup
 * caches, so this file gets its own worker (`vitest.isolated-tests.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderStatus } from '../lifecycle';

import { SandboxNotReadyError } from './errors';
import { MastraSandbox } from './mastra-sandbox';
import type { MastraSandboxOptions } from './mastra-sandbox';
import { SandboxProcessManager } from './process-manager';
import { isInSandboxTeardown, isSandboxTeardownScopeSupported, runInSandboxTeardown } from './teardown-context';

/** Set `process.getBuiltinModule` without fighting its non-optional type. */
const setGetBuiltinModule = (value: unknown): void => {
  Reflect.set(process, 'getBuiltinModule', value);
};

const originalGetBuiltinModule = process.getBuiltinModule;

beforeEach(() => {
  // Browser-like runtime: no `process.getBuiltinModule`.
  setGetBuiltinModule(undefined);
});

afterEach(() => {
  setGetBuiltinModule(originalGetBuiltinModule);
  vi.resetModules();
});

/** Resolve/count a promise, rejecting with a clear message instead of hanging a regression. */
function withDeadlockGuard<T>(promise: Promise<T>, label: string, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`deadlock: ${label} did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** Resolve on the next macrotask, long enough for an ungated call to have settled. */
function tick(ms = 20): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Provider process manager that counts the enumeration a provider's teardown performs. */
class FallbackProbeProcessManager extends SandboxProcessManager {
  /** How many times the provider enumerated processes. */
  listCalls = 0;

  async list(): Promise<[]> {
    this.listCalls += 1;
    return [];
  }
}

/**
 * Provider whose `stop()` enumerates processes — the re-entrant teardown traffic
 * that must not deadlock — with gates to hold teardown mid-flight.
 */
class FallbackProbeSandbox extends MastraSandbox {
  readonly id = 'fallback-probe-sandbox';
  readonly name = 'FallbackProbeSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  /** Provider lifecycle calls in order. */
  readonly calls: string[] = [];
  /** When set, held at a deferred gate before stop() resolves. */
  stopGate: Promise<void> | undefined;
  /** When set, held at a deferred gate before destroy() resolves. */
  destroyGate: Promise<void> | undefined;

  constructor(processes: FallbackProbeProcessManager, options?: Omit<MastraSandboxOptions, 'processes'>) {
    super({ ...options, name: 'FallbackProbeSandbox', processes });
  }

  async start(): Promise<void> {
    this.calls.push('start');
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
    // Real providers enumerate processes here; that call re-enters ensureRunning().
    await this.processes!.list();
    if (this.stopGate) await this.stopGate;
  }

  async destroy(): Promise<void> {
    this.calls.push('destroy');
    if (this.destroyGate) await this.destroyGate;
  }
}

describe('teardown-context without async context (issue #30683)', () => {
  it('reports no scope support and still runs teardown work', async () => {
    // The first call resolves the cached storage lookup while
    // `getBuiltinModule` is absent — the state the sandbox tests below use.
    expect(isSandboxTeardownScopeSupported()).toBe(false);
    expect(await runInSandboxTeardown({}, 'stopping', () => 'ran')).toBe('ran');
    expect(isInSandboxTeardown({})).toBe(false);
  });

  it('reports no scope support when loading node:async_hooks throws', async () => {
    vi.resetModules();
    setGetBuiltinModule(() => {
      throw new Error('ERR_UNKNOWN_BUILTIN_MODULE');
    });

    const fresh = await import('./teardown-context');

    expect(fresh.isSandboxTeardownScopeSupported()).toBe(false);
    expect(await fresh.runInSandboxTeardown({}, 'destroying', () => 'ran')).toBe('ran');
  });

  it('reports no scope support when the builtin has no AsyncLocalStorage', async () => {
    vi.resetModules();
    setGetBuiltinModule(() => ({}));

    const fresh = await import('./teardown-context');

    expect(fresh.isSandboxTeardownScopeSupported()).toBe(false);
  });
});

describe('MastraSandbox teardown fallback (issue #30683)', () => {
  /** The tests above resolved storage to "unsupported"; assert that is the state here. */
  beforeEach(() => {
    expect(isSandboxTeardownScopeSupported()).toBe(false);
  });

  it('lets provider teardown enumerate processes without deadlocking', async () => {
    const processes = new FallbackProbeProcessManager();
    const sandbox = new FallbackProbeSandbox(processes);
    await sandbox.start();

    // stop() lists processes, which re-enters ensureRunning() while stopping.
    await withDeadlockGuard(sandbox._stop(), 'stop');

    expect(sandbox.status).toBe('stopped');
    expect(processes.listCalls).toBe(1);
    expect(sandbox.calls).toEqual(['start', 'stop']);
  });

  it('keeps the legacy pass-through during stop and rejects during destroy', async () => {
    const processes = new FallbackProbeProcessManager();
    const sandbox = new FallbackProbeSandbox(processes);
    await sandbox.start();

    let releaseStop!: () => void;
    sandbox.stopGate = new Promise<void>(resolve => {
      releaseStop = resolve;
    });

    const stopPromise = withDeadlockGuard(sandbox._stop(), 'stop');
    await tick();
    expect(sandbox.status).toBe('stopping');

    // Without async context the caller cannot be attributed, so — as before the
    // fix — it is not made to wait. Awaiting here would deadlock the provider's
    // own teardown traffic, which reaches ensureRunning() the same way.
    await withDeadlockGuard(sandbox.ensureRunning(), 'external ensureRunning during stop');

    releaseStop();
    await stopPromise;
    expect(sandbox.status).toBe('stopped');

    let releaseDestroy!: () => void;
    sandbox.destroyGate = new Promise<void>(resolve => {
      releaseDestroy = resolve;
    });

    const destroyPromise = withDeadlockGuard(sandbox._destroy(), 'destroy');
    await tick();
    expect(sandbox.status).toBe('destroying');

    // Destroying still rejects for callers the scope cannot vouch for.
    await expect(sandbox.ensureRunning()).rejects.toBeInstanceOf(SandboxNotReadyError);

    releaseDestroy();
    await destroyPromise;
  });
});
