// Module scope, not a ref: the observer remounts as the sidebar comes and goes, and a run that ended while it was away still rings.
export const runningByFactory = new Map<string, ReadonlySet<string>>();

export function resetSessionRunObserverForTests(): void {
  runningByFactory.clear();
}
