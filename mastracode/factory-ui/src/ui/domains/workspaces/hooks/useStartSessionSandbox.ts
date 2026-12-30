import { useMutation, useQueryClient } from '@tanstack/react-query';

import { useApiConfig } from '../../../../api/config';
import { startSessionSandbox } from '../services/user-sessions';
import { invalidateWorkspaceReads } from './useRetryWorkspaceRead';

/** Start a session's sandbox, then reload its files and changes from it. */
export function useStartSessionSandbox(workspacePath: string) {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['start-session-sandbox', workspacePath],
    mutationFn: () => startSessionSandbox(baseUrl, workspacePath),
    onSuccess: () => void invalidateWorkspaceReads(queryClient, workspacePath),
  });
}
