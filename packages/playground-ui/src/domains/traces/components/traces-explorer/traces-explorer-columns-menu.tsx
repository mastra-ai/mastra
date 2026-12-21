import { useMemo } from 'react';
import { TRACE_COLUMN_CATALOGS } from '../../trace-list-columns';
import { TraceColumnsMenu } from '../trace-columns-menu';
import { useTraceUsageColumns, useTracesColumns, useTracesConfig } from './traces-explorer-context';
import type { TracesExplorerDiscovery } from './traces-explorer-data';

const CATALOG = TRACE_COLUMN_CATALOGS.traces;
const NO_KEYS: readonly string[] = [];

/** Metadata columns read top-level keys only, so nested paths collapse to their first segment. */
const metadataKeysOf = (fields: TracesExplorerDiscovery['fields']) => {
  const keys = new Set<string>();
  for (const field of fields) {
    const key = field.path.replace(/^metadata\./, '').split('.')[0];
    if (key) keys.add(key);
  }
  return [...keys].sort();
};

/** The "Columns" picker of the traces list, offering the metadata keys discovered in the explorer's window. */
export function TracesExplorerColumnsMenu() {
  const { preferences, setPreferences } = useTracesColumns();
  const { usageDisabledReason } = useTraceUsageColumns();
  const { withQueryTrace, withDiscovery, withTimeToFirstChunk, withTimeToFirstToken, discovery } = useTracesConfig();

  // Memoized for correctness: the keys become the metadata Combobox's items, which loop on a new array every render.
  const availableMetadataKeys = useMemo(
    () => (withDiscovery ? metadataKeysOf(discovery.fields) : NO_KEYS),
    [withDiscovery, discovery.fields],
  );

  // The streaming columns show only when the store records them.
  const standardColumns = CATALOG.standardColumns.filter(
    column =>
      (withTimeToFirstChunk || column !== 'timeToFirstChunk') &&
      (withTimeToFirstToken || column !== 'timeToFirstToken'),
  );

  return (
    <TraceColumnsMenu
      value={preferences}
      onChange={setPreferences}
      dialog={withQueryTrace && <TraceColumnsMenu.MetadataDialog keys={availableMetadataKeys} />}
    >
      <TraceColumnsMenu.Standard columns={standardColumns} />
      <TraceColumnsMenu.Usage disabledReason={usageDisabledReason} />
      <TraceColumnsMenu.Custom />
      <TraceColumnsMenu.Metadata canAdd={withQueryTrace} />
      <TraceColumnsMenu.Reset defaults={CATALOG.defaults} />
    </TraceColumnsMenu>
  );
}
