import type { ReactNode } from 'react';
import { DatasetItemFields } from '../dataset-item-fields-compound';

const GROUND_TRUTH_PLACEHOLDER = '{ "text": "The answer you expect" }';

export interface AddItemInputStepProps {
  /** The dataset field, when the user picks the dataset. */
  picker?: ReactNode;
  input: string;
  groundTruth: string;
  onInputChange: (input: string) => void;
  onGroundTruthChange: (groundTruth: string) => void;
}

/** The first, required step: what the target receives and the answer expected back. */
export function AddItemInputStep({
  picker,
  input,
  groundTruth,
  onInputChange,
  onGroundTruthChange,
}: AddItemInputStepProps) {
  return (
    <div className="flex flex-col gap-6">
      {picker}

      <div className="grid items-start gap-5 sm:grid-cols-2">
        <DatasetItemFields.Input
          value={input}
          onChange={onInputChange}
          label="Input"
          description="What the target receives when this item runs. JSON or plain text."
          className="h-55"
        />
        <DatasetItemFields.GroundTruth
          value={groundTruth}
          onChange={onGroundTruthChange}
          label="Ground truth"
          description="The expected answer scorers compare against. JSON or plain text."
          placeholder={GROUND_TRUTH_PLACEHOLDER}
          className="h-55"
        />
      </div>
    </div>
  );
}
