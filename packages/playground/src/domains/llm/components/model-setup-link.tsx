import { ButtonLabel, buttonVariants } from '@mastra/playground-ui/components/Button';
import { cn } from '@mastra/playground-ui/utils/cn';
import { openModelSetupGuide } from '../model-setup';
import type { ModelSetupGuide } from '../model-setup';

/**
 * "How to set it up" after a model notice. It looks like a link but opens a dialog, so it's a native button, the way
 * the thinking level's reset is.
 */
export function ModelSetupLink({ guide }: { guide: ModelSetupGuide }) {
  return (
    <button
      type="button"
      onClick={() => openModelSetupGuide(guide)}
      className={cn(buttonVariants({ variant: 'link', size: 'sm' }), 'h-auto align-baseline text-caption')}
    >
      <ButtonLabel variant="link">How to set it up</ButtonLabel>
    </button>
  );
}
