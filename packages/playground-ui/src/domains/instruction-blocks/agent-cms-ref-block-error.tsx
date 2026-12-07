import { RefBlockFrame } from './ref-block-frame';
import { Txt } from '@/ds/components/Txt';

/** A reference to a shared prompt that failed to load. */
export function AgentCMSRefBlockError() {
  return (
    <RefBlockFrame>
      <Txt variant="caption" tone="destructive">
        Couldn&apos;t load this prompt block.
      </Txt>
    </RefBlockFrame>
  );
}
