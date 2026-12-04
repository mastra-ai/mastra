import { SignalSettingsToggle } from '../settings/trace-signal-settings-button';
import { BUILT_IN_SIGNAL_CATALOG } from '../signal-formatting';
import { EntityIndexControls, EntityIndexFrame } from './entity-index-controls';
import { EntityIndexListSkeleton } from './entity-index-list';
import type { TraceIntelligenceEntitySort, TraceIntelligenceEntityView } from './entity-index-model';

const noop = () => {};

export type TraceIntelligenceEntityIndexSkeletonProps = {
  /** The search, order and view the host will open the index on (e.g. from its URL). */
  search?: string;
  sort?: TraceIntelligenceEntitySort;
  view?: TraceIntelligenceEntityView;
  /** Whether the index will offer signal settings (the host manages signals). */
  withSignalSettings?: boolean;
};

/**
 * The agents index while it (or what decides it) loads: its controls as the host will open them, inert,
 * over the list's headers and loading rows, the frame `TraceIntelligenceEntityIndex` draws.
 * No context or data needed, so a host can draw it before anything loads.
 */
export function TraceIntelligenceEntityIndexSkeleton({
  search = '',
  sort = 'default',
  view = 'list',
  withSignalSettings,
}: TraceIntelligenceEntityIndexSkeletonProps) {
  return (
    <EntityIndexFrame
      controls={
        <div inert>
          <EntityIndexControls
            search={search}
            sort={sort}
            view={view}
            onSearchChange={noop}
            onSortChange={noop}
            onViewChange={noop}
            signalCatalog={BUILT_IN_SIGNAL_CATALOG}
            headerAction={withSignalSettings ? <SignalSettingsToggle open={false} onClick={noop} /> : undefined}
          />
        </div>
      }
    >
      <EntityIndexListSkeleton />
    </EntityIndexFrame>
  );
}
