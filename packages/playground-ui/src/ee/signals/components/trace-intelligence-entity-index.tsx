import type { SignalCatalogEntry, ThemeLearningEntity } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { useThemeEntities } from '../hooks';
import { TraceSignalSettingsButton, TraceSignalSettingsPanel } from '../settings/trace-signal-settings';
import { TraceIntelligenceExplainer } from '../trace-intelligence-explainer';
import { useTraceIntelligence } from '../use-trace-intelligence';
import { EntityIndexCompactGrid } from './entity-index-compact-grid';
import { EntityIndexList } from './entity-index-list';
import { filterAndSortEntities } from './entity-index-model';
import type { TraceIntelligenceEntitySort, TraceIntelligenceEntityView } from './entity-index-model';
import { PermissionDenied } from '@/domains/auth/components/permission-denied';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { Button } from '@/ds/components/Button';
import { ButtonsGroup } from '@/ds/components/ButtonsGroup';
import { DataListSkeleton } from '@/ds/components/DataList';
import { EmptyState } from '@/ds/components/EmptyState';
import { SearchInput, listSearchProps } from '@/ds/components/SearchInput';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { IconLayoutColumn } from '@/ds/icons/central/IconLayoutColumn';
import { IconListBullets } from '@/ds/icons/central/IconListBullets';
import { is401UnauthorizedError, is403ForbiddenError } from '@/utils/errors';

export type { TraceIntelligenceEntitySort, TraceIntelligenceEntityView } from './entity-index-model';

const listColumns = 'minmax(12rem,1.5fr) minmax(7rem,0.6fr) minmax(8rem,0.7fr) minmax(8rem,0.7fr) minmax(12rem,1fr)';

export interface TraceIntelligenceEntityIndexProps {
  entityType: string;
  search: string;
  sort: TraceIntelligenceEntitySort;
  view: TraceIntelligenceEntityView;
  onSearchChange: (search: string) => void;
  onSortChange: (sort: TraceIntelligenceEntitySort) => void;
  onViewChange: (view: TraceIntelligenceEntityView) => void;
  getEntityHref: (entity: ThemeLearningEntity) => string;
  headerAction?: ReactNode;
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

function EntityIndexError({
  error,
  sessionExpired = <SessionExpired />,
}: {
  error: Error;
  sessionExpired?: ReactNode;
}) {
  if (is401UnauthorizedError(error)) {
    return <div className="flex h-full items-center justify-center">{sessionExpired}</div>;
  }
  if (is403ForbiddenError(error)) {
    return (
      <div className="flex h-full items-center justify-center">
        <PermissionDenied resource="Trace Intelligence" />
      </div>
    );
  }
  return (
    <div className="flex h-full items-center justify-center">
      <EmptyState tone="error" titleSlot="Failed to load Trace Intelligence" descriptionSlot={error.message} />
    </div>
  );
}

function EntityIndexControls({
  search,
  sort,
  view,
  onSearchChange,
  onSortChange,
  onViewChange,
  headerAction,
  signalCatalog,
}: Pick<
  TraceIntelligenceEntityIndexProps,
  'search' | 'sort' | 'view' | 'onSearchChange' | 'onSortChange' | 'onViewChange' | 'headerAction'
> & { signalCatalog: readonly SignalCatalogEntry[] }) {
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

export function TraceIntelligenceEntityIndex({
  entityType,
  search,
  sort,
  view,
  onSearchChange,
  onSortChange,
  onViewChange,
  getEntityHref,
  headerAction,
  sessionExpired,
}: TraceIntelligenceEntityIndexProps) {
  const entitiesQuery = useThemeEntities(entityType);
  const { LinkComponent, signalCatalog: contextSignalCatalog, signalManagement } = useTraceIntelligence();
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (entitiesQuery.error) return <EntityIndexError error={entitiesQuery.error} sessionExpired={sessionExpired} />;

  const sourceEntities = entitiesQuery.data?.entities ?? [];
  const signalCatalog =
    sourceEntities.find(entity => entity.signalCatalog?.length)?.signalCatalog ?? contextSignalCatalog;
  const entities = filterAndSortEntities(sourceEntities, search, sort);
  const hasSearch = search.trim().length > 0;
  let body = (
    <EntityIndexList
      entities={entities}
      hasSearch={hasSearch}
      getEntityHref={getEntityHref}
      LinkComponent={LinkComponent}
    />
  );
  if (entitiesQuery.isPending) {
    body = (
      <div role="status" aria-label="Loading Trace Intelligence agents">
        <DataListSkeleton columns={listColumns} />
      </div>
    );
  } else if (entitiesQuery.data.entities.length === 0 && !hasSearch) {
    body = (
      <EmptyState
        titleSlot="No Trace Intelligence agents yet"
        descriptionSlot="Agents appear after Trace Intelligence begins collecting generated signal data."
      />
    );
  } else if (view === 'compact') {
    body = (
      <EntityIndexCompactGrid
        entities={entities}
        hasSearch={hasSearch}
        getEntityHref={getEntityHref}
        LinkComponent={LinkComponent}
      />
    );
  }

  return (
    <div className="mx-auto grid size-full min-h-0 max-w-7xl grid-rows-[auto_minmax(0,1fr)]">
      <div className="pb-3">
        <EntityIndexControls
          search={search}
          sort={sort}
          view={view}
          onSearchChange={onSearchChange}
          onSortChange={onSortChange}
          onViewChange={onViewChange}
          signalCatalog={signalCatalog}
          headerAction={
            headerAction || signalManagement ? (
              <>
                {headerAction}
                {signalManagement ? (
                  <TraceSignalSettingsButton open={settingsOpen} onClick={() => setSettingsOpen(open => !open)} />
                ) : null}
              </>
            ) : undefined
          }
        />
      </div>
      <div
        className={
          settingsOpen
            ? 'grid max-h-full min-h-0 grid-cols-1 items-start gap-4 lg:grid-cols-[1fr_1fr]'
            : 'grid min-h-0 grid-cols-1'
        }
      >
        <div className="min-h-0 min-w-0">{body}</div>
        {settingsOpen ? <TraceSignalSettingsPanel onClose={() => setSettingsOpen(false)} /> : null}
      </div>
    </div>
  );
}
