import type { AddDatasetItemParams, DatasetRecord } from '@mastra/client-js';
import type { ReactNode } from 'react';
import type { TrajectoryExpectation } from './trajectory-types';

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
