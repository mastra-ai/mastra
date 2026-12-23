/**
 * The run the side panel shows: the one opened from the URL, else the one started on this page. The run context
 * holds an empty id until a run starts.
 */
export function openRunId({ urlRunId, liveRunId }: { urlRunId?: string; liveRunId: string }): string | undefined {
  if (urlRunId) return urlRunId;
  if (liveRunId) return liveRunId;
  return undefined;
}
