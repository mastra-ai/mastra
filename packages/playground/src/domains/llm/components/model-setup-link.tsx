import { buttonVariants } from '@mastra/playground-ui/components/Button';
import { cn } from '@mastra/playground-ui/utils/cn';
import { openModelSetupGuide } from '../model-setup';
import type { ModelSetupGuide } from '../model-setup';

/**
 * "How to set it up?" after a model notice, underlined so it reads as a link inside the warning. It opens a dialog, so
 * it's a native button, the way the thinking level's reset is.
 */
export function ModelSetupLink({ guide }: { guide: ModelSetupGuide }) {
  return (
    <button
      type="button"
      onClick={() => openModelSetupGuide(guide)}
      className={cn(
        buttonVariants({ variant: 'link', size: 'sm' }),
        'h-auto align-baseline text-caption underline decoration-current/50 underline-offset-2',
      )}
    >
      How to set it up?
    </button>
  );
}
