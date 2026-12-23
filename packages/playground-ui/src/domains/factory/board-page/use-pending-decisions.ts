import { useRef, useState } from 'react';

const NONE: ReadonlySet<string> = new Set();

/**
 * The decisions an action is on its way for, each tracked on its own: one settling leaves the others
 * pending. `run` starts the action for `decisionId` unless one is already on its way for it; its failure
 * is the caller's to show.
 */
export function usePendingDecisions() {
  const [pending, setPending] = useState(NONE);
  // Read at dispatch: a second click can land before the first one's state renders.
  const inFlight = useRef(new Set<string>());
  const run = async (decisionId: string, action: () => Promise<unknown>) => {
    if (inFlight.current.has(decisionId)) return;
    inFlight.current.add(decisionId);
    setPending(ids => new Set(ids).add(decisionId));
    try {
      await action();
    } finally {
      inFlight.current.delete(decisionId);
      setPending(ids => {
        const next = new Set(ids);
        next.delete(decisionId);
        return next;
      });
    }
  };
  return { pending, run };
}
