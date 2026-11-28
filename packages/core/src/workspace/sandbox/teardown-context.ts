/**
 * Sandbox teardown context (internal).
 *
 * `MastraSandbox.ensureRunning()` must let a provider's own teardown traffic
 * through while blocking unrelated callers: `stop()`/`destroy()` legitimately
 * list and kill processes, and those calls re-enter `ensureRunning()` on the
 * same sandbox. Blocking them would deadlock teardown; letting every caller
 * through lets a command interleave with a stop and run against a sandbox that
 * is being torn down.
 *
 * The fix is caller identity, not a global flag: `stop()`/`destroy()` run their
 * hook + provider work inside an {@link AsyncLocalStorage} scope holding the
 * sandbox instance, so `ensureRunning()` can tell "this call is part of *this*
 * sandbox's teardown" from "this call is external". Identity survives arbitrary
 * awaits, so it reaches nested hooks and process-manager wrappers.
 *
 * Not exported from `workspace/sandbox/index.ts` or any package export.
 */

/** The lifecycles that may re-enter the sandbox while it is torn down. */
type SandboxTeardownPhase = 'stopping' | 'destroying';

type SandboxTeardownScope = {
  sandbox: unknown;
  phase: SandboxTeardownPhase;
};

/** The slice of `AsyncLocalStorage` this module uses. */
type AsyncLocalStorageLike<T> = {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
};

type AsyncLocalStorageConstructor = new <T>() => AsyncLocalStorageLike<T>;

let storage: AsyncLocalStorageLike<SandboxTeardownScope> | undefined;
let storageResolved = false;

/**
 * Resolve `AsyncLocalStorage` lazily, without a static `node:async_hooks`
 * import.
 *
 * Studio's client bundle transitively imports the agent runtime, which pulls in
 * the sandbox modules, so a top-level `import 'node:async_hooks'` would hoist a
 * Node builtin into a browser graph. `process.getBuiltinModule` is available on
 * the supported Node baseline (>= 22.13) and returns the builtin without a
 * module-resolution step, so directly constructed sandboxes have no async
 * initialization gap. Elsewhere (import-only or browser-like runtimes) this
 * resolves to `undefined`.
 */
function getStorage(): AsyncLocalStorageLike<SandboxTeardownScope> | undefined {
  if (storageResolved) return storage;
  storageResolved = true;

  try {
    const getBuiltinModule = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
      ?.getBuiltinModule;
    const asyncHooks =
      typeof getBuiltinModule === 'function'
        ? (getBuiltinModule('node:async_hooks') as { AsyncLocalStorage?: AsyncLocalStorageConstructor } | undefined)
        : undefined;
    const AsyncLocalStorage = asyncHooks?.AsyncLocalStorage;
    if (typeof AsyncLocalStorage === 'function') {
      storage = new AsyncLocalStorage<SandboxTeardownScope>();
    }
  } catch {
    // No async context available — callers fall back to legacy behavior.
    storage = undefined;
  }

  return storage;
}

/**
 * Whether this runtime can attribute a re-entrant call to its teardown scope.
 *
 * When it cannot, `ensureRunning()` keeps the legacy behavior of letting calls
 * during `stopping` through (awaiting teardown without caller identity would
 * deadlock providers doing process teardown). `destroying` still rejects.
 */
export function isSandboxTeardownScopeSupported(): boolean {
  return getStorage() !== undefined;
}

/**
 * Run `work` inside `sandbox`'s teardown scope for `phase`, so nested calls
 * into the sandbox are recognized as part of this teardown.
 *
 * The scope deliberately covers only the teardown work itself — hook execution
 * and the provider's `stop()`/`destroy()` — never unrelated external work.
 */
export function runInSandboxTeardown<T>(sandbox: unknown, phase: SandboxTeardownPhase, work: () => T): T {
  const activeStorage = getStorage();
  if (!activeStorage) return work();
  return activeStorage.run({ sandbox, phase }, work);
}

/**
 * Whether the current async scope is `sandbox`'s own active teardown. Compared
 * by instance identity, so one sandbox's teardown never authorizes another's.
 */
export function isInSandboxTeardown(sandbox: unknown): boolean {
  return getStorage()?.getStore()?.sandbox === sandbox;
}
