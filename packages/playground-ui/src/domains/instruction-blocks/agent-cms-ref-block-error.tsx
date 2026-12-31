import { RefBlockFrame } from './ref-block-frame';
import type { RefInstructionBlock } from './types';
import { Txt } from '@/ds/components/Txt';

export interface AgentCMSRefBlockErrorProps {
  block: RefInstructionBlock;
}

/** A reference to a shared prompt that failed to load. */
export function AgentCMSRefBlockError({ block }: AgentCMSRefBlockErrorProps) {
  return (
    <RefBlockFrame block={block}>
      <Txt variant="caption" tone="destructive">
        Couldn&apos;t load this prompt block.
      </Txt>
    </RefBlockFrame>
  );
}
