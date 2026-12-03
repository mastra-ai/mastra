import type { AddDatasetItemParams, DatasetRecord } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useDatasetItemDraft } from '../../hooks/use-dataset-item-draft';
import { DatasetItemFields } from '../dataset-item-fields-compound';
import { AddDatasetItemPendingContext } from './add-dataset-item-pending';
import { AddItemContextStep } from './add-item-context-step';
import { AddItemInputStep } from './add-item-input-step';
import { AddItemStepProgress } from './add-item-step-progress';
import { AddItemToolMocksStep } from './add-item-tool-mocks-step';
import { AddItemWizardHeader } from './add-item-wizard-header';
import { STEP_OF_FIELD, isAddItemField, stepTransition } from './add-item-wizard-steps';
import type { WizardStep } from './add-item-wizard-steps';
import { buildAddItemPayload } from './build-add-item-payload';
import type { AddItemDraft, AddItemError } from './build-add-item-payload';
import { toTrajectoryStepRow } from './trajectory-types';
import type { TrajectoryExpectation } from './trajectory-types';
import { Button } from '@/ds/components/Button';
import { Dialog, DialogAction, DialogBody, DialogCancel, DialogContent, DialogFooter } from '@/ds/components/Dialog';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

/** What the dialog prefills: JSON or plain text in the editors, steps in the trajectory editor. */
export interface AddDatasetItemInitialValues {
  initialInput?: string;
  initialGroundTruth?: string;
  /** Raw JSON array prefilled in the tool mocks editor. */
  initialToolMocks?: string;
  /** Steps prefilled in the trajectory editor; switches the expected trajectory on. */
  initialTrajectory?: TrajectoryExpectation;
}

/** The dataset the item goes to, as the host loaded it. */
export interface AddDatasetItemTarget {
  /** Its request context schema: its keys prefill the request context editor's placeholder. */
  requestContextSchema?: DatasetRecord['requestContextSchema'];
  /** The tools of the agents it targets, offered as trajectory steps (e.g. Studio's `useTargetAgentTools`). */
  toolNames: string[];
}

export interface AddDatasetItemDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Adds the item to the target dataset; the dialog closes once it resolves. A rejection carrying field
   * errors takes the user back to the step of the faulty field.
   */
  onAdd: (params: Omit<AddDatasetItemParams, 'datasetId'>) => Promise<void>;
  /** The dataset the item goes to. Leave it out until the user picks one in `picker`: the dialog won't move on. */
  target?: AddDatasetItemTarget;
  /** Shown first when the user picks the dataset: `AddDatasetItemDialog.DatasetPicker` or its skeleton. */
  picker?: ReactNode;
  initialValues?: AddDatasetItemInitialValues;
  /** Where the item comes from; sent as is. */
  source?: AddDatasetItemParams['source'];
  /** A dialog nested in this one (e.g. the host's create-dataset dialog), kept in its focus scope. */
  children?: ReactNode;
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

/**
 * Add an item to a dataset in three steps: the input and its expected answer, tool mocks, then the request
 * context and expected trajectory. Only the first step is required; the others can be left empty.
 */
export function AddDatasetItemDialogRoot({ open, onOpenChange, children, ...props }: AddDatasetItemDialogProps) {
  const [isAdding, setIsAdding] = useState(false);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={isAdding}>
      <DialogContent size="xl">
        <AddDatasetItemPendingContext.Provider value={isAdding}>
          {/* The form unmounts on close, so every open starts fresh from the initial values. */}
          <AddDatasetItemForm {...props} onOpenChange={onOpenChange} onPendingChange={setIsAdding} />
        </AddDatasetItemPendingContext.Provider>
        {/* Rendered inside the dialog so a nested dialog stays in its focus scope instead of dismissing it. */}
        {children}
      </DialogContent>
    </Dialog>
  );
}

type AddDatasetItemFormProps = Omit<AddDatasetItemDialogProps, 'open' | 'children'> & {
  onPendingChange: (isAdding: boolean) => void;
};

function AddDatasetItemForm({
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
