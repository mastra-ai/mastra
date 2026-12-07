import { useAgentCMSRefBlockContext } from './agent-cms-ref-block-context';
import { RefBlockFrame } from './ref-block-frame';
import { Txt } from '@/ds/components/Txt';

/** A reference to a shared prompt that no longer exists. */
export function AgentCMSRefBlockMissing() {
  const { block } = useAgentCMSRefBlockContext();

  return (
    <RefBlockFrame>
      <Txt variant="caption" tone="warning">
        Prompt block not found (ID: {block.promptBlockId})
      </Txt>
    </RefBlockFrame>
  );
}
