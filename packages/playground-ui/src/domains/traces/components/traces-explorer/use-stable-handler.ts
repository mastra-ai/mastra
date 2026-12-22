import { useRef, useState } from 'react';

/**
 * A stable function that calls the host's latest `handler`, so a host handing a fresh callback each render
 * doesn't re-render the parts that read it.
 */
export function useStableHandler<Args extends unknown[]>(handler: (...args: Args) => void): (...args: Args) => void {
  const latest = useRef(handler);
  latest.current = handler;
  const [stable] = useState(
    () =>
      (...args: Args) =>
        latest.current(...args),
  );
  return stable;
}
