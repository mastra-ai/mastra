import { useState } from 'react';

const NONE: ReadonlySet<string> = new Set();

/**
 * The decisions an action is on its way for, each tracked on its own: one settling leaves the others
 * pending. `run` starts the action for `decisionId`; its failure is the caller's to show.
 */
export function usePendingDecisions() {
  const [pending, setPending] = useState(NONE);
  const run = (decisionId: string, action: () => Promise<unknown>) => {
    setPending(ids => new Set(ids).add(decisionId));
    return action().finally(() =>
      setPending(ids => {
        const next = new Set(ids);
        next.delete(decisionId);
        return next;
      }),
    );
  };
  return { pending, run };
}
