import { Txt } from '@/ds/components/Txt';
import { IconBrain } from '@/ds/icons/central/IconBrain';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { cn } from '@/utils/cn';

/** Observational memory is off for the agent: explains what it does and links to the docs. */
export function ObservationalMemoryDisabled() {
  return (
    <div className="p-4">
      <div className="mb-3 flex items-center gap-2">
        <IconBrain tone="muted" className="size-icon-md" />
        <Txt as="h3" variant="subheading" tone="ink">
          Observational Memory
        </Txt>
      </div>
      <div className={cn(raisedSurfaceStyle, 'rounded-lg p-4')}>
        <Txt tone="muted" className="mb-3">
          Observational Memory is not enabled for this agent. Enable it to automatically extract and maintain
          observations from conversations.
        </Txt>
        <a
          href="https://mastra.ai/en/docs/memory/observational-memory"
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            'inline-flex items-center gap-2 text-info-indicator hover:underline',
            controlStateColorTransition,
          )}
        >
          <Txt as="span" variant="body" className="block">
            Learn about Observational Memory
          </Txt>
          <IconSquareArrowTopRight className="size-icon-xs" />
        </a>
      </div>
    </div>
  );
}
