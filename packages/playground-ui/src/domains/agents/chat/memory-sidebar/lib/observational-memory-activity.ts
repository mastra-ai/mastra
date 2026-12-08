import type { GetMemoryStatusResponse } from '@mastra/client-js';

type ObservationalMemoryStatus = NonNullable<GetMemoryStatusResponse['observationalMemory']>;

export interface ObservationalMemoryActivity {
  isObserving: boolean;
  isReflecting: boolean;
}

/** A run that crashed can leave the server reporting work that stopped long ago. */
const STALE_STATUS_MS = 2 * 60 * 1000;

const isFresh = (status: ObservationalMemoryStatus | undefined, now: number) =>
  status?.lastObservedAt !== undefined && now - new Date(status.lastObservedAt).getTime() <= STALE_STATUS_MS;

/**
 * What observational memory is doing right now. Signals streamed during a run win; otherwise a server
 * status is trusted only while it is fresh.
 */
export function getObservationalMemoryActivity({
  status,
  stream,
  now,
}: {
  status: ObservationalMemoryStatus | undefined;
  stream: ObservationalMemoryActivity;
  now: number;
}): ObservationalMemoryActivity {
  if (stream.isObserving || stream.isReflecting) return stream;
  if (!isFresh(status, now)) return { isObserving: false, isReflecting: false };
  return { isObserving: Boolean(status?.isObserving), isReflecting: Boolean(status?.isReflecting) };
}
