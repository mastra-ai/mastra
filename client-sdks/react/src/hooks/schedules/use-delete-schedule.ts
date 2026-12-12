import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraMutationOptions } from '../shared/query-options';

/** Deletes a schedule by id, then refreshes every schedules list. */
export const useDeleteSchedule = ({ queryOptions }: { queryOptions?: MastraMutationOptions<unknown, string> } = {}) => {
  const client = useMastraClient();
  const queryClient = useQueryClient();

  return useMutation<unknown, Error, string>({
    mutationFn: scheduleId => client.deleteSchedule(scheduleId),
    onSuccess: (_, scheduleId) => {
      queryClient.removeQueries({ queryKey: ['schedule', scheduleId] });
      void queryClient.invalidateQueries({ queryKey: ['schedules'] });
    },
    ...queryOptions,
  });
};
