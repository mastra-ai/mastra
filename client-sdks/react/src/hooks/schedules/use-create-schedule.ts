import type { CreateScheduleInput, ScheduleResponse } from '@mastra/client-js';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraMutationOptions } from '../shared/query-options';

/** Creates a schedule, then refreshes every schedules list. */
export const useCreateSchedule = ({
  queryOptions,
}: { queryOptions?: MastraMutationOptions<ScheduleResponse, CreateScheduleInput> } = {}) => {
  const client = useMastraClient();
  const queryClient = useQueryClient();

  return useMutation<ScheduleResponse, Error, CreateScheduleInput>({
    mutationFn: input => client.createSchedule(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['schedules'] });
    },
    ...queryOptions,
  });
};
