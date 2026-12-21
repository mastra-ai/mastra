import { useChatRuntime } from '../../context/useChatRuntime';
import type { OMWorkByBudget } from '../../services/om';

import { omWork } from '../../services/om';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import { Shimmer } from '@/ds/components/Shimmer';
import { Icon } from '@/ds/icons/Icon';

const MemoryGlyph = agentGlyph('memory');

function holdingLabel({ messages, observations }: OMWorkByBudget): string | undefined {
  if (messages === 'blocking') return 'saving memory';
  if (observations === 'blocking') return 'consolidating memory';
  return undefined;
}

export function RuntimeActivity() {
  const runtime = useChatRuntime();
  const label = holdingLabel(omWork(runtime));

  return (
    <>
      {label && (
        <span className="inline-flex items-center gap-1">
          <Icon size="xs" tone="faint">
            <MemoryGlyph />
          </Icon>
          <Shimmer>{label}</Shimmer>
        </span>
      )}
      {runtime.tokensPerSec > 0 && <span>{runtime.tokensPerSec} tok/s</span>}
    </>
  );
}
