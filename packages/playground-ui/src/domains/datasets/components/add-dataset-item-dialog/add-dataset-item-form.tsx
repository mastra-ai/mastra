import { useState } from 'react';
import { useDatasetItemDraft } from '../../hooks/use-dataset-item-draft';
import { DatasetItemFields } from '../dataset-item-fields-compound';
import type { AddDatasetItemDialogProps, AddDatasetItemInitialValues } from './add-dataset-item-dialog-types';
import { AddItemContextStep } from './add-item-context-step';
import { AddItemInputStep } from './add-item-input-step';
import { AddItemStepProgress } from './add-item-step-progress';
import { AddItemToolMocksStep } from './add-item-tool-mocks-step';
import { AddItemWizardHeader } from './add-item-wizard-header';
import type { WizardStep } from './add-item-wizard-steps';
import { STEP_OF_FIELD, isAddItemField, stepTransition } from './add-item-wizard-steps';
import type { AddItemDraft, AddItemError } from './build-add-item-payload';
import { buildAddItemPayload } from './build-add-item-payload';
import { toTrajectoryStepRow } from './trajectory-types';
import { Button } from '@/ds/components/Button';
import { DialogAction, DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export type AddDatasetItemFormProps = Omit<AddDatasetItemDialogProps, 'open' | 'children'> & {
  onPendingChange: (isAdding: boolean) => void;
};

export function AddDatasetItemForm({
  onOpenChange,
  onAdd,
  target,
  picker,
  initialValues,
  source,
  onPendingChange,
}: AddDatasetItemFormProps) {
  const [step, setStep] = useState<WizardStep>(1);
  const { draft, update, edit, errors, refuse, showApiErrors } = useDatasetItemDraft<AddItemDraft>(() =>
    initialDraft(initialValues),
  );
  const adding = usePendingAction(onAdd, {
    onError: error => {
      const fieldErrors = showApiErrors(error);
      if (!fieldErrors) {
        toast.error(`Failed to add item: ${error instanceof Error ? error.message : 'Unknown error'}`);
        return;
      }
      if (isAddItemField(fieldErrors.field)) setStep(STEP_OF_FIELD[fieldErrors.field]);
    },
  });

  /** Shows why a field was refused, on the step that holds it. */
  const showError = (error: AddItemError) => {
    refuse(error);
    setStep(STEP_OF_FIELD[error.field]);
  };

  /** Checks what was entered so far, then moves on; the trajectory is checked once reached. */
  const advance = () => {
    const checked = buildAddItemPayload({ ...draft, trajectoryEnabled: false });
    if ('error' in checked) return showError(checked.error);
    setStep(step === 1 ? 2 : 3);
  };

  const handleSubmit = async () => {
    const payload = buildAddItemPayload(draft);
    if ('error' in payload) return showError(payload.error);

    onPendingChange(true);
    const added = await adding.run({ ...payload.params, ...(source ? { source } : {}) });
    onPendingChange(false);
    if (added) onOpenChange(false);
  };

  return (
    <>
      <AddItemWizardHeader step={step} />

      <DialogBody>
        <DatasetItemFields errors={errors}>
          {/* Every step stays mounted so what was entered survives going back and forth. */}
          <div hidden={step !== 1} className={stepTransition}>
            <AddItemInputStep
              picker={picker}
              input={draft.input}
              groundTruth={draft.groundTruth}
              onInputChange={edit('input')}
              onGroundTruthChange={edit('groundTruth')}
            />
          </div>
          <div hidden={step !== 2} className={stepTransition}>
            <AddItemToolMocksStep value={draft.toolMocks} onChange={edit('toolMocks')} />
          </div>
          <div hidden={step !== 3} className={stepTransition}>
            <AddItemContextStep
              draft={draft}
              onChange={update}
              requestContextSchema={target?.requestContextSchema}
              toolNames={target?.toolNames ?? []}
            />
          </div>
        </DatasetItemFields>
      </DialogBody>

      <DialogFooter>
        <AddItemStepProgress step={step} />
        {step === 1 ? (
          <DialogCancel>Cancel</DialogCancel>
        ) : (
          <Button variant="ghost" disabled={adding.isRunning} onClick={() => setStep(step === 3 ? 2 : 1)}>
            Back
          </Button>
        )}
        {step < 3 ? (
          <DialogAction disabled={!target} onConfirm={advance}>
            Next
          </DialogAction>
        ) : (
          <DialogAction onConfirm={() => void handleSubmit()}>Add item</DialogAction>
        )}
      </DialogFooter>
    </>
  );
}

const initialDraft = ({
  initialInput,
  initialGroundTruth,
  initialToolMocks,
  initialTrajectory,
}: AddDatasetItemInitialValues = {}): AddItemDraft => {
  const steps = initialTrajectory?.steps ?? [];
  return {
    input: initialInput ?? '{}',
    groundTruth: initialGroundTruth ?? '',
    toolMocks: initialToolMocks ?? '',
    requestContextEnabled: false,
    requestContext: '',
    trajectoryEnabled: steps.length > 0,
    ordering: initialTrajectory?.ordering ?? 'relaxed',
    trajectorySteps: steps.map(toTrajectoryStepRow),
  };
};
