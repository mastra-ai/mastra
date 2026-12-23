import type { ReactNode } from 'react';
import type { AddItemField } from './build-add-item-payload';

export type WizardStep = 1 | 2 | 3;

/** Only steps whose fields don't describe themselves carry a description. */
export const STEPS: Record<WizardStep, { title: string; description?: ReactNode; optional?: boolean }> = {
  1: { title: 'Input and ground truth' },
  2: {
    title: 'Tool mocks',
    optional: true,
    description:
      'Return fixed results instead of running the real tools. When the target calls a tool listed here with the same args, it gets your output back. Leave empty to run tools for real.',
  },
  3: {
    title: 'Context and trajectory',
    optional: true,
    description:
      'Pass values to the run, or check the steps the target takes. Leave both off to add the item without them.',
  },
};

export const STEP_COUNT = Object.keys(STEPS).length;

/** The step that holds each field, to take the user back to a refused one. */
export const STEP_OF_FIELD: Record<AddItemField, WizardStep> = {
  input: 1,
  groundTruth: 1,
  metadata: 1,
  toolMocks: 2,
  requestContext: 3,
  expectedTrajectory: 3,
};

export const isAddItemField = (field: string): field is AddItemField => field in STEP_OF_FIELD;

/** How a step's header and fields come in. */
export const stepTransition = 'animate-in fade-in slide-in-from-bottom-2 duration-200 motion-reduce:animate-none';
