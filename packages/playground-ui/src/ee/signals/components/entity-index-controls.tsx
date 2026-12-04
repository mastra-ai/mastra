import type { SignalCatalogEntry } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { TraceIntelligenceExplainer } from '../trace-intelligence-explainer';
import type { TraceIntelligenceEntitySort, TraceIntelligenceEntityView } from './entity-index-model';
import { Button } from '@/ds/components/Button';
import { ButtonsGroup } from '@/ds/components/ButtonsGroup';
import { SearchInput, listSearchProps } from '@/ds/components/SearchInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { IconLayoutColumn } from '@/ds/icons/central/IconLayoutColumn';
import { IconListBullets } from '@/ds/icons/central/IconListBullets';

export type EntityIndexControlsProps = {
  search: string;
  sort: TraceIntelligenceEntitySort;
  view: TraceIntelligenceEntityView;
  onSearchChange: (search: string) => void;
  onSortChange: (sort: TraceIntelligenceEntitySort) => void;
  onViewChange: (view: TraceIntelligenceEntityView) => void;
  headerAction?: ReactNode;
  signalCatalog: readonly SignalCatalogEntry[];
};

/** The agents' search, explainer, order, header actions and view toggle, above the index. */
export function EntityIndexControls({
  search,
  sort,
  view,
  onSearchChange,
  onSortChange,
  onViewChange,
  headerAction,
  signalCatalog,
}: EntityIndexControlsProps) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
      <div className="max-w-120 flex-1">
        <SearchInput
          {...listSearchProps}
          value={search}
          onValueChange={onSearchChange}
          label="Search agents"
          placeholder="Search by agent identifier"
        />
      </div>
      <div className="flex items-center justify-between gap-2 sm:ml-auto sm:justify-end">
        <TraceIntelligenceExplainer signalCatalog={signalCatalog} />
        <Select<TraceIntelligenceEntitySort> value={sort} onValueChange={onSortChange}>
          <SelectTrigger aria-label="Sort agents" size="md" variant="ghost" className="w-auto">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="default">Default order</SelectItem>
            <SelectItem value="entity-asc">Agent: A–Z</SelectItem>
            <SelectItem value="entity-desc">Agent: Z–A</SelectItem>
          </SelectContent>
        </Select>
        {headerAction}
        <ButtonsGroup aria-label="Agents view">
          <Button
            type="button"
            variant={view === 'list' ? 'primary' : 'default'}
            size="icon-md"
            tooltip="List view"
            aria-pressed={view === 'list'}
            onClick={() => onViewChange('list')}
          >
            <IconListBullets />
          </Button>
          <Button
            type="button"
            variant={view === 'compact' ? 'primary' : 'default'}
            size="icon-md"
            tooltip="Compact view"
            aria-pressed={view === 'compact'}
            onClick={() => onViewChange('compact')}
          >
            <IconLayoutColumn />
          </Button>
        </ButtonsGroup>
      </div>
    </div>
  );
}

/**
 * The agents index's frame: its controls over its body, the settings panel beside it when open.
 * Shared by the index and its skeleton, so the two can't drift.
 */
export function EntityIndexFrame({
  controls,
  settingsPanel,
  children,
}: {
  controls: ReactNode;
  settingsPanel?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto grid size-full min-h-0 max-w-7xl grid-rows-[auto_minmax(0,1fr)]">
      <div className="pb-3">{controls}</div>
      <div
        className={
          settingsPanel
            ? 'grid max-h-full min-h-0 grid-cols-1 items-start gap-4 lg:grid-cols-[1fr_1fr]'
            : 'grid min-h-0 grid-cols-1'
        }
      >
        <div className="min-h-0 min-w-0">{children}</div>
        {settingsPanel}
      </div>
    </div>
  );
}
