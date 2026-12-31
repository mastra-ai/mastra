import { STEPS, stepTransition } from './add-item-wizard-steps';
import type { WizardStep } from './add-item-wizard-steps';
import { Badge } from '@/ds/components/Badge';
import { DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';

/** The title of the step, marked optional when it can be left empty. */
export function AddItemWizardHeader({ step }: { step: WizardStep }) {
  const { title, description, optional } = STEPS[step];

  return (
    <DialogHeader key={step} className={stepTransition}>
      <div className="flex min-w-0 items-center gap-2">
        <DialogTitle>{title}</DialogTitle>
        {optional && <Badge size="sm">Optional</Badge>}
      </div>
      {description && <DialogDescription>{description}</DialogDescription>}
    </DialogHeader>
  );
}
