import { afterEach, beforeEach, it, vi } from 'vitest';
import { Agent } from '../agent';

/**
 * The thread lease is left for durable agents whose storage can't hold threads, and for Inngest agents. Tests of it use
 * plain agents, which are simpler to drive, and make them take the lease as an agent wrapped by Inngest does.
 */
const takeLease = () => vi.spyOn(Agent.prototype, '__takesThreadLease').mockReturnValue(true);

/** For a file or `describe` that is only about the lease. */
export function useThreadLease(): void {
  let spy: ReturnType<typeof takeLease>;
  beforeEach(() => {
    spy = takeLease();
  });
  afterEach(() => spy.mockRestore());
}

/** Makes the test function among the arguments of an `it` run on the lease. */
const onLease = (args: any[]) =>
  args.map(arg => {
    if (typeof arg !== 'function') return arg;

    return async (...given: unknown[]) => {
      const spy = takeLease();
      try {
        return await arg(...given);
      } finally {
        spy.mockRestore();
      }
    };
  });

/** `it` for one such test in a file that also tests plain agents as they are. */
export const itOnLease = Object.assign((...args: any[]) => (it as any)(...onLease(args)), {
  each:
    (...cases: any[]) =>
    (...args: any[]) =>
      (it.each as any)(...cases)(...onLease(args)),
  for:
    (...cases: any[]) =>
    (...args: any[]) =>
      (it.for as any)(...cases)(...onLease(args)),
  runIf:
    (condition: unknown) =>
    (...args: any[]) =>
      (it.runIf as any)(condition)(...onLease(args)),
}) as unknown as Pick<typeof it, 'each' | 'for' | 'runIf'> & typeof it;
