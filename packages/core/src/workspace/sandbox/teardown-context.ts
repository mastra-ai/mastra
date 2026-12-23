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
 * Two properties keep that identity honest:
 *
 * - A scope expires when the teardown it opened settles. Work that outlives the
 *   teardown (a timer or an unawaited call scheduled inside a hook) still sees
 *   the scope as its store, but must not stay authorized to bypass the fence.
 * - Scopes chain to the teardown that opened them, so one sandbox's hook tearing
 *   down another (`A.onStop` calling `B._stop()`) can still reach `A` from inside
 *   `B`'s teardown instead of deadlocking on `A`'s own in-flight stop. The chain
 *   only spans *live* teardowns: a settled scope ends it, so work an inner
 *   teardown left behind is an external caller of every sandbox, not a member of
 *   the enclosing teardown.
 *
 * Not exported from `workspace/sandbox/index.ts` or any package export.
 */

/** The lifecycles that may re-enter the sandbox while it is torn down. */
type SandboxTeardownPhase = 'stopping' | 'destroying';

type SandboxTeardownScope = {
  sandbox: unknown;
  phase: SandboxTeardownPhase;
  /** The teardown that opened this one, if this teardown ran inside another's scope. */
  parent: SandboxTeardownScope | undefined;
  /** Cleared once this teardown's work settles; never read as `true` after that. */
  active: boolean;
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
 * and the provider's `stop()`/`destroy()` — never unrelated external work, and
 * it closes as soon as `work` settles: a callback the hook left behind (a timer,
 * an unawaited command) sees the scope as its store once inherited, but is no
 * longer authorized once the teardown it belongs to is over.
 */
export async function runInSandboxTeardown<T>(
  sandbox: unknown,
  phase: SandboxTeardownPhase,
  work: () => T | Promise<T>,
): Promise<T> {
  const activeStorage = getStorage();
  if (!activeStorage) return work();

  const scope: SandboxTeardownScope = { sandbox, phase, parent: activeStorage.getStore(), active: true };
  try {
    return await activeStorage.run(scope, work);
  } finally {
    scope.active = false;
  }
}

/**
 * Whether the current async scope is `sandbox`'s own in-flight teardown. Matched
 * by instance identity, so one sandbox's teardown never authorizes another's.
 *
 * Walks the scope chain, which links each teardown to the one it ran inside: a
 * sandbox torn down from inside another sandbox's teardown is still that outer
 * teardown's work, and attributing it elsewhere would make it wait on the very
 * stop it is part of.
 *
 * The walk requires every scope it crosses to be active. A settled scope ends
 * it, because work that outlived a teardown (a timer or unawaited call the hook
 * left behind) is an ordinary external caller: reaching through the expired
 * scope to an enclosing teardown would hand that orphaned work permission its
 * own teardown no longer has, and would make one sandbox's leftover callback
 * count as another sandbox's teardown.
 *
 * The trade-off is deliberate: an outer teardown must not *await* work that an
 * inner teardown left behind, since that work is now external and will wait on
 * the outer stop. Only work still inside a live teardown is authorized.
 */
export function isInSandboxTeardown(sandbox: unknown): boolean {
  const activeStorage = getStorage();
  if (!activeStorage) return false;

  for (let scope = activeStorage.getStore(); scope; scope = scope.parent) {
    if (!scope.active) return false;
    if (scope.sandbox === sandbox) return true;
  }
  return false;
}
