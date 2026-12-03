import { memo } from 'react';
import { TRACE_COLUMN_CATALOGS } from '../../trace-list-columns';
import type { TraceColumnPreferences, TraceColumnScope } from '../../trace-list-columns';
import { TraceColumnsMenu } from '../trace-columns-menu';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconColumns3 } from '@/ds/icons/central/IconColumns3';

export type ColumnsMenuScope = TraceColumnScope;

/** What the store lets the picker offer (`useTraceColumnsSupport(…).data` from `@mastra/react/hooks/traces`). */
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
  // The streaming columns show only when the store records them.
  const standardColumns = catalog.standardColumns.filter(
    column =>
      (withTimeToFirstChunk || column !== 'timeToFirstChunk') &&
      (withTimeToFirstToken || column !== 'timeToFirstToken'),
  );
  const withMetadata = catalog.metadata && withQuery;

  return (
    <TraceColumnsMenu
      value={value}
      onChange={onChange}
      dialog={withMetadata && <TraceColumnsMenu.MetadataDialog keys={metadataKeys} />}
    >
      <TraceColumnsMenu.Standard columns={standardColumns} />
      {catalog.usage && <TraceColumnsMenu.Usage disabledReason={usageDisabledReason} />}
      <TraceColumnsMenu.Custom />
      {catalog.metadata && <TraceColumnsMenu.Metadata canAdd={withQuery} />}
      <TraceColumnsMenu.Reset defaults={catalog.defaults} />
    </TraceColumnsMenu>
  );
});

/** The "Columns" button in place, inert, while the host learns what the store offers. */
export function ColumnsMenuSkeleton() {
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger disabled size="icon-sm" tooltip="Columns">
        <IconColumns3 aria-hidden />
      </DropdownMenu.Trigger>
    </DropdownMenu>
  );
}
