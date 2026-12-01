import { useChatRuntime } from '../../context/useChatRuntime';
import type { OMWorkByBudget } from '../../services/om';

import { omWork } from '../../services/om';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import { ProgressStatus } from '@/ds/components/ProgressStatus';

const MemoryGlyph = agentGlyph('memory');

const statusItem = 'inline-flex items-center gap-1 text-muted-foreground [&_svg]:text-subtle-foreground';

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
        <ProgressStatus appearance="inline" messages={label} icon={<MemoryGlyph size={13} />} className={statusItem} />
      )}
      {runtime.tokensPerSec > 0 && <span className={statusItem}>{runtime.tokensPerSec} tok/s</span>}
    </>
  );
}
