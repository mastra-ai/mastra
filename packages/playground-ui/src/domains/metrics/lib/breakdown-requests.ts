import type { AggregateTracesResponse } from '@mastra/client-js';
import type {
  MetricsBreakdownModelsRequests,
  MetricsBreakdownSpansRequests,
  MetricsBreakdownTracesRequests,
  UsageTotalsOptions,
} from '@mastra/react/hooks/metrics';
import type { SpanAggregateScope, TraceAggregateScope } from './aggregate-gates';
import {
  breakdownGroupBy,
  entitiesAggregateRequest,
  hasUsage,
  threadResourcesRequest,
  traceTabRequest,
} from './breakdown';
import type { BreakdownEntityTab, BreakdownTab, BreakdownTraceTabName } from './breakdown';
import { previousScope } from './breakdown-table';
import { previousWindow } from './time-window';

/** Every tab; the Projects tab only on an organization-wide page. */
const PROJECT_TABS: BreakdownTab[] = ['projects', 'agents', 'workflows', 'tools', 'models', 'threads', 'environments'];
const TABS: BreakdownTab[] = PROJECT_TABS.filter(t => t !== 'projects');

/** The tabs a page shows: Projects only when it spans several projects. */
export const breakdownTabs = (byProject: boolean) => (byProject ? PROJECT_TABS : TABS);

// Model usage is attributed to the agent whose context made the call: workflows and tools have none.
const AGENT_FILTER: UsageTotalsOptions['filters'] = { entityType: 'agent' };

/** The requests behind an Agents, Workflows or Tools tab, for `useMetricsBreakdownSpans`. */
export function breakdownSpansRequests(
  tab: BreakdownEntityTab,
  scope: SpanAggregateScope,
  byProject: boolean,
): MetricsBreakdownSpansRequests {
  const groupBy = breakdownGroupBy(tab, byProject);
  const previous = previousScope(scope);
  const enabled = hasUsage(tab);
  return {
    aggregate: entitiesAggregateRequest(tab, scope, byProject),
    previousAggregate: entitiesAggregateRequest(tab, previous, byProject),
    usage: {
      current: { groupBy, filters: AGENT_FILTER, window: scope.window, enabled },
      previous: { groupBy, filters: AGENT_FILTER, window: previous.window, enabled },
    },
  };
}

/** Where the Threads tab reads each thread's resource: org-wide the threads request groups by project instead. */
function resourcesFrom(tab: BreakdownTraceTabName, byProject: boolean) {
  if (tab !== 'threads') return undefined;
  return byProject ? 'resources' : 'aggregate';
}

/** The requests behind a Projects, Environments or Threads tab, for `useMetricsBreakdownTraces`. */
export function breakdownTracesRequests(
  tab: BreakdownTraceTabName,
  scope: TraceAggregateScope,
  byProject: boolean,
): MetricsBreakdownTracesRequests {
  const groupBy = breakdownGroupBy(tab, byProject);
  const previous = previousScope(scope);
  return {
    aggregate: traceTabRequest(tab, scope, byProject),
    previousAggregate: traceTabRequest(tab, previous, byProject),
    usage: { current: { groupBy, window: scope.window }, previous: { groupBy, window: previous.window } },
    resources: threadResourcesRequest(scope),
    resourcesFrom: resourcesFrom(tab, byProject),
  };
}

/** The requests behind the Models tab over the page's `window`, for `useMetricsBreakdownModels`. */
export function breakdownModelsRequests(
  window: { start: Date; end: Date },
  byProject: boolean,
): MetricsBreakdownModelsRequests {
  const groupBy = breakdownGroupBy('models', byProject);
  const previous = previousWindow(window);
  return {
    usage: { current: { groupBy, window }, previous: { groupBy, window: previous } },
    spans: {
      current: { groupBy, window, measure: 'modelSpans' },
      previous: { groupBy, window: previous, measure: 'modelSpans' },
    },
  };
}

/**
 * The tab an organization-wide page opens on, from its projects aggregate (`projectsAggregateRequest`):
 * Projects while they load, so the tab doesn't jump when they answer with two or more to compare.
 */
export function breakdownOpeningTab(projects: AggregateTracesResponse | undefined): BreakdownTab {
  if (!projects) return 'projects';
  const withData = projects.rows.filter(r => (r.measures.count ?? 0) > 0).length;
  return withData >= 2 ? 'projects' : 'agents';
}
