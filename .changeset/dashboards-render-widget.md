---
'@mastra/playground-ui': minor
---

`DashboardRenderer` no longer fetches its widgets' data. It now requires a `renderWidget` prop: your app draws each widget with `StatelessWidget` and sends the widget's requests itself, with `useDashboardResults` from `@mastra/react/hooks/dashboards`.

- `useDashboardRequests`, `useDashboardResults`, `toDashboardResult`, `sendRequest`, `requestKey` and `emptyAnswer` moved to `@mastra/react/hooks/dashboards`.
- `useDashboardEnvironment` takes the aggregate gates instead of loading the server's capabilities. Build them with `dashboardGates(capabilities, filters)`, pass `LOADING_DASHBOARD_GATES` while the capabilities load, and pass nothing for a widget without trace or span aggregates (`needsAggregates(plannedQueries(prepared, state))` tells them apart).
- `ViewGate` takes the page as `env`, from `useDashboardEnvironment`.

```tsx
// Before
<DashboardRenderer definition={definition} scope="project" onDrilldown={openDrilldown} />;

// After
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useDashboardResults } from '@mastra/react/hooks/dashboards';

function Widget({ env, ...props }) {
  const first = planWidget(props.prepared, env, props.state);
  const discovered = useDashboardResults(first.status === 'ready' ? first.discover : []);
  const plan = planWidget(props.prepared, env, props.state, discovered.results);
  const sent = useDashboardResults(plan.status === 'ready' ? plan.requests : []);
  return (
    <StatelessWidget
      {...props}
      env={env}
      sessionExpired={<SessionExpired />}
      discovered={discovered.results}
      results={sent.results}
      onRetry={() => {
        discovered.retry();
        sent.retry();
      }}
    />
  );
}

type HeldWidgetProps = DashboardWidgetSlotProps & { state: WidgetState; onStateChange: (next: WidgetState) => void };

// Trace and span aggregates wait on the server's capabilities; a metrics-only widget doesn't load them.
function AggregateWidget(props: HeldWidgetProps) {
  const capabilities = useObservabilityCapabilities();
  const filters = useMetricsFilters();
  const gates = capabilities.isLoading ? LOADING_DASHBOARD_GATES : dashboardGates(capabilities.data, filters);
  return <Widget {...props} env={useDashboardEnvironment(gates)} />;
}

function MetricsWidget(props: HeldWidgetProps) {
  return <Widget {...props} env={useDashboardEnvironment()} />;
}

function HostWidget(props: DashboardWidgetSlotProps) {
  const [state, setState] = useState<WidgetState>({});
  const held = { ...props, state, onStateChange: setState };
  if (needsAggregates(plannedQueries(props.prepared, state))) return <AggregateWidget {...held} />;
  return <MetricsWidget {...held} />;
}

<DashboardRenderer
  definition={definition}
  scope="project"
  onDrilldown={openDrilldown}
  renderWidget={widget => <HostWidget {...widget} />}
/>;
```
