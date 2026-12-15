import { EMPTY_TRACES_SELECTION } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type {
  TracesExplorerState,
  TracesFilters,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useState } from 'react';
import { AppState } from '../../shared/host';
import { TraceView } from '../../shared/trace-view';
import { traceQuery } from './opened';
import type { Opened } from './opened';
import { encodeTraceFilters } from './opened-filters';
import { OpenedQueryBar } from './opened-query-bar';
import { TracesList } from './traces-list';

/** The Traces tab: the trace list, or the trace the user opened from it. */
export function TracesTab({
  app,
  opened,
  filters,
  onClearQuery,
}: {
  app: App;
  opened: Opened;
  filters: TracesFilters;
  onClearQuery: () => void;
}) {
  const [state, setState] = useState<TracesExplorerState>({ selection: EMPTY_TRACES_SELECTION, filters });
  const query = traceQuery(opened.filter);
  const [sort, setSort] = useState(opened.sort);
  const traceId = state.selection.traceId;

  if (traceId) {
    return (
      <TraceView
        app={app}
        traceId={traceId}
        onBack={() => setState(s => ({ ...s, selection: EMPTY_TRACES_SELECTION }))}
      />
    );
  }
  const params = encodeTraceFilters(state.filters);
  const context = [
    `The trace list's filters, as Studio URL params: ${params.toString() || 'none'}.`,
    query && `It's also filtered by the query the model opened it with: ${JSON.stringify(query)}.`,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    // Studio's trace page can't apply the model's leftover query, so it would show more than this list.
    <AppState context={context} studioPath={query ? null : `/traces?${params}`}>
      <div className="flex min-h-0 flex-1 flex-col">
        {query && <OpenedQueryBar query={query} onClear={onClearQuery} />}
        <TracesList state={state} onChange={setState} sort={sort} onSortChange={setSort} />
      </div>
    </AppState>
  );
}
