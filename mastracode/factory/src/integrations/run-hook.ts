/** How long a run waits on one integration's run-start or run-end hook before going on without it. */
export const INTEGRATION_RUN_HOOK_TIMEOUT_MS = 15_000;

/**
 * Integration run hooks are best-effort: a failure is logged, and one that hasn't settled in time
 * is left to finish on its own so it can't hold up the run or the reports after it.
 */
export async function runIntegrationHook(integrationId: string, hook: string, run: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // `then(run)` so a hook that throws before returning its promise is caught like a rejection.
  const work = Promise.resolve()
    .then(run)
    .catch(error => console.warn(`[factory] Integration '${integrationId}' ${hook} hook failed:`, error));
  const timedOut = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), INTEGRATION_RUN_HOOK_TIMEOUT_MS);
  });
  try {
    if ((await Promise.race([work, timedOut])) === 'timeout') {
      console.warn(
        `[factory] Integration '${integrationId}' ${hook} hook did not settle within ${INTEGRATION_RUN_HOOK_TIMEOUT_MS / 1000}s; going on without it`,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}
