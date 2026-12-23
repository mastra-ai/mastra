import type { ExperimentsFilters } from '@mastra/playground-ui/domains/experiments';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  TARGET_ID_PARAM,
  TARGET_TYPE_PARAM,
  useTargetFilterParams,
} from '@/domains/shared/hooks/use-target-filter-params';

const DATASET_PARAM = 'dataset';

/**
 * The experiments page filters: the text and status filters live in memory, the dataset and the target in the
 * URL (`?dataset=`, `?targetType=`, `?targetId=`) so a link reproduces them.
 */
export function useExperimentsFilters() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const { targetType, targetId } = useTargetFilterParams();
  const datasetFilter = searchParams.get(DATASET_PARAM) ?? 'all';

  const filters: ExperimentsFilters = { search, statusFilter, datasetFilter, targetType, targetId };

  const onFiltersChange = (next: ExperimentsFilters) => {
    setSearch(next.search);
    setStatusFilter(next.statusFilter);
    // One URL update: consecutive functional setSearchParams calls would overwrite each other.
    setSearchParams(
      prev => {
        const params = new URLSearchParams(prev);
        const setOrDelete = (key: string, value: string) => {
          if (value) params.set(key, value);
          else params.delete(key);
        };
        setOrDelete(DATASET_PARAM, next.datasetFilter === 'all' ? '' : next.datasetFilter);
        setOrDelete(TARGET_TYPE_PARAM, next.targetType);
        // A target id only makes sense within its type.
        setOrDelete(TARGET_ID_PARAM, next.targetType === targetType ? next.targetId : '');
        return params;
      },
      { replace: true },
    );
  };

  return { filters, onFiltersChange };
}
