/**
 * The package's own process-exit lifecycle owner.
 *
 * `@mastra/mcp` used to hand this job to `exit-hook@5.1.0`. That package installs its process
 * listeners once and never removes them, so once any client had registered a hook the listeners
 * outlived `disconnect()`: a later `SIGTERM` still ran the exit-hook teardown and ended the
 * process with `143` before the host's own shutdown handler could finish (#29547). This module
 * keeps exit-hook's exit contract but owns its listeners: it installs them when the first callback
 * is registered, reference-counts the registrations, and removes them again when the last one is
 * released, so a disconnected host gets its signal handling back.
 *
 * Dispatch mirrors `exit-hook@5.1.0` (MIT, Sindre Sorhus): `SIGINT`/`SIGTERM` exit with
 * `128 + signal`, `beforeExit`/`SIGHUP`/the PM2 `shutdown` message use the host's own
 * `process.exitCode`, an explicit `process.exit()` and the PM2 `shutdown` message stay
 * synchronous, async callbacks run concurrently bounded by their `wait`, and stdio is flushed
 * before a manual exit.
 *
 * Private to the package: it is not exported from `client/index.ts` or the package root.
 */

const ASYNC_TERMINATION_NOTICE = [
  'SYNCHRONOUS TERMINATION NOTICE:',
  'When explicitly exiting the process via process.exit or via a parent process,',
  'asynchronous tasks in your exitHooks will not run. Either remove these tasks,',
  'use gracefulExit() instead of process.exit(), or ensure your parent process',
  'sends a SIGINT to the process running this code.',
].join(' ');

/** Every process event this owner takes over. Each one is released with the last registration. */
type ProcessEvent = 'beforeExit' | 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'exit' | 'message';

type ExitCallback = (exitCode: number) => unknown;

interface Registration {
  callback: ExitCallback;
  wait: number;
  reportReleaseFailure: (event: string, error: unknown) => void;
}

interface EventHook {
  event: ProcessEvent;
  listen: () => void;
  unlisten: () => void;
}

/** Callbacks that currently want to run when the process exits. */
const registrations = new Set<Registration>();

/** Process events whose listener this owner installed and has not removed again. */
const installedEvents = new Set<ProcessEvent>();

/** Set while an exit is dispatched so a second signal cannot start a second teardown. */
let exitInFlight = false;

/** `128 + signal` for a terminating signal, otherwise the host's own `process.exitCode`. */
function resolveExitCode(signal: number): number {
  if (signal > 0) {
    return 128 + signal;
  }
  const code = process.exitCode;
  if (typeof code === 'number') return code;
  if (typeof code === 'string') {
    const parsed = Number(code);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function dispatchExit({
  manualExit,
  synchronous,
  signal,
}: {
  manualExit: boolean;
  synchronous: boolean;
  signal: number;
}): void {
  // Inert while nothing is registered: a listener a host refused to remove must not end the
  // process on its own (#30820).
  if (registrations.size === 0 || exitInFlight) return;
  exitInFlight = true;

  const exitCode = resolveExitCode(signal);
  // Snapshot: a callback that disconnects itself releases its own registration mid-dispatch.
  const callbacks = [...registrations];

  if (!synchronous) {
    void runAsyncExit(callbacks, exitCode, manualExit);
    return;
  }

  if (callbacks.length > 0) {
    console.error(ASYNC_TERMINATION_NOTICE);
  }
  if (manualExit) process.exit(exitCode);
}

async function runAsyncExit(callbacks: Registration[], exitCode: number, manualExit: boolean): Promise<void> {
  // Bound the teardown by the longest `wait`: a stuck callback must not hold the process open.
  const forceAfter = callbacks.reduce((longest, { wait }) => Math.max(longest, wait), 0);
  const forceExit = manualExit && forceAfter > 0 ? setTimeout(() => process.exit(exitCode), forceAfter) : undefined;

  try {
    await Promise.all(
      callbacks.map(async ({ callback }) => {
        try {
          await callback(exitCode);
        } catch {
          // A teardown that rejects must not stop the others or the forced exit.
        }
      }),
    );
  } finally {
    // Let stdio drain with its own timeout rather than the force-exit timer.
    if (forceExit) clearTimeout(forceExit);
    await flushStdio();
    if (manualExit) process.exit(exitCode);
  }
}

function flushStream(stream: NodeJS.WriteStream | undefined): Promise<void> {
  if (!stream || !stream.writable || stream.writableEnded || stream.destroyed) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const onError = () => {
      stream.off('error', onError);
      resolve();
    };
    stream.once('error', onError);
    try {
      stream.write('', () => {
        stream.off('error', onError);
        resolve();
      });
    } catch {
      stream.off('error', onError);
      resolve();
    }
  });
}

/** Flushes stdout and stderr before a manual exit, bounded so a stuck pipe cannot delay it. */
async function flushStdio(): Promise<void> {
  const timeout = new Promise<void>(resolve => {
    setTimeout(resolve, 1000);
  });
  await Promise.race([Promise.all([flushStream(process.stdout), flushStream(process.stderr)]), timeout]);
}

