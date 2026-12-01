import { registerProcessHook } from '../client/process-hooks.js';

// Drives the private process-lifecycle owner directly, with no MCP connection, so its exit
// contract can be checked on its own (#29547): the async `beforeExit` teardown and the exit code
// it preserves, the `wait` bound on a callback that never settles, the synchronous explicit-exit
// and PM2 `shutdown` paths, the stdio flush before a manual exit, and the second signal it has to
// absorb while a teardown is already running.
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
} else {
  throw new Error(`unknown mode: ${mode}`);
}
