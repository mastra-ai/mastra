import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  applyDate,
  applyDatePreset,
  applyDateRange,
  applyFilterTokens,
  selectsRunningStatus,
} from './traces-explorer-actions';
import type { TracesFilters } from './traces-explorer-actions';
import { TracesFiltersContext } from './traces-explorer-context';
import type { TracesFiltersActions, TracesFiltersContextValue } from './traces-explorer-context';
import { sanitizeTracesFiltersFor } from './traces-explorer-support';
import type { TracesSupport } from './traces-explorer-support';
import { useTracesDateWindow } from './use-traces-date-window';
import type { TracesStateUpdates } from './use-traces-state-updates';
import { hasTokenSearchFilter } from '@/domains/observability/lib/token-search-predicate';
import { rangeBeforeZoom, rememberZoom } from '@/domains/observability/lib/zoom-memory';
import type { ZoomMemory } from '@/domains/observability/lib/zoom-memory';

type TracesFiltersProviderProps = {
  /** The host's filters, as it holds them. */
  filters: TracesFilters;
  support: TracesSupport;
  /** Filter fields that pin the explorer to its scope: kept on every edit, never counted as applied. */
  scopedFieldIds: ReadonlySet<string>;
  /** The host's default filters. Filters matching them don't count as applied. */
  initialFilters: TracesFilters;
  updates: TracesStateUpdates;
  children: ReactNode;
};

/** The list's time range and filters, with the actions that change them and the histogram's zoom to undo. */
export function TracesFiltersProvider({
  filters: rawFilters,
  support,
  scopedFieldIds,
  initialFilters,
  updates,
  children,
}: TracesFiltersProviderProps) {
  const { withTokenSearch, withRootDuration, withTimeToFirstChunk, withTimeToFirstToken, withOutcomeFields } = support;
  // Sanitize for display without rewriting host state. A later filter edit replaces the displayed token list.
  const filters = useMemo(
    () =>
      sanitizeTracesFiltersFor(rawFilters, {
        withTokenSearch,
        withRootDuration,
        withTimeToFirstChunk,
        withTimeToFirstToken,
        withOutcomeFields,
      }),
    [rawFilters, withRootDuration, withTimeToFirstChunk, withTimeToFirstToken, withOutcomeFields, withTokenSearch],
  );
  const { dateFrom, dateTo } = useTracesDateWindow(rawFilters);
  // Read when an action runs, so a scope switch applies to the next edit.
  const scoped = useRef(scopedFieldIds);
  scoped.current = scopedFieldIds;
  // Not part of the host's filters: a shared or reloaded link has no zoom to undo.
  const zoomMemory = useRef<ZoomMemory | undefined>(undefined);

  const [actions] = useState<TracesFiltersActions>(() => {
    const base = () => updates.current().filters;
    // A range picked by hand drops the zoom memory, even one that matches the zoomed bounds.
    const pickRange = (next: TracesFilters) => {
      zoomMemory.current = undefined;
      updates.updateFilters(next);
    };
    return {
      // Re-inject the scope tokens so "Clear filters" (which drops every removable item) and any other edit
      // can never drop the scope.
      setFilterTokens: (tokens, groups) => {
        const scopeTokens = base().tokens.filter(token => scoped.current.has(token.fieldId));
        updates.updateFilters(applyFilterTokens(base(), [...scopeTokens, ...tokens], groups));
      },
      setDatePreset: preset => pickRange(applyDatePreset(base(), preset)),
      setDate: (value, end) => pickRange(applyDate(base(), value, end)),
      setDateRange: (from, to) => pickRange(applyDateRange(base(), from, to)),
      zoomDateRange: (from, to) => {
        zoomMemory.current = rememberZoom(zoomMemory.current, base(), from, to);
        updates.updateFilters({ ...base(), datePreset: 'custom', dateFrom: from, dateTo: to });
      },
      resetDateRange: defaultPreset => {
        const current = base();
        const before = rangeBeforeZoom(zoomMemory.current, current);
        zoomMemory.current = undefined;
        updates.updateFilters({
          tokens: current.tokens,
          groups: current.groups,
          ...(before ?? { datePreset: defaultPreset }),
        });
      },
    };
  });

  const tokenSearchApplied = withTokenSearch && [...filters.tokens, ...filters.groups].some(hasTokenSearchFilter);
  // Scope tokens are the page's own context, not filters the user applied.
  const contentFiltersApplied =
    filters.tokens.some(({ fieldId }) => !scopedFieldIds.has(fieldId)) || filters.groups.length > 0;
  const filtersApplied = contentFiltersApplied || filters.datePreset !== initialFilters.datePreset || !!dateTo;
  const runningSelected = useMemo(() => selectsRunningStatus(rawFilters), [rawFilters]);
  const value = useMemo<TracesFiltersContextValue>(
    () => ({
      ...actions,
      filters,
      hasTokenSearch: tokenSearchApplied,
      dateFrom,
      dateTo,
      filtersApplied,
      contentFiltersApplied,
      runningSelected,
    }),
    [actions, filters, tokenSearchApplied, dateFrom, dateTo, filtersApplied, contentFiltersApplied, runningSelected],
  );

  return <TracesFiltersContext.Provider value={value}>{children}</TracesFiltersContext.Provider>;
}
