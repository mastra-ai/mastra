import { RefBlockFrame } from './ref-block-frame';
import type { AgentCMSRefBlockFrameProps } from './ref-block-slot-props';
import { Txt } from '@/ds/components/Txt';

/** A reference to a shared prompt that failed to load. */
export function AgentCMSRefBlockError(frame: AgentCMSRefBlockFrameProps) {
  return (
    <RefBlockFrame {...frame}>
      <Txt variant="caption" tone="destructive">
        Couldn&apos;t load this prompt block.
      </Txt>
    </RefBlockFrame>
  );
}