const handlers = {
  beforeExit: () => dispatchExit({ manualExit: true, synchronous: false, signal: -128 }),
  SIGINT: () => dispatchExit({ manualExit: true, synchronous: false, signal: 2 }),
  SIGTERM: () => dispatchExit({ manualExit: true, synchronous: false, signal: 15 }),
  SIGHUP: () => dispatchExit({ manualExit: true, synchronous: false, signal: -128 }),
  exit: () => dispatchExit({ manualExit: false, synchronous: true, signal: 0 }),
  message: (message: unknown) => {
    if (message === 'shutdown') dispatchExit({ manualExit: true, synchronous: true, signal: -128 });
  },
};

/**
 * The process listeners this owner installs. The terminating signals stay installed for the whole
 * in-flight exit (`process.on`, never `process.once`): Node removes a once-listener before invoking
 * it, which would leave a second `SIGTERM`/`SIGINT`/`SIGHUP` during an async teardown to Node's
 * default handler, ending the process before the teardown finishes. `exitInFlight` makes that
 * repeat a no-op, so the first exit code still wins. `beforeExit` and `exit` stay one-shot: Node
 * emits each of them once, and neither has a default action to fall back to.
 */
const eventHooks: readonly EventHook[] = [
  {
    event: 'beforeExit',
    listen: () => process.once('beforeExit', handlers.beforeExit),
    unlisten: () => process.off('beforeExit', handlers.beforeExit),
  },
  {
    event: 'SIGINT',
    listen: () => process.on('SIGINT', handlers.SIGINT),
    unlisten: () => process.off('SIGINT', handlers.SIGINT),
  },
  {
    event: 'SIGTERM',
    listen: () => process.on('SIGTERM', handlers.SIGTERM),
    unlisten: () => process.off('SIGTERM', handlers.SIGTERM),
  },
  {
    event: 'SIGHUP',
    listen: () => process.on('SIGHUP', handlers.SIGHUP),
    unlisten: () => process.off('SIGHUP', handlers.SIGHUP),
  },
  {
    event: 'exit',
    listen: () => process.once('exit', handlers.exit),
    unlisten: () => process.off('exit', handlers.exit),
  },
  {
    event: 'message',
    listen: () => process.on('message', handlers.message),
    unlisten: () => process.off('message', handlers.message),
  },
];

/** Installs whatever listeners are missing, so a later registration never adds a duplicate. */
function installMissingHooks(): void {
  for (const hook of eventHooks) {
    if (installedEvents.has(hook.event)) continue;
    hook.listen();
    installedEvents.add(hook.event);
  }
}

/**
 * Removes the installed listeners. Each one is attempted on its own, through `report`, so a host
 * that refuses a single `process.off` cannot keep the rest installed (#30820). A listener that
 * could not be removed stays tracked, so a later registration adds no duplicate and a later
 * release retries it (#29547).
 *
 * `report` runs synchronously between removals, and a host's release-error handler may connect a
 * new client there. That reentrant registration reinstalls the events already removed and relies
 * on the ones still tracked, so the loop stops as soon as any registration is live instead of
 * stripping the events the new client needs (#29547).
 */
function removeInstalledHooks(report: (event: string, error: unknown) => void): void {
  for (const hook of eventHooks) {
    // A registration added by `report` needs the listeners that are still installed, so a live
    // registration ends the removal rather than leaving the new client partially covered.
    if (registrations.size > 0) return;
    if (!installedEvents.has(hook.event)) continue;
    try {
      hook.unlisten();
      installedEvents.delete(hook.event);
    } catch (error) {
      report(hook.event, error);
    }
  }
}

/**
 * Registers `callback` to run when the process exits, installing the process listeners on the
 * first registration. The returned release is idempotent, removes only this registration, and
 * never throws: a host that refuses a `process.off` gets the failure reported through
 * `onReleaseError` and the remaining listeners are still removed.
 */
export function registerProcessHook(
  callback: ExitCallback,
  {
    wait,
    onReleaseError,
  }: { wait: number; onReleaseError?: (event: string, error: unknown) => void },
): () => void {
  if (typeof callback !== 'function') {
    throw new TypeError('callback must be a function');
  }
  if (!(typeof wait === 'number' && Number.isFinite(wait) && wait > 0)) {
    throw new TypeError('wait must be set to a positive numeric value');
  }

  const registration: Registration = {
    callback,
    wait,
    reportReleaseFailure: onReleaseError ?? (() => {}),
  };
  registrations.add(registration);
  installMissingHooks();

  return () => {
    if (!registrations.delete(registration)) return; // Idempotent: a repeated release is a no-op.
    if (registrations.size > 0) return; // Another client still holds the shared listeners.
    // An exit already dispatching keeps the listeners installed: a second signal must still be
    // absorbed here rather than reach Node's default handler mid-teardown.
    if (exitInFlight) return;
    removeInstalledHooks(registration.reportReleaseFailure);
  };
}
