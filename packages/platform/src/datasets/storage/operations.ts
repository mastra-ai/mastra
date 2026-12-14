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

/** Methods that resolve to nothing; the wire answers `null` for them. */
export const voidOperations: ReadonlySet<Operation> = new Set<Operation>([
  'deleteDataset',
  'deleteItem',
  'purgeItem',
  'batchDeleteItems',
  'deleteExperiment',
  'deleteExperimentResults',
]);
