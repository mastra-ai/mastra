import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Area,
  AreaChart,
  ComposedChart,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { Button } from '../../../ds/components/Button';
import { Txt } from '../../../ds/components/Txt';
import { overlaySurfaceStyle } from '../../../ds/primitives/raised-surface';
import type { ExtractedOmMarker } from '../lib/extract-markers';
import { tToTimestampMs } from '../lib/replay-selection';
import type { TDomain } from '../lib/timeline';
import { tToTimestamp } from '../lib/timeline';
import type { MemoryMessage, OMHistoryRecord } from '../types';
import {
  getAreaRowYMax,
  isEventPoint,
  toActiveObservationData,
  toBufferedObservationData,
  toCombinedRowData,
  toContextData,
  toEventData,
  toMessageData,
  toSelectedT,
} from './flame-graph-data';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { formatDate } from '@/utils/date-format';

export interface ZoomRange {
  left: number;
  right: number;
}

interface FlameGraphProps {
  omRecords: OMHistoryRecord[];
  markers: ExtractedOmMarker[];
  messages: MemoryMessage[];
  tDomain: TDomain;
  observationThreshold?: number;
  reflectionThreshold?: number;
  onSelectTimestamp?: (timestamp: number | null) => void;
  /**
   * Controlled zoom range (epoch ms). When provided together with
   * `onZoomRangeChange`, the caller owns the range and the graph becomes a
   * controlled component; otherwise the range is managed internally.
   */
  zoomRange?: ZoomRange;
  onZoomRangeChange?: (range: ZoomRange) => void;
}

type RechartsClickState = { activeLabel?: string | number } | null | undefined;

const MSG_COLOR = 'var(--chart-green)';
const OBS_COLOR = 'var(--chart-amber)';
const REFLECT_COLOR = 'var(--chart-pink)';

function TimeAxis({ domain }: { domain: TDomain }) {
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <div className="grid grid-cols-[6rem_1fr] items-center">
      <div className="flex items-center self-stretch border-r border-border pl-3">
        <Txt variant="meta" tone="muted">
          Time
        </Txt>
      </div>
      <div className="flex justify-between px-1 py-1.5">
        {ticks.map(t => (
          <Txt tone="muted" key={t} as="span" variant="meta" font="mono">
            {formatDate(tToTimestamp(t, domain), 'date-time-seconds', { timeZone: 'UTC' })}
          </Txt>
        ))}
      </div>
    </div>
  );
}

