import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { factoryKeys } from './keys';
import { runningByFactory } from './session-run-state';
import { useSessionActivityQuery } from './use-board-activity';

/**
 * Watches a factory's running sessions. When a run this tab saw in flight ends, it refreshes the session list and
 * calls `onRunFinished` (a host rings its done sound there). Pass no factory to stop watching.
 */
export function useSessionRunObserver(
  factoryProjectId: string | undefined,
  { onRunFinished }: { onRunFinished?: () => void } = {},
): void {
  const queryClient = useQueryClient();
  const { data } = useSessionActivityQuery(factoryProjectId);

  useEffect(() => {
    if (!data || !factoryProjectId) return;
    const running = new Set(data.runningSessionIds);
    const wasRunning = runningByFactory.get(factoryProjectId) ?? running;
    runningByFactory.set(factoryProjectId, running);
    if ([...wasRunning].every(sessionId => running.has(sessionId))) return;
    onRunFinished?.();
    void queryClient.invalidateQueries({ queryKey: factoryKeys.sessionRowsRoot(factoryProjectId) });
  }, [data, queryClient, factoryProjectId, onRunFinished]);
}
