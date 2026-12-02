import { memo, useMemo } from 'react';
import {
  TRACE_COLUMN_CATALOGS,
  addTraceCustomColumn,
  addTraceMetadataColumn,
  removeTraceCustomColumn,
  removeTraceMetadataColumn,
  toggleTraceColumn,
} from '../../trace-list-columns';
import type { TraceColumnPreferences, TraceColumnScope } from '../../trace-list-columns';
import { TraceColumnsMenu, TraceColumnsMenuSkeleton } from '../trace-columns-menu';

export type ColumnsMenuScope = TraceColumnScope;

/** What the store lets the picker offer (Studio: `useColumnsMenuSupport`). */
export type ColumnsMenuSupport = {
  /** The scope's query API is on, so metadata columns can be added. */
  withQuery: boolean;
  /** The store records each root's time to first chunk, so its column is offered. */
  withTimeToFirstChunk: boolean;
  /** The store records each root's time to first token, so its column is offered. */
  withTimeToFirstToken: boolean;
  /** Top-level metadata keys observed in the list's window, offered as metadata columns. */
  metadataKeys: readonly string[];
  /** Why the usage columns are unavailable; omitted, they are offered. */
  usageDisabledReason?: string;
};

export type ColumnsMenuProps = {
  /** Which list the columns belong to. Each scope offers only the columns its rows carry. */
  scope: ColumnsMenuScope;
  /** The active column selection. The host owns it (and its persistence). */
  value: TraceColumnPreferences;
  /** Receives the whole next selection on every change. */
  onChange: (next: TraceColumnPreferences) => void;
  /** What the store lets it offer. Until the host knows, it renders `ColumnsMenuSkeleton` instead. */
  support: ColumnsMenuSupport;
};

/** The "Columns" picker for a trace-style list: the scope's column catalog, trimmed to what the store offers. */
export const ColumnsMenu = memo(function ColumnsMenu({ scope, value, onChange, support }: ColumnsMenuProps) {
  const catalog = TRACE_COLUMN_CATALOGS[scope];
  const { withQuery, withTimeToFirstChunk, withTimeToFirstToken, metadataKeys, usageDisabledReason } = support;
  const offeredCatalog = useMemo(() => {
    if (withTimeToFirstChunk && withTimeToFirstToken) return catalog;
    const standardColumns = catalog.standardColumns.filter(
      column =>
        (withTimeToFirstChunk || column !== 'timeToFirstChunk') &&
        (withTimeToFirstToken || column !== 'timeToFirstToken'),
    );
    return { ...catalog, standardColumns };
  }, [catalog, withTimeToFirstChunk, withTimeToFirstToken]);

  return (
    <TraceColumnsMenu
      preferences={value}
      catalog={offeredCatalog}
      availableMetadataKeys={metadataKeys}
      usageDisabledReason={usageDisabledReason}
      withQueryTrace={withQuery}
      onToggleColumn={column => onChange(toggleTraceColumn(value, column))}
      onAddCustomColumn={column => onChange(addTraceCustomColumn(value, column))}
      onRemoveCustomColumn={column => onChange(removeTraceCustomColumn(value, column))}
      onAddMetadataColumn={key => onChange(addTraceMetadataColumn(value, key))}
      onRemoveMetadataColumn={key => onChange(removeTraceMetadataColumn(value, key))}
      onReset={() => onChange(catalog.defaults)}
    />
  );
});

/** The "Columns" button in place, inert, while the host learns what the store offers. */
export function ColumnsMenuSkeleton() {
  return <TraceColumnsMenuSkeleton />;
}
