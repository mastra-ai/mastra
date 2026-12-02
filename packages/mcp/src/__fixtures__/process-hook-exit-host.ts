import { registerProcessHook } from '../client/process-hooks.js';

// Drives the private process-lifecycle owner directly, with no MCP connection, so its exit
// contract can be checked on its own (#29547): the async `beforeExit` teardown and the exit code
// it preserves, the `wait` bound on a callback that never settles, the synchronous explicit-exit
// and PM2 `shutdown` paths, the stdio flush before a manual exit, the second signal it has to
// absorb while a teardown is already running, and a release whose error reporter synchronously
// registers another client.
const mode = process.argv[2] ?? 'before-exit';

if (mode === 'before-exit') {
  // A graceful exit: the code comes from process.exitCode, and the async callback must still run.
  process.exitCode = 5;
  registerProcessHook(
    async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      console.log('hook: ran');
    },
    { wait: 5000 },
  );
  console.log('host: READY');
} else if (mode === 'never-settling') {
  // The callback never resolves, so the `wait` bound has to end the process on its own.
  process.exitCode = 4;
  registerProcessHook(() => new Promise(() => {}), { wait: 200 });
  console.log('host: READY');
} else if (mode === 'explicit-exit') {
  // An explicit exit is synchronous: the async callback must not run and process.exit(7) must win.
  registerProcessHook(async () => console.log('hook: ran'), { wait: 5000 });
  console.log('host: READY');
  process.exit(7);
} else if (mode === 'ipc-shutdown') {
  // The PM2 `shutdown` message is synchronous and uses the host's process.exitCode.
  process.exitCode = 9;
  registerProcessHook(async () => console.log('hook: ran'), { wait: 5000 });
  console.log('host: READY');
  setInterval(() => {}, 1000);
} else if (mode === 'stdio-flush') {
  // A large buffered write must reach the parent before the process exits.
  const payload = 'x'.repeat(200_000);
  registerProcessHook(
    async () => {
      process.stdout.write(`hook: flushed ${payload}\n`);
    },
    { wait: 5000 },
  );
  console.log('host: READY');
} else if (mode === 'repeat-signal') {
  // A signal starts an async teardown; a second signal during it has to be absorbed by this owner
  // rather than reach Node's default handler, so the teardown still finishes and the exit code the
  // first signal implies still wins.
  registerProcessHook(
    async () => {
      console.log('hook: start');
      await new Promise(resolve => setTimeout(resolve, 800));
      console.log('hook: finish');
    },
    { wait: 5000 },
  );
  console.log('host: READY');
  // Keep the loop referenced until a signal arrives. An empty loop emits `beforeExit` first, which
  // dispatches the teardown with the host's (unset) exit code 0 and would let the test pass or fail
  // on a race rather than on the signal.
  setInterval(() => {}, 1000);
} else if (mode === 'reentrant-release') {
  // A host that refuses the SIGTERM removal once and, from the release-error reporter, restores
  // `process.off` and synchronously registers a second client. That reentrant registration
  // reinstalls the events removed earlier and relies on the ones still tracked, so the removal
  // loop has to stop and leave the new client a full listener set; releasing it then removes the
  // whole set again (#29547).
  const countedEvents = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'message'] as const;
  const listenerCounts = () => Object.fromEntries(countedEvents.map(event => [event, process.listenerCount(event)]));
  const report = (stage: string) => console.log(`host: counts ${stage} ${JSON.stringify(listenerCounts())}`);

  const originalOff = process.off.bind(process);
  let refused = false;
  process.off = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
    if (event === 'SIGTERM' && !refused) {
      refused = true;
      throw new Error('process.off refused by host');
    }
    return originalOff(event, listener);
  }) as typeof process.off;

  report('baseline');

  let releaseSecond: (() => void) | undefined;
  const releaseFirst = registerProcessHook(async () => {}, {
    wait: 5000,
    onReleaseError: event => {
      if (event !== 'SIGTERM') return;
      process.off = originalOff as typeof process.off;
      releaseSecond = registerProcessHook(async () => {}, { wait: 5000 });
    },
  });
  releaseFirst();
  report('reentered');

  releaseSecond?.();
  report('after-final-release');

  console.log('host: READY');
} else {
  throw new Error(`unknown mode: ${mode}`);
}
