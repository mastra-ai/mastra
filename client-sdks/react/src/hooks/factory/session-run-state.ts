// Module scope, not a ref: the host that watches runs can remount, and a run that ended while it was away still counts.
export const runningByFactory = new Map<string, ReadonlySet<string>>();

export function resetSessionRunObserverForTests(): void {
  runningByFactory.clear();
}
