// After every file of a run named by `SAHARA_TEST_RUN`, close the sandboxes
// and delete the snapshots that carry its label, whatever the tests said:
// Mastra's suites stop some sandboxes without destroying them. A run with no
// name sweeps each file's own label after the file (`sweepOwnRun`).
export default function setup(): () => Promise<void> {
  return async () => {
    if (process.env['SAHARA_TEST_RUN'] === undefined) {
      return;
    }
    // The same condition as the tests' own: with no whole install, nothing ran.
    const { run, skip, sweep } = await import('./install');
    if (skip) {
      return;
    }
    const swept = await sweep();
    console.log(`run ${run}: ${swept.sandboxes} sandboxes closed, ${swept.snapshots} snapshots deleted`);
  };
}
