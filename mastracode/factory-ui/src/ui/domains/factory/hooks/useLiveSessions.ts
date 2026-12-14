import { useQueries } from '@tanstack/react-query';

import { useApiConfig } from '../../../../api/config';
import { sessionUnavailableError, userSessionQueryOptions } from '../../../../hooks/useWorkspaces';

/** The sessions out of `sessionIds` the viewer can still open: a related card links to its session only then. */
export function useLiveSessions(sessionIds: readonly string[]): readonly string[] {
  const { baseUrl } = useApiConfig();
  return useQueries({
    queries: sessionIds.map(sessionId => userSessionQueryOptions(baseUrl, sessionId)),
    combine: results =>
      sessionIds.filter((_, index) => {
        const result = results[index];
        return result?.data !== undefined && !sessionUnavailableError(result);
      }),
  });
}
