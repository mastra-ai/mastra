import type { TestContext } from 'node:test';

type Cleanup = () => void | Promise<unknown>;

/** Registers teardown before setup begins and reports failures after releasing every resource. */
export function fixtureCleanup(t: TestContext, label: string): (cleanup: Cleanup) => void {
  const actions: Cleanup[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of actions.reverse()) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, `${label} cleanup failed`);
  });
  return cleanup => actions.push(cleanup);
}
