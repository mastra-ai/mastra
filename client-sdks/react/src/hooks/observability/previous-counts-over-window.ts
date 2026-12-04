/** The time range an aggregate query (`[name, request]`) asked for, read back from its key. */
function requestTimeRange(queryKey: readonly unknown[]): unknown {
  const request = queryKey[1];
  if (typeof request !== 'object' || request === null || !('timeRange' in request)) return undefined;
  return request.timeRange;
}

/**
 * `placeholderData` for a histogram's aggregate query. The previous counts stay on screen while new ones load
 * only when they were counted over the same window (a filter changed): a new window has another axis, so its
 * chart waits for its own counts instead of drawing the old ones on it.
 */
export function previousCountsOverWindow(timeRange: unknown) {
  const window = JSON.stringify(timeRange);
  return <T>(previous: T | undefined, previousQuery: { queryKey: readonly unknown[] } | undefined): T | undefined =>
    previousQuery && JSON.stringify(requestTimeRange(previousQuery.queryKey)) === window ? previous : undefined;
}
