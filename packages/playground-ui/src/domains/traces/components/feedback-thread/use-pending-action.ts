import { useState } from 'react';

/**
 * Runs an action that returns a promise and tracks it: running until it settles, failed when it rejected.
 * A new run clears the last failure. `run` resolves `true` once the action succeeded.
 */
export function usePendingAction<Args extends unknown[]>(action: (...args: Args) => Promise<unknown>) {
  const [isRunning, setRunning] = useState(false);
  const [failed, setFailed] = useState(false);

  const run = async (...args: Args) => {
    setFailed(false);
    setRunning(true);
    try {
      await action(...args);
      return true;
    } catch {
      setFailed(true);
      return false;
    } finally {
      setRunning(false);
    }
  };

  return { run, isRunning, failed };
}
