import type { StoredAgentResponse } from '@mastra/client-js';
import { PromptBlockEditUsedBySection } from './prompt-block-edit-used-by-section';
import { Txt } from '@/ds/components/Txt';
import { useLinkComponent } from '@/lib/framework';

export interface PromptBlockEditUsedByProps {
  /** The agents whose instructions reference the block; see `agentsUsingPromptBlock`. */
  agents: Array<Pick<StoredAgentResponse, 'id' | 'name'>>;
}

/** The agents that use the prompt block, each opening its agent. */
export function PromptBlockEditUsedBy({ agents }: PromptBlockEditUsedByProps) {
  const { navigate, paths } = useLinkComponent();

  return (
    <PromptBlockEditUsedBySection>
      {agents.length === 0 ? (
        <Txt variant="caption" tone="muted">
          Not referenced by any agents yet.
        </Txt>
      ) : (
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
      )}
    </PromptBlockEditUsedBySection>
  );
}
