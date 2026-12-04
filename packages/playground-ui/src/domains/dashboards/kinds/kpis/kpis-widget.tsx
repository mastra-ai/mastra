import { CardUpdating } from '../../../metrics/components/card-updating';
import { KpiCard, KpiCardError, KpiCardSkeleton } from '../../../metrics/components/kpi-card';
import type { KpiCardProps } from '../../../metrics/components/kpi-card';
import { alertAction } from '../../lib/alert-actions';
import { FORMATTERS } from '../../lib/format';
import type { DashboardResult } from '../../lib/requests';
import { answersById, exprRefs } from '../../lib/values';
import type { ResolvedView, WidgetKindProps } from '../../widget-kind';
import { kpiFigures } from './options';
import type { KpisOptions } from './options';
import { Card } from '@/ds/components/Card';
import { MetricsCard } from '@/ds/components/MetricsCard';
import { MetricsCardGroup } from '@/ds/components/MetricsCardGroup';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconRobot } from '@/ds/icons/central/IconRobot';

const ICONS = { bot: IconRobot, coins: IconCoins, hash: IconHashtag, threads: IconChatBubbles } as const;

const change = (pct: number | undefined) => (pct !== undefined && Number.isFinite(pct) ? pct : undefined);

export function KpisWidget({
  widget,
  views,
  gate,
  results,
  comparisonLabel,
  dragHandle,
  actions,
  alert,
}: WidgetKindProps<KpisOptions>) {
  const [view] = views;
  const figures =
    gate.status === 'ready' ? <KpisView view={view} results={results} comparisonLabel={comparisonLabel} /> : null;
  // A page filter a trace or span aggregate can't apply gates the widget before this is ready.
  const alertButton =
    gate.status === 'ready'
      ? alertAction(alert, widget, view, {
          page: gate.page,
          values: view.options.items.map(({ label, value }) => ({ label, value })),
        })
      : null;
  if (!dragHandle && !actions && !alertButton) return figures;
  // The group has no title to hold the grip, the alert and the host's actions, so they float over its top edge:
  // beside the figures they would narrow the row and break its alignment with the full-width cards around it.
  // Floating over the border, they wait for hover or focus, even while rearranging or pinned, so they never
  // sit on the cards' edges at rest. Touch screens can't hover, so there they always show. The group is a
  // `group/metrics-card`, so the host's `onCardHover` actions show with the floating card.
  return (
    <div className="group/metrics-card relative">
      {figures}
      {/* Hover reveal: the wrapper fades the floating card in and lets it take the pointer only while shown. */}
      <div className="pointer-events-none absolute -top-4 left-3 z-10 opacity-0 transition-opacity duration-fast group-hover/metrics-card:pointer-events-auto group-hover/metrics-card:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 has-data-popup-open:pointer-events-auto has-data-popup-open:opacity-100 motion-reduce:transition-none pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
        <Card>
          <div className="flex items-center gap-0.5 p-0.5">
            {dragHandle && <MetricsCard.DragHandle {...dragHandle} className="my-0" />}
            {alertButton}
            {actions}
          </div>
        </Card>
      </div>
    </div>
  );
}

function KpisView({
  view,
  results,
  comparisonLabel,
}: {
  view: ResolvedView<KpisOptions>;
  results: (DashboardResult | undefined)[];
  comparisonLabel: string;
}) {
  const byId = answersById(view.queries, results.slice(0, view.queries.length));
  const previousById = answersById(view.queries, results.slice(view.queries.length));
  const answers = new Map([...byId].map(([id, r]) => [id, { current: r?.data, previous: previousById.get(id)?.data }]));
  return (
    <MetricsCardGroup>
      {view.options.items.map((item, i) => {
        const used = [...new Set(exprRefs(item.value).map(r => r.query))]
          .map(id => byId.get(id))
          .filter((r): r is DashboardResult => r !== undefined);
        const figures = kpiFigures(item.value, answers);
        const format = FORMATTERS[item.format].value;
        return (
          <KpiItem
            key={i}
            used={used}
            label={item.label}
            icon={item.icon && ICONS[item.icon]}
            value={figures.value === undefined ? '—' : format(figures.value)}
            change={change(figures.change)}
            lowerIsBetter={item.lowerIsBetter}
            detail={item.detail}
            previous={figures.previous === undefined ? undefined : format(figures.previous)}
            comparison={comparisonLabel}
          />
        );
      })}
    </MetricsCardGroup>
  );
}

/** One figure, in the state of the answers it reads (`used`). */
function KpiItem({ used, ...card }: KpiCardProps & { used: DashboardResult[] }) {
  const { label, icon } = card;
  if (used.some(r => r.isError)) return <KpiCardError label={label} icon={icon} />;
  if (used.some(r => r.isLoading)) return <KpiCardSkeleton label={label} icon={icon} />;
  return (
    <CardUpdating updating={used.some(r => r.isRefetching)}>
      <KpiCard {...card} />
    </CardUpdating>
  );
}
