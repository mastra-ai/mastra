import type { AddDatasetItemParams } from '@mastra/client-js';
import { parseJsonOrTextField, parseObjectField, parseToolMocksField } from '../../utils/item-fields';
import type { ItemFieldError, ItemJsonField } from '../../utils/item-fields';
import { isToolStepType } from './trajectory-types';
import type { ExpectedStep, TrajectoryOrdering, TrajectoryStepRow } from './trajectory-types';

export type AddItemField = ItemJsonField;

export type AddItemError = ItemFieldError;

export interface AddItemDraft {
  /** JSON is sent parsed; anything else is sent as plain text. */
  input: string;
  /** Like the input; blank sends nothing. */
  groundTruth: string;
  /** Raw JSON: an ordered array of mocks, sent as written so every mock the runtime supports can be declared. */
  toolMocks: string;
  requestContextEnabled: boolean;
  /** Raw JSON object of values passed to the target. */
  requestContext: string;
  trajectoryEnabled: boolean;
  ordering: TrajectoryOrdering;
  trajectorySteps: TrajectoryStepRow[];
}

export type AddItemParams = Omit<AddDatasetItemParams, 'datasetId'>;

function toExpectedStep(row: TrajectoryStepRow, index: number): { step: ExpectedStep } | { message: string } {
  const label = `Step ${index + 1}`;
  const name = row.name.trim();
  if (!name) return { message: `${label} needs a name` };

  // Only tool steps have expected args; any other type parses blank and sends none.
  const toolArgs = parseObjectField('expectedTrajectory', isToolStepType(row.stepType) ? row.toolArgs : '', label);
  if ('error' in toolArgs) return { message: `The expected args of ${label.toLowerCase()} must be a JSON object` };
  const args = toolArgs.value ? { toolArgs: toolArgs.value } : {};

  // A prefilled row keeps its recorded details; the editor's name and args replace the recorded ones.
  const { recorded } = row;
  if (recorded?.stepType === 'tool_call' || recorded?.stepType === 'mcp_tool_call') {
    const { toolArgs: _recordedArgs, ...details } = recorded;
    return { step: { ...details, name, ...args } };
  }
  if (recorded) return { step: { ...recorded, name } };

  if (row.stepType === 'generic') return { step: { name } };
  if (!isToolStepType(row.stepType)) return { step: { name, stepType: row.stepType } };
  return { step: { name, stepType: row.stepType, ...args } };
}

/** The request body for the dialog, or the first error with the field that owns it. Options that are off are left out. */
export function buildAddItemPayload(draft: AddItemDraft): { params: AddItemParams } | { error: AddItemError } {
  const input = parseJsonOrTextField('input', draft.input, 'Input', { required: true });
  if ('error' in input) return input;
  const params: AddItemParams = { input: input.value };

  const groundTruth = parseJsonOrTextField('groundTruth', draft.groundTruth, 'Ground truth');
  if ('error' in groundTruth) return groundTruth;
  if (groundTruth.value !== undefined) params.groundTruth = groundTruth.value;

  const toolMocks = parseToolMocksField(draft.toolMocks);
  if ('error' in toolMocks) return toolMocks;
  if (toolMocks.value?.length) params.toolMocks = toolMocks.value;

  if (draft.requestContextEnabled) {
    const requestContext = parseObjectField('requestContext', draft.requestContext, 'Request context');
    if ('error' in requestContext) return requestContext;
    if (requestContext.value) params.requestContext = requestContext.value;
  }

  if (draft.trajectoryEnabled && draft.trajectorySteps.length > 0) {
    const steps: ExpectedStep[] = [];
    for (const [index, row] of draft.trajectorySteps.entries()) {
      const result = toExpectedStep(row, index);
      if ('message' in result) return { error: { field: 'expectedTrajectory', message: result.message } };
      steps.push(result.step);
    }
    params.expectedTrajectory = { ordering: draft.ordering, steps };
  }

  return { params };
}
