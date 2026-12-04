import type { ThemeLearningEntity } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { useThemeEntities } from '../hooks';
import { TraceSignalSettingsButton, TraceSignalSettingsPanel } from '../settings/trace-signal-settings';
import { useTraceIntelligence } from '../use-trace-intelligence';
import { EntityIndexCompactGrid } from './entity-index-compact-grid';
import { EntityIndexControls, EntityIndexFrame } from './entity-index-controls';
import { EntityIndexList, EntityIndexListSkeleton } from './entity-index-list';
import { filterAndSortEntities } from './entity-index-model';
import type { TraceIntelligenceEntitySort, TraceIntelligenceEntityView } from './entity-index-model';
import { PermissionDenied } from '@/domains/auth/components/permission-denied';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { EmptyState } from '@/ds/components/EmptyState';
import { is401UnauthorizedError, is403ForbiddenError } from '@/utils/errors';

export type { TraceIntelligenceEntitySort, TraceIntelligenceEntityView } from './entity-index-model';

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
}

function EntityIndexError({ error }: { error: Error }) {
  if (is401UnauthorizedError(error)) {
    return (
      <div className="flex h-full items-center justify-center">
        <SessionExpired />
      </div>
    );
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
}: TraceIntelligenceEntityIndexProps) {
  const entitiesQuery = useThemeEntities(entityType);
  const { LinkComponent, signalCatalog: contextSignalCatalog, signalManagement } = useTraceIntelligence();
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (entitiesQuery.error) return <EntityIndexError error={entitiesQuery.error} />;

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
    body = <EntityIndexListSkeleton />;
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
    <EntityIndexFrame
      controls={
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
      }
      settingsPanel={settingsOpen ? <TraceSignalSettingsPanel onClose={() => setSettingsOpen(false)} /> : undefined}
    >
      {body}
    </EntityIndexFrame>
  );
}
