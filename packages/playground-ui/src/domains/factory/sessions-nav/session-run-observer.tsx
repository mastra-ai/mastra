import { factoryKeys, useSessionActivityQuery } from '@mastra/react/hooks/factory';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { playDoneSound } from '../preferences/done-sound';
import { runningByFactory } from './session-run-state';

/** Rings the done sound and refreshes the session list when a run this tab watched in flight ends. */
export function SessionRunObserver({ factoryId }: { factoryId: string | undefined }) {
  const queryClient = useQueryClient();
  const { data } = useSessionActivityQuery(factoryId);

  useEffect(() => {
    if (!data || !factoryId) return;
    const running = new Set(data.runningSessionIds);
    const wasRunning = runningByFactory.get(factoryId) ?? running;
    runningByFactory.set(factoryId, running);
    if ([...wasRunning].every(sessionId => running.has(sessionId))) return;
    playDoneSound();
    void queryClient.invalidateQueries({ queryKey: factoryKeys.sessionRowsRoot(factoryId) });
  }, [data, queryClient, factoryId]);

  return null;
}
