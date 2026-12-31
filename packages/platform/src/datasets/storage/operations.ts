import type { DatasetsStorage, ExperimentsStorage, StorageDomain } from '@mastra/core/storage';

// Every public storage method is forwarded as one Platform operation, `<domain>.<method>`.

export const datasetsOperations = [
  'getDatasetById',
  'listDatasets',
  'listItems',
  'getItemById',
  'getItemsByVersion',
  'getItemHistory',
  'listDatasetVersions',
  'createDataset',
  'updateDataset',
  'deleteDataset',
  'addItem',
  'updateItem',
  'deleteItem',
  'purgeItem',
  'batchInsertItems',
  'batchDeleteItems',
  'createDatasetVersion',
] as const satisfies readonly (keyof DatasetsStorage)[];

export const experimentsOperations = [
  'getExperimentById',
  'listExperiments',
  'getExperimentResultById',
  'listExperimentResults',
  'getReviewSummary',
  'createExperiment',
  'updateExperiment',
  'deleteExperiment',
  'addExperimentResult',
  'upsertExperimentResult',
  'updateExperimentResult',
  'deleteExperimentResults',
] as const satisfies readonly (keyof ExperimentsStorage)[];

export type DatasetsOperation = (typeof datasetsOperations)[number];
export type ExperimentsOperation = (typeof experimentsOperations)[number];
export type Operation = DatasetsOperation | ExperimentsOperation;
export type StorageDomainName = 'datasets' | 'experiments';

// Fails to compile when a public domain method is neither forwarded nor inherited from StorageDomain.
type Unforwarded<S, Ops extends string> = Exclude<keyof S, keyof StorageDomain | Ops>;
const operationsAreExhaustive: [
  Unforwarded<DatasetsStorage, DatasetsOperation>,
  Unforwarded<ExperimentsStorage, ExperimentsOperation>,
] extends [never, never]
  ? true
  : never = true;
void operationsAreExhaustive;

/**
 * How safe an operation is to send twice.
 * - `read`: never changes state.
 * - `idempotent`: repeating it leaves the same state, so it may be retried after an unknown outcome.
 * - `write`: repeating it can duplicate rows or versions, so it is retried only when it certainly didn't run.
 */
export type OperationKind = 'read' | 'idempotent' | 'write';

type Input = Record<string, unknown> | undefined;

const hasExternalId = (item: unknown) =>
  typeof (item as { externalId?: unknown } | undefined)?.externalId === 'string' &&
  (item as { externalId: string }).externalId !== '';

// Core resolves a re-sent externalId with the originally accepted payload to the existing item, without a new
// version (`DatasetItemPayload.externalId`), so such inserts are safe to repeat.
const OPERATION_KINDS: Record<Operation, OperationKind | ((input: Input) => OperationKind)> = {
  getDatasetById: 'read',
  listDatasets: 'read',
  listItems: 'read',
  getItemById: 'read',
  getItemsByVersion: 'read',
  getItemHistory: 'read',
  listDatasetVersions: 'read',
  getExperimentById: 'read',
  listExperiments: 'read',
  getExperimentResultById: 'read',
  listExperimentResults: 'read',
  getReviewSummary: 'read',
  updateDataset: 'idempotent',
  deleteDataset: 'idempotent',
  purgeItem: 'idempotent',
  updateExperiment: 'idempotent',
  deleteExperiment: 'idempotent',
  upsertExperimentResult: 'idempotent',
  updateExperimentResult: 'idempotent',
  deleteExperimentResults: 'idempotent',
  // An existing dataset with the same id and compatible fields is returned as is.
  createDataset: input => (typeof input?.id === 'string' && input.id !== '' ? 'idempotent' : 'write'),
  addItem: input => (hasExternalId(input) ? 'idempotent' : 'write'),
  batchInsertItems: input => {
    const items = input?.items;
    return Array.isArray(items) && items.length > 0 && items.every(hasExternalId) ? 'idempotent' : 'write';
  },
  updateItem: 'write',
  deleteItem: 'write',
  batchDeleteItems: 'write',
  createDatasetVersion: 'write',
  createExperiment: 'write',
  addExperimentResult: 'write',
};

export function operationKind(operation: Operation, args: unknown[]): OperationKind {
  const kind = OPERATION_KINDS[operation];
  return typeof kind === 'function' ? kind(args[0] as Input) : kind;
}

/**
 * What a successful answer must hold. Anything else (a `null` where a record is due, a record where a list
 * is due, a list of items that doesn't hold one item per item sent) doesn't say whether a write ran, so
 * it's treated like an unreadable answer.
 */
export type ResultShape = 'void' | 'nullable' | 'record' | 'array' | 'items';

const RESULT_SHAPES: Record<Operation, ResultShape> = {
  getDatasetById: 'nullable',
  getItemById: 'nullable',
  getExperimentById: 'nullable',
  getExperimentResultById: 'nullable',
  getItemsByVersion: 'items',
  getItemHistory: 'items',
  batchInsertItems: 'items',
  getReviewSummary: 'array',
  deleteDataset: 'void',
  deleteItem: 'void',
  purgeItem: 'void',
  batchDeleteItems: 'void',
  deleteExperiment: 'void',
  deleteExperimentResults: 'void',
  listDatasets: 'record',
  listItems: 'record',
  listDatasetVersions: 'record',
  listExperiments: 'record',
  listExperimentResults: 'record',
  createDataset: 'record',
  updateDataset: 'record',
  addItem: 'record',
  updateItem: 'record',
  createDatasetVersion: 'record',
  createExperiment: 'record',
  updateExperiment: 'record',
  addExperimentResult: 'record',
  upsertExperimentResult: 'record',
  updateExperimentResult: 'record',
};

const isRecordValue = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isItem = (value: unknown) => isRecordValue(value) && typeof (value as { id?: unknown }).id === 'string';

/** Whether `result` is a usable answer to `operation` called with `args` (as sent). */
export function resultMatches(operation: Operation, result: unknown, args: unknown[]): boolean {
  switch (RESULT_SHAPES[operation]) {
    case 'void':
      return true;
    case 'nullable':
      return result === null || isRecordValue(result);
    case 'record':
      return isRecordValue(result);
    case 'array':
      return Array.isArray(result);
    case 'items': {
      if (!Array.isArray(result) || !result.every(isItem)) return false;
      if (operation !== 'batchInsertItems') return true;
      // Core answers one item per item sent, in order, including items resolved to an existing externalId.
      const sent = (args[0] as { items?: unknown } | undefined)?.items;
      return Array.isArray(sent) && result.length === sent.length;
    }
  }
}

/** Methods that resolve to nothing; the wire answers `null` for them. */
export const voidOperations: ReadonlySet<Operation> = new Set(
  (Object.keys(RESULT_SHAPES) as Operation[]).filter(op => RESULT_SHAPES[op] === 'void'),
);
