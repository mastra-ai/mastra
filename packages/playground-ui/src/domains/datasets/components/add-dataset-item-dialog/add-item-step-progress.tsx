import { STEPS, STEP_COUNT } from './add-item-wizard-steps';
import type { WizardStep } from './add-item-wizard-steps';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

/** How far the user is through the steps. */
export function AddItemStepProgress({ step }: { step: WizardStep }) {
  return (
    <div className="mr-auto flex items-center gap-2">
      <ol className="flex gap-1" aria-label={`Step ${step} of ${STEP_COUNT}`}>
        {Object.keys(STEPS).map((key, index) => (
          <li
            key={key}
            aria-current={index + 1 === step ? 'step' : undefined}
            className={cn('h-1 w-6 rounded-full transition-colors', index < step ? 'bg-success-indicator' : 'bg-fill')}
          />
        ))}
      </ol>
      <Txt as="span" variant="caption" tone="muted" aria-hidden="true">
        Step {step} of {STEP_COUNT}
      </Txt>
    </div>
  );
}
