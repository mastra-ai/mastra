import type { DatasetItem, DatasetItemRow } from '@mastra/core/storage';
import type { Operation } from './operations';

// Dates travel as `{ "__date": iso }`. The Platform decodes markers only for these top-level argument
// fields, so every other Date (including Dates nested in user JSON) is sent through `toJSON`, as a
// local SQL store would store it.
const ARG_DATE_KEYS = new Set(['startedAt', 'completedAt']);

export function encodeArgs(args: unknown[]): string {
  return JSON.stringify({
    args: args.map(arg => {
      if (!isRecord(arg)) return arg;
      let copy: Record<string, unknown> | undefined;
      for (const key of ARG_DATE_KEYS) {
        const value = arg[key];
        if (value instanceof Date) {
          copy ??= { ...arg };
          copy[key] = { __date: value.toISOString() };
        }
      }
      return copy ?? arg;
    }),
  });
}

// Results are revived on record fields only, never inside user JSON: a user value that looks like a
// marker stays as written.
const RECORD_DATE_KEYS = ['createdAt', 'updatedAt', 'startedAt', 'completedAt'] as const;
const LIST_KEYS = ['datasets', 'items', 'versions', 'experiments', 'results'] as const;

// Stores return every item field as an own key, some `undefined`. JSON drops those keys, so they're put back.
const DATASET_ITEM_KEYS = [
  'id',
  'datasetId',
  'datasetVersion',
  'externalId',
  'organizationId',
  'projectId',
  'input',
  'groundTruth',
  'expectedTrajectory',
  'toolMocks',
  'unmockedToolPolicy',
  'scorerIds',
  'requestContext',
  'metadata',
  'source',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof DatasetItem)[];
const DATASET_ITEM_ROW_KEYS = [
  ...DATASET_ITEM_KEYS,
  'validTo',
  'isDeleted',
] as const satisfies readonly (keyof DatasetItemRow)[];

// Fails to compile when core adds an item field that isn't listed above.
const itemKeysAreComplete: [
  Exclude<keyof DatasetItem, (typeof DATASET_ITEM_KEYS)[number]>,
  Exclude<keyof DatasetItemRow, (typeof DATASET_ITEM_ROW_KEYS)[number]>,
] extends [never, never]
  ? true
  : never = true;
void itemKeysAreComplete;

const ITEM_RESULTS: Partial<Record<Operation, 'item' | 'items' | 'rows' | 'page'>> = {
  addItem: 'item',
  updateItem: 'item',
  getItemById: 'item',
  getItemsByVersion: 'items',
  batchInsertItems: 'items',
  getItemHistory: 'rows',
  listItems: 'page',
};

export function reviveResult(operation: Operation, value: unknown): unknown {
  const result = reviveRecords(value);
  const shape = ITEM_RESULTS[operation];
  if (!shape) return result;
  const keys = shape === 'rows' ? DATASET_ITEM_ROW_KEYS : DATASET_ITEM_KEYS;
  if (shape === 'item') restoreKeys(result, keys);
  else if (shape === 'page') (isRecord(result) ? asArray(result.items) : []).forEach(item => restoreKeys(item, keys));
  else asArray(result).forEach(item => restoreKeys(item, keys));
  return result;
}

function reviveRecords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reviveRecord);
  if (!isRecord(value)) return value;
  reviveRecord(value);
  for (const key of LIST_KEYS) {
    const list = value[key];
    if (Array.isArray(list)) list.forEach(reviveRecord);
  }
  return value;
}

function reviveRecord(value: unknown): unknown {
  if (!isRecord(value)) return value;
  for (const key of RECORD_DATE_KEYS) {
    const marker = value[key];
    if (isRecord(marker) && typeof marker.__date === 'string' && Object.keys(marker).length === 1) {
      value[key] = new Date(marker.__date);
    }
  }
  return value;
}

function restoreKeys(value: unknown, keys: readonly string[]) {
  if (!isRecord(value)) return;
  for (const key of keys) if (!(key in value)) value[key] = undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
