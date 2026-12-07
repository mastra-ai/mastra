import type { StoredAgentResponse } from '@mastra/client-js';
import { Txt } from '@/ds/components/Txt';
import { useLinkComponent } from '@/lib/framework';

export interface PromptBlockUsedByProps {
  /** The agents whose instructions reference the block; see `agentsUsingPromptBlock`. */
  agents: Array<Pick<StoredAgentResponse, 'id' | 'name'>>;
}

/** The agents that use a prompt block, each opening its agent. */
export function PromptBlockUsedBy({ agents }: PromptBlockUsedByProps) {
  const { navigate, paths } = useLinkComponent();

  if (agents.length === 0) {
    return (
      <Txt variant="caption" tone="muted">
        Not referenced by any agents yet.
      </Txt>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {agents.map(agent => (
        <button
          key={agent.id}
          type="button"
          onClick={() => navigate(paths.agentLink(agent.id))}
          className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-fill-subtle"
        >
          <Txt variant="caption" tone="ink" truncate>
            {agent.name || agent.id}
          </Txt>
        </button>
      ))}
    </div>
  );
}
