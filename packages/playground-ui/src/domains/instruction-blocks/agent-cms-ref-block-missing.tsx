import { RefBlockFrame } from './ref-block-frame';
import type { AgentCMSRefBlockFrameProps } from './ref-block-slot-props';
import { Txt } from '@/ds/components/Txt';

/** A reference to a shared prompt that no longer exists. */
export function AgentCMSRefBlockMissing(frame: AgentCMSRefBlockFrameProps) {
  return (
    <RefBlockFrame {...frame}>
      <Txt variant="caption" tone="warning">
        Prompt block not found (ID: {frame.block.promptBlockId})
      </Txt>
    </RefBlockFrame>
  );
}
