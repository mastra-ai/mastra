import { Txt } from '@/ds/components/Txt';

/** The agents that use a prompt block, when they failed to load. */
export function PromptBlockUsedByError() {
  return (
    <Txt variant="caption" tone="destructive">
      Couldn&apos;t load the agents that use this block.
    </Txt>
  );
}
