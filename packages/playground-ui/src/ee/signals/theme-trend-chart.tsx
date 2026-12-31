import { getSignalAreaClass, getSignalColor } from './signal-colors';
import { formatSnapshotDate, traceLabel } from './signal-formatting';
import type { ThemeHistoryPoint } from './theme-trend';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';

const TREND_CHART_HEIGHT = 32;

function trendPointLabel(point: ThemeHistoryPoint) {
  return `${formatSnapshotDate(point.startedAt)}: ${traceLabel(point.traceCount)} (${Math.round(point.coverage * 100)}%)`;
}

/** Trace count over time for one theme, with absent stretches dropping to the baseline. */
export function ThemeTrendChart({ points, signalName }: { points: ThemeHistoryPoint[]; signalName: string }) {
  const color = getSignalColor(signalName);
  const firstPoint = points[0];
  const lastPoint = points.at(-1);
  if (!firstPoint || !lastPoint) return null;

  const firstTime = new Date(firstPoint.startedAt).getTime();
  const lastTime = new Date(lastPoint.startedAt).getTime();
  const timeSpan = lastTime - firstTime;
  const maxCount = Math.max(1, ...points.map(point => point.traceCount));
  const x = (point: ThemeHistoryPoint) =>
    timeSpan === 0 ? 50 : ((new Date(point.startedAt).getTime() - firstTime) / timeSpan) * 100;
  const y = (point: ThemeHistoryPoint) => (1 - point.traceCount / maxCount) * (TREND_CHART_HEIGHT - 4) + 2;
  const coordinates = points.map(point => `${x(point)},${y(point)}`);

  return (
    <div className="mt-3">
      <div className="relative h-8" data-testid="trend-chart">
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 size-full"
          preserveAspectRatio="none"
          viewBox={`0 0 100 ${TREND_CHART_HEIGHT}`}
        >
          <polygon
            className={getSignalAreaClass(signalName)}
            points={[`0,${TREND_CHART_HEIGHT}`, ...coordinates, `100,${TREND_CHART_HEIGHT}`].join(' ')}
          />
          <polyline
            fill="none"
            stroke={color}
            strokeWidth={1.2}
            vectorEffect="non-scaling-stroke"
            points={coordinates.join(' ')}
          />
        </svg>
        {points.map(point => {
          const label = trendPointLabel(point);
          return (
            <Tooltip key={point.snapshotId}>
              <TooltipTrigger
                aria-label={label}
                className="group absolute size-2 -translate-1/2"
                style={{ left: `${x(point)}%`, top: `${(y(point) / TREND_CHART_HEIGHT) * 100}%` }}
              >
                {/* The point's mark, drawn in the series color; it grows while pointed at. */}
                <svg
                  aria-hidden
                  viewBox="0 0 8 8"
                  className="block size-full transition-transform group-hover:scale-150 motion-reduce:transition-none"
                >
                  <circle cx="4" cy="4" r="4" fill={color} />
                </svg>
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
      <div className="mt-1 flex justify-between">
        <Txt tone="muted" as="span" variant="caption">
          {formatSnapshotDate(firstPoint.startedAt)}
        </Txt>
        <Txt tone="muted" as="span" variant="caption">
          {formatSnapshotDate(lastPoint.startedAt)}
        </Txt>
      </div>
    </div>
  );
}
