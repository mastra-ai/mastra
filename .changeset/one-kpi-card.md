---
'@mastra/playground-ui': minor
---

Added `KpiCard`, one card for every headline figure: a muted label with an optional icon, the value, and an optional change badge whose tooltip names the comparison and the previous value. Loading, no data and error keep the card's size, so a row of cards no longer shifts as figures arrive. `MetricsCardGroup` now lays out six cards as three and three instead of five and one.

```tsx
import { KpiCard, KpiCardChange } from '@mastra/playground-ui/components/KpiCard';

<KpiCard
  label="Agent runs"
  icon={<IconRobot />}
  value="12.4K"
  change={<KpiCardChange changePct={18.2} previous="10.5K" comparison="vs previous 7d" />}
/>
<KpiCard label="Requests" icon={<IconSignalTower />} isLoading />
```

The cards no longer show a bottom line ("estimated", "vs 10.5K"): the previous value is in the change badge's tooltip. The KPI widget's `detail` option is still accepted but no longer shown.

| Removed                                                         | Use instead                                                      |
| --------------------------------------------------------------- | ---------------------------------------------------------------- |
| `MetricsKpiCard` and its parts, `MetricsCard.Kpi`               | `KpiCard`                                                        |
| `MetricsKpiCard.Change` (`prevValue`)                           | `KpiCardChange` (`previous`), passed as `<KpiCard change={…} />` |
| `MetricsKpiCard.Loading`, `KpiCardSkeleton`                     | `<KpiCard isLoading />`                                          |
| `MetricsKpiCard.NoData`, `MetricsKpiCard.Error`, `KpiCardError` | `<KpiCard />` (no `value`), `<KpiCard error />`                  |
| `KpiCard` from `@mastra/playground-ui/domains/metrics`          | `KpiCard` from `@mastra/playground-ui/components/KpiCard`        |
| `MetricsFlexGrid`                                               | `MetricsCardGroup`                                               |
| `ExperimentKpis.RunDuration`'s `avgItemDurationMs`              | (removed)                                                        |
