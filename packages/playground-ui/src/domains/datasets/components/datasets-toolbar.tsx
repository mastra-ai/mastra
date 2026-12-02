import { DatasetsFilterBar } from './datasets-filter-bar';
import type { DatasetsFilterBarProps, DatasetsFilters } from './datasets-filter-bar';
import { ActionRow } from '@/ds/components/ActionRow';

export interface DatasetsToolbarTagOption {
  value: string;
  label: string;
}

export interface DatasetsToolbarProps extends Pick<DatasetsFilterBarProps, 'tagOptions' | 'targetFields'> {
  filters: DatasetsFilters;
  onFiltersChange: (next: DatasetsFilters) => void;
}

/** The datasets page's filter row. The host keeps the filters and loads the target fields. */
export function DatasetsToolbar({ filters, onFiltersChange, tagOptions, targetFields }: DatasetsToolbarProps) {
  return (
    <ActionRow>
      <ActionRow.Start>
        <DatasetsFilterBar
          filters={filters}
          onChange={onFiltersChange}
          tagOptions={tagOptions}
          targetFields={targetFields}
        />
      </ActionRow.Start>
    </ActionRow>
  );
}
