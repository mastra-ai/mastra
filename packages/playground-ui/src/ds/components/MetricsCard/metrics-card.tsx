import { MetricsCardAction } from './metrics-card-action';
import { MetricsCardActions } from './metrics-card-actions';
import { MetricsCardBody } from './metrics-card-body';
import { MetricsCardContent } from './metrics-card-content';
import { MetricsCardDragHandle } from './metrics-card-drag-handle';
import { MetricsCardError } from './metrics-card-error';
import { MetricsCardHeadline } from './metrics-card-headline';
import { MetricsCardLoading } from './metrics-card-loading';
import { MetricsCardNoData } from './metrics-card-no-data';
import { MetricsCardRoot } from './metrics-card-root';
import { MetricsCardTitle } from './metrics-card-title';
import { MetricsCardTitleMenu } from './metrics-card-title-menu';
import { MetricsCardToolbar } from './metrics-card-toolbar';
import { MetricsCardTopBar } from './metrics-card-top-bar';
import { MetricsCardTotal } from './metrics-card-total';
import { MetricsKpiCard } from '@/ds/components/MetricsKpiCard';

export const MetricsCard = Object.assign(MetricsCardRoot, {
  Root: MetricsCardRoot,
  Kpi: MetricsKpiCard,
  TopBar: MetricsCardTopBar,
  Toolbar: MetricsCardToolbar,
  Actions: MetricsCardActions,
  Action: MetricsCardAction,
  DragHandle: MetricsCardDragHandle,
  Title: MetricsCardTitle,
  TitleMenu: MetricsCardTitleMenu,
  Total: MetricsCardTotal,
  Headline: MetricsCardHeadline,
  Loading: MetricsCardLoading,
  Error: MetricsCardError,
  Content: MetricsCardContent,
  Body: MetricsCardBody,
  NoData: MetricsCardNoData,
});