export function FlameTooltip({
  active,
  payload,
  domain,
  showValue,
}: {
  active?: boolean;
  payload?: Array<{ value: unknown; name: string; payload?: { t?: number } }>;
  domain?: TDomain;
  showValue?: boolean;
}) {
  if (!active || !payload?.length) return null;
  const t = payload[0]?.payload?.t;
  const time =
    domain != null && t != null ? formatDate(tToTimestamp(t, domain), 'date-time-seconds', { timeZone: 'UTC' }) : null;
  const visibleEntries = payload.filter(entry => entry.name !== 't' && entry.name !== 'time' && entry.value != null);

  if (showValue) {
    return (
      <div className={`${overlaySurfaceStyle} flex flex-col gap-0.5 rounded px-2 py-1.5 tabular-nums`}>
        {time && (
          <div className="flex items-center justify-between gap-3">
            <Txt as="span" variant="meta" tone="muted">
              time
            </Txt>
            <Txt as="span" variant="meta" font="mono" tone="ink">
              {time}
            </Txt>
          </div>
        )}
        {visibleEntries.map(entry => (
          <div key={entry.name} className="flex items-center justify-between gap-3">
            <Txt as="span" variant="meta" tone="muted">
              {entry.name}
            </Txt>
            <Txt as="span" variant="meta" tone="ink">
              {typeof entry.value === 'number' ? Math.round(entry.value).toLocaleString() : String(entry.value)}
            </Txt>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className={`${overlaySurfaceStyle} flex rounded px-2 py-1`}>
      {time && (
        <Txt as="span" variant="meta" font="mono" tone="ink">
          {time}
        </Txt>
      )}
    </div>
  );
}

interface AreaRowProps {
  label: string;
  data: Array<{ t: number; [k: string]: unknown }>;
  dataKey: string;
  color: string;
  gradientId: string;
  domain: TDomain;
  zoomDomain: [number, number];
  threshold?: number;
}

function AreaRow({ label, data, dataKey, color, gradientId, domain, zoomDomain, threshold }: AreaRowProps) {
  const yMax = getAreaRowYMax(data, dataKey, threshold);

  return (
    <div className="relative grid grid-cols-[6rem_1fr] items-center border-b border-border hover:z-10">
      <div className="flex items-center self-stretch border-r border-border pl-3">
        <Txt variant="meta" tone="muted">
          {label}
        </Txt>
      </div>
      <div>
        <ResponsiveContainer width="100%" height={32}>
          <AreaChart data={data} margin={{ top: 0, right: 0, bottom: 0, left: 0 }}>
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.35} />
                <stop offset="100%" stopColor={color} stopOpacity={0.03} />
              </linearGradient>
            </defs>
            <XAxis dataKey="t" type="number" domain={zoomDomain} allowDataOverflow hide />
            <YAxis type="number" domain={yMax != null ? [0, yMax] : undefined} hide />
            <Tooltip content={<FlameTooltip domain={domain} showValue />} cursor={{ stroke: 'var(--border)' }} />
            <Area
              type="linear"
              dataKey={dataKey}
              stroke={color}
              strokeWidth={1}
              fill={`url(#${gradientId})`}
              isAnimationActive={false}
            />
            {threshold != null && <ReferenceLine y={threshold} stroke="var(--border-strong)" strokeDasharray="4 3" />}
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

interface EventRowProps {
  label: string;
  data: Array<{ t: number; event: number; [k: string]: unknown }>;
  color: string;
  height?: number;
  domain: TDomain;
  zoomDomain: [number, number];
}

function EventRow({ label, data, color, height = 32, domain, zoomDomain }: EventRowProps) {
  return (
    <div className="relative grid grid-cols-[6rem_1fr] items-center border-b border-border hover:z-10">
      <div className="flex items-center self-stretch border-r border-border pl-3">
        <Txt variant="meta" tone="muted">
          {label}
        </Txt>
      </div>
      <div>
        <ResponsiveContainer width="100%" height={height}>
          <ScatterChart margin={{ top: 0, right: 0, bottom: 0, left: 0 }}>
            <XAxis dataKey="t" type="number" domain={zoomDomain} allowDataOverflow hide />
            <YAxis dataKey="event" type="number" domain={[0, 2]} hide />
            <Tooltip content={<FlameTooltip domain={domain} />} cursor={false} />
            <Scatter
              data={data}
              fill={color}
              isAnimationActive={false}
              shape={(props: Record<string, unknown>) => {
                const cx = props.cx as number;
                return (
                  <g>
                    <rect x={cx - 6} y={0} width={12} height={height} fill="transparent" />
                    <rect x={cx - 1.5} y={0} width={3} height={height} fill={color} />
                  </g>
                );
              }}
            />
          </ScatterChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

interface CombinedRowProps {
  label: string;
  areaData: Array<Record<string, number>>;
  areaDataKey: string;
  eventData: Array<{ t: number; event: number; [k: string]: unknown }>;
  color: string;
  gradientId: string;
  domain: TDomain;
  zoomDomain: [number, number];
  threshold?: number;
  height?: number;
  onSelectT?: (t: number) => void;
}

function CombinedRow({
  label,
  areaData,
  areaDataKey,
  eventData,
  color,
  gradientId,
  domain,
  zoomDomain,
  threshold,
  height = 44,
  onSelectT,
}: CombinedRowProps) {
  const combinedData = toCombinedRowData(areaData, areaDataKey, eventData);

  return (
    <div className="relative grid grid-cols-[6rem_1fr] items-center border-b border-border hover:z-10">
      <div className="flex items-center self-stretch border-r border-border pl-3">
        <Txt variant="meta" tone="muted">
          {label}
        </Txt>
      </div>
      <div>
        <ResponsiveContainer width="100%" height={height}>
          <ComposedChart
            margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
            onClick={(state: RechartsClickState) => {
              const t = toSelectedT(state?.activeLabel);
              if (t != null && onSelectT) onSelectT(t);
            }}
            className={onSelectT ? 'cursor-pointer' : undefined}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.35} />
                <stop offset="100%" stopColor={color} stopOpacity={0.06} />
              </linearGradient>
            </defs>
            <XAxis dataKey="t" type="number" domain={zoomDomain} allowDataOverflow hide />
            <YAxis yAxisId="area" dataKey={areaDataKey} type="number" hide domain={[0, 'dataMax']} />
            <Tooltip content={<FlameTooltip domain={domain} showValue />} cursor={false} />
            <Area
              yAxisId="area"
              data={combinedData}
              type="linear"
              dataKey={areaDataKey}
              stroke={color}
              strokeWidth={1}
              fill={`url(#${gradientId})`}
              isAnimationActive={false}
              activeDot={{ r: 5, stroke: color, strokeWidth: 2, fill: 'var(--background)' }}
              dot={(props: Record<string, unknown>) =>
                isEventPoint(props.payload) ? (
                  <circle cx={props.cx as number} cy={props.cy as number} r={4} fill={color} />
                ) : (
                  <></>
                )
              }
            />
            {threshold != null && (
              <ReferenceLine yAxisId="area" y={threshold} stroke="var(--border-strong)" strokeDasharray="4 3" />
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function ZoomTrack({
  tDomain,
  zoomLeft,
  zoomRight,
  onZoomLeftChange,
  onZoomRightChange,
  onReset,
}: {
  tDomain: TDomain;
  zoomLeft: number;
  zoomRight: number;
  onZoomLeftChange: (ts: number) => void;
  onZoomRightChange: (ts: number) => void;
  onReset: () => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<'left' | 'right' | null>(null);

  const range = tDomain.tMax - tDomain.tMin;
  const leftPercent = range > 0 ? ((zoomLeft - tDomain.tMin) / range) * 100 : 0;
  const rightPercent = range > 0 ? ((zoomRight - tDomain.tMin) / range) * 100 : 100;

  const toTimestamp = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track) return null;
      const rect = track.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return tDomain.tMin + frac * (tDomain.tMax - tDomain.tMin);
    },
    [tDomain.tMin, tDomain.tMax],
  );

  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (!dragging.current) return;
      const ts = toTimestamp(e.clientX);
      if (ts == null) return;
      if (dragging.current === 'left') {
        onZoomLeftChange(Math.min(ts, zoomRight));
      } else {
        onZoomRightChange(Math.max(ts, zoomLeft));
      }
    };
    const onMouseUp = () => {
      dragging.current = null;
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [toTimestamp, zoomLeft, zoomRight, onZoomLeftChange, onZoomRightChange]);

  return (
    <div className="grid grid-cols-[6rem_1fr] items-center border-b border-border">
      <div className="flex items-center gap-1 self-stretch border-r border-border pl-3">
        <Txt variant="meta" tone="muted">
          Zoom
        </Txt>
        <Button variant="ghost" size="icon-sm" aria-label="Reset zoom" onClick={onReset}>
          <IconArrowRotateCounterClockwise />
        </Button>
      </div>
      <div
        ref={trackRef}
        data-zoom-track=""
        className="relative h-6 cursor-pointer select-none"
        onMouseDown={e => {
          const ts = toTimestamp(e.clientX);
          if (ts == null) return;
          e.preventDefault();
          const distLeft = Math.abs(ts - zoomLeft);
          const distRight = Math.abs(ts - zoomRight);
          if (distLeft <= distRight) {
            onZoomLeftChange(Math.min(ts, zoomRight));
            dragging.current = 'left';
          } else {
            onZoomRightChange(Math.max(ts, zoomLeft));
            dragging.current = 'right';
          }
        }}
      >
        <div
          data-zoom-part="before"
          className="absolute inset-y-0 left-0 bg-background/60"
          style={{ width: `${leftPercent}%` }}
        />
        <div
          data-zoom-part="band"
          className="absolute inset-y-0 border-y border-surface-rim bg-fill-subtle"
          style={{ left: `${leftPercent}%`, right: `${100 - rightPercent}%` }}
        />
        <div
          data-zoom-part="after"
          className="absolute inset-y-0 right-0 bg-background/60"
          style={{ width: `${100 - rightPercent}%` }}
        />
        <div
          data-zoom-handle="left"
          className="absolute inset-y-0 w-1 cursor-col-resize bg-foreground/50 hover:bg-foreground"
          style={{ left: `${leftPercent}%`, transform: 'translateX(-50%)' }}
          onMouseDown={e => {
            e.preventDefault();
            e.stopPropagation();
            dragging.current = 'left';
          }}
        />
        <div
          data-zoom-handle="right"
          className="absolute inset-y-0 w-1 cursor-col-resize bg-foreground/50 hover:bg-foreground"
          style={{ left: `${rightPercent}%`, transform: 'translateX(-50%)' }}
          onMouseDown={e => {
            e.preventDefault();
            e.stopPropagation();
            dragging.current = 'right';
          }}
        />
      </div>
    </div>
  );
}

const FALLBACK_DOMAIN: TDomain = { tMin: 0, tMax: 1 };

export function FlameGraph({
  omRecords,
  markers,
  messages,
  tDomain: tDomainProp,
  observationThreshold,
  reflectionThreshold,
  onSelectTimestamp,
  zoomRange,
  onZoomRangeChange,
}: FlameGraphProps) {
  const domain = tDomainProp ?? FALLBACK_DOMAIN;

  const handleSelectT = useCallback(
    (t: number) => {
      onSelectTimestamp?.(tToTimestampMs(t, domain));
    },
    [onSelectTimestamp, domain],
  );

  const isControlled = zoomRange != null && onZoomRangeChange != null;
  const [internalZoomLeft, setInternalZoomLeft] = useState<number>(domain.tMin);
  const [internalZoomRight, setInternalZoomRight] = useState<number>(domain.tMax);

  // Reset the internal (uncontrolled) range whenever the domain changes.
  // Controlled callers own resetting via `onZoomRangeChange`.
  useEffect(() => {
    if (isControlled) return;
    setInternalZoomLeft(domain.tMin);
    setInternalZoomRight(domain.tMax);
  }, [domain.tMin, domain.tMax, isControlled]);

  const zoomLeft = isControlled ? zoomRange.left : internalZoomLeft;
  const zoomRight = isControlled ? zoomRange.right : internalZoomRight;

  const setZoomLeft = useCallback(
    (ts: number) => {
      if (isControlled) onZoomRangeChange({ left: ts, right: zoomRight });
      else setInternalZoomLeft(ts);
    },
    [isControlled, onZoomRangeChange, zoomRight],
  );
  const setZoomRight = useCallback(
    (ts: number) => {
      if (isControlled) onZoomRangeChange({ left: zoomLeft, right: ts });
      else setInternalZoomRight(ts);
    },
    [isControlled, onZoomRangeChange, zoomLeft],
  );

  const resetZoom = useCallback(() => {
    if (isControlled) onZoomRangeChange({ left: domain.tMin, right: domain.tMax });
    else {
      setInternalZoomLeft(domain.tMin);
      setInternalZoomRight(domain.tMax);
    }
  }, [isControlled, onZoomRangeChange, domain.tMin, domain.tMax]);

  const range = domain.tMax - domain.tMin;
  const zoomTLeft = range > 0 ? (zoomLeft - domain.tMin) / range : 0;
  const zoomTRight = range > 0 ? (zoomRight - domain.tMin) / range : 1;
  const zoomDomain: [number, number] = [zoomTLeft, zoomTRight];

  const messageData = useMemo(() => toMessageData(messages, domain), [messages, domain]);
  const contextData = useMemo(() => toContextData(omRecords, markers, domain), [omRecords, markers, domain]);
  const activeObservationData = useMemo(
    () => toActiveObservationData(omRecords, markers, domain),
    [omRecords, markers, domain],
  );
  const bufferedObservationData = useMemo(() => toBufferedObservationData(markers, domain), [markers, domain]);
  const eventData = useMemo(() => toEventData(omRecords, domain), [omRecords, domain]);

  const hasData =
    messageData.length > 0 || contextData.length > 0 || activeObservationData.length > 0 || eventData.length > 0;

  if (!hasData) return null;

  return (
    <div className="flex flex-col pr-2 pb-2 [&_.recharts-surface]:outline-none">
      <CombinedRow
        label="Messages"
        areaData={contextData}
        areaDataKey="pendingMessageTokens"
        eventData={messageData}
        color={MSG_COLOR}
        gradientId="grad-messages"
        domain={domain}
        zoomDomain={zoomDomain}
        threshold={observationThreshold}
        onSelectT={onSelectTimestamp ? handleSelectT : undefined}
      />

      <CombinedRow
        label="Observations"
        areaData={activeObservationData}
        areaDataKey="observationTokenCount"
        eventData={eventData}
        color={OBS_COLOR}
        gradientId="grad-observations"
        domain={domain}
        zoomDomain={zoomDomain}
        threshold={reflectionThreshold}
        onSelectT={onSelectTimestamp ? handleSelectT : undefined}
      />

      {bufferedObservationData.length > 0 && (
        <AreaRow
          label="Buffered obs"
          data={bufferedObservationData}
          dataKey="bufferedObservationTokenCount"
          color={REFLECT_COLOR}
          gradientId="grad-buffered-obs"
          domain={domain}
          zoomDomain={zoomDomain}
          threshold={reflectionThreshold}
        />
      )}

      {eventData.length > 0 && (
        <EventRow label="Events" data={eventData} color={REFLECT_COLOR} domain={domain} zoomDomain={zoomDomain} />
      )}

      <TimeAxis domain={domain} />

      <ZoomTrack
        tDomain={domain}
        zoomLeft={zoomLeft}
        zoomRight={zoomRight}
        onZoomLeftChange={setZoomLeft}
        onZoomRightChange={setZoomRight}
        onReset={resetZoom}
      />
    </div>
  );
}
