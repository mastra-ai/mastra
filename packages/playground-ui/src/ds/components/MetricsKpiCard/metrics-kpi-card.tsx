import { MetricsKpiCardChange } from './metrics-kpi-card-change';
import { MetricsKpiCardError } from './metrics-kpi-card-error';
import { MetricsKpiCardFooter } from './metrics-kpi-card-footer';
import { MetricsKpiCardHeader } from './metrics-kpi-card-header';
import { MetricsKpiCardLabel } from './metrics-kpi-card-label';
import { MetricsKpiCardNoChange } from './metrics-kpi-card-no-change';
import { MetricsKpiCardNoData } from './metrics-kpi-card-no-data';
import { MetricsKpiCardPrev } from './metrics-kpi-card-prev';
import { MetricsKpiCardRoot } from './metrics-kpi-card-root';
import { MetricsKpiCardValue } from './metrics-kpi-card-value';
import { MetricsKpiCardValueRow } from './metrics-kpi-card-value-row';

/** @deprecated Use `<MetricsKpiCard.ValueRow isLoading />`. */
function MetricsKpiCardLoading({ className }: { className?: string }) {
  return <MetricsKpiCardValueRow isLoading className={className} />;
}

export const MetricsKpiCard = Object.assign(MetricsKpiCardRoot, {
  Header: MetricsKpiCardHeader,
  Label: MetricsKpiCardLabel,
  ValueRow: MetricsKpiCardValueRow,
  Value: MetricsKpiCardValue,
  Change: MetricsKpiCardChange,
  NoChange: MetricsKpiCardNoChange,
  NoData: MetricsKpiCardNoData,
  Error: MetricsKpiCardError,
  Footer: MetricsKpiCardFooter,
  Prev: MetricsKpiCardPrev,
  Loading: MetricsKpiCardLoading,
});
