import type { SavedViewPage } from '@mastra/core/storage';
import { createPortal } from 'react-dom';
import { useSavedViewsSettings } from './saved-views-settings';
import type { HostedSavedViewSettings } from './use-hosted-saved-views';
import { useObservabilityHeaderSlot } from '@/domains/observability/components/observability-header-slot';
import { SavedViewPicker } from '@/ds/components/SavedViews/saved-view-picker';
import type { SavedViewsController } from '@/ds/components/SavedViews/use-saved-views';

const DEFAULT_LABELS: Record<SavedViewPage, string> = {
  traces: 'All traces',
  spans: 'All spans',
  threads: 'All threads',
  logs: 'All logs',
};

export type ObservabilitySavedViewsProps = {
  page: SavedViewPage;
  /** The page's saved views and their actions (Studio: `useObservabilitySavedViews`). */
  views: SavedViewsController<HostedSavedViewSettings>;
  className?: string;
};

/**
 * The saved views of an observability page: a searchable view picker with save and reset actions.
 * Inside the shared traces / spans / threads header it moves into that header's row.
 */
export function ObservabilitySavedViews({ page, views, className }: ObservabilitySavedViewsProps) {
  const headerSlot = useObservabilityHeaderSlot();
  const picker = <SavedViewsPicker page={page} views={views} className={className} />;
  return headerSlot ? createPortal(picker, headerSlot) : picker;
}

const noop = () => {};

/** No views and no actions: the picker as it first shows, before the page's views load. */
const NO_SAVED_VIEWS: SavedViewsController<HostedSavedViewSettings> = {
  views: [],
  activeView: undefined,
  draft: undefined,
  unsaved: false,
  error: undefined,
  applied: undefined,
  select: noop,
  create: noop,
  edit: noop,
  change: noop,
  save: noop,
  discard: noop,
  rename: () => false,
  duplicate: noop,
  remove: noop,
};

/**
 * The saved views while the page (or what decides it) loads: the same picker on no views, inert,
 * in the header like `ObservabilitySavedViews`. Nothing where the host leaves saved views off.
 */
export function ObservabilitySavedViewsSkeleton({ page, className }: Omit<ObservabilitySavedViewsProps, 'views'>) {
  const headerSlot = useObservabilityHeaderSlot();
  const settings = useSavedViewsSettings();
  if (!settings) return null;
  const picker = (
    <div inert className="contents">
      <SavedViewsPicker page={page} views={NO_SAVED_VIEWS} className={className} />
    </div>
  );
  return headerSlot ? createPortal(picker, headerSlot) : picker;
}

function SavedViewsPicker({ page, views, className }: ObservabilitySavedViewsProps) {
  // What the store lets the reader do, as the host's `SavedViewsProvider` says.
  const { canEdit, canCreate = true } = useSavedViewsSettings() ?? {};

  return (
    <SavedViewPicker
      views={views}
      defaultLabel={DEFAULT_LABELS[page]}
      aria-label="Saved views"
      newViewSettings={{ state: { schemaVersion: 1, page, filters: [] } }}
      describeView={view => (view.settings.record?.scope === 'org' ? 'Shared' : undefined)}
      canEdit={view => !canEdit || !view.settings.record || canEdit(view.settings.record)}
      canCreate={canCreate}
      className={className}
    />
  );
}
