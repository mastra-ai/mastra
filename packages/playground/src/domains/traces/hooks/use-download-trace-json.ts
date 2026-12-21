import { downloadJson } from '@mastra/playground-ui/utils/file';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useFetchTraceSpans } from '@mastra/react/hooks/traces';
import { useState } from 'react';

/**
 * Downloads a trace as `trace-<id>.json`, through the Mastra client. `download` resolves once the download
 * settled, a failure being reported by its toast, so a button can wait for it.
 */
export function useDownloadTraceJson() {
  const fetchTraceSpans = useFetchTraceSpans();
  const [isPending, setIsPending] = useState(false);

  const download = async (traceId: string): Promise<void> => {
    if (isPending) return;
    setIsPending(true);

    const task = fetchTraceSpans(traceId)
      .then(trace => downloadJson(`trace-${traceId}.json`, trace))
      .finally(() => setIsPending(false));

    toast.promise({
      myPromise: task,
      loadingMessage: 'Preparing trace download…',
      successMessage: 'Trace downloaded',
      errorMessage: 'Failed to download trace',
    });

    try {
      await task;
    } catch {
      // Reported by the toast.
    }
  };

  return { download, isPending };
}
