import type {
  AgentThreadObjectiveParams,
  AgentThreadObjectiveResponse,
  SetAgentThreadObjectiveParams,
  UpdateAgentThreadObjectiveParams,
} from '@mastra/client-js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';

export const agentObjectiveQueryKey = (agentId: string, { threadId, resourceId }: AgentThreadObjectiveParams) => [
  'agent-objective',
  agentId,
  threadId,
  resourceId,
];

type Thread = { agentId: string; threadId?: string; resourceId?: string };

/** Reads the goal of a memory thread; disabled until a thread id exists. */
export const useAgentObjective = ({ agentId, threadId, resourceId }: Thread) => {
  const client = useMastraClient();
  return useQuery({
    queryKey: agentObjectiveQueryKey(agentId, { threadId: threadId ?? '', resourceId }),
    queryFn: () => client.getAgent(agentId).getObjective({ threadId: threadId ?? '', resourceId }),
    enabled: Boolean(threadId),
  });
};

/** Set, update and clear a thread goal; each writes the returned goal into the read cache. */
export const useAgentObjectiveActions = ({ agentId, threadId, resourceId }: Thread) => {
  const client = useMastraClient();
  const queryClient = useQueryClient();
  const thread = { threadId: threadId ?? '', resourceId };
  const onSuccess = (data: AgentThreadObjectiveResponse) =>
    queryClient.setQueryData(agentObjectiveQueryKey(agentId, thread), data);

  const set = useMutation({
    mutationFn: (body: Omit<SetAgentThreadObjectiveParams, keyof AgentThreadObjectiveParams>) =>
      client.getAgent(agentId).setObjective({ ...thread, ...body }),
    onSuccess,
  });
  const update = useMutation({
    mutationFn: (body: Omit<UpdateAgentThreadObjectiveParams, keyof AgentThreadObjectiveParams>) =>
      client.getAgent(agentId).updateObjective({ ...thread, ...body }),
    onSuccess,
  });
  const clear = useMutation({
    mutationFn: () => client.getAgent(agentId).clearObjective(thread),
    onSuccess,
  });
  return { set, update, clear };
};
