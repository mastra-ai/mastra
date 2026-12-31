import { isDatasetTargetType } from '../components/target-type-options';
import type { DatasetTargetType } from '../components/target-type-options';
import type { FilterBarItem } from '@/ds/components/FilterBar';

export const TARGET_TYPE_FIELD_ID = 'targetType';
export const TARGET_ID_FIELD_ID = 'targetId';

export const TARGET_TYPE_LABELS: Record<DatasetTargetType, string> = {
  agent: 'Agent',
  workflow: 'Workflow',
  scorer: 'Scorer',
  processor: 'Processor',
};

export interface TargetFilterValue {
  targetType: DatasetTargetType | '';
  targetId: string;
}

/** Flat filter bars keep one item per field, keyed by the field id, with a single `is` operator. */
export const filterBarItem = (fieldId: string, value: string, operatorId = 'is'): FilterBarItem => ({
  id: fieldId,
  fieldId,
  operatorId,
  value,
});

export const getFilterBarItemValue = (items: FilterBarItem[], fieldId: string): string => {
  const found = items.find(candidate => candidate.fieldId === fieldId);
  return typeof found?.value === 'string' ? found.value : '';
};

export const targetToItems = ({ targetType, targetId }: TargetFilterValue): FilterBarItem[] => {
  const items: FilterBarItem[] = [];
  if (targetType) items.push(filterBarItem(TARGET_TYPE_FIELD_ID, targetType));
  if (targetType && targetId) items.push(filterBarItem(TARGET_ID_FIELD_ID, targetId));
  return items;
};

export const targetFromItems = (items: FilterBarItem[]): TargetFilterValue => {
  const rawType = getFilterBarItemValue(items, TARGET_TYPE_FIELD_ID);
  const targetType = isDatasetTargetType(rawType) ? rawType : '';
  // A target id only makes sense within a type.
  return { targetType, targetId: targetType ? getFilterBarItemValue(items, TARGET_ID_FIELD_ID) : '' };
};
