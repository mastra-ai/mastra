import { useTraceInsight } from './hooks';
import { signalLabel } from './signal-formatting';
import type { TraceInsightResponse } from './types';
import { useTraceIntelligence } from './use-trace-intelligence';
import { Button } from '@/ds/components/Button';
import { Metadata } from '@/ds/components/Metadata';
import { SkeletonRows } from '@/ds/components/Skeleton/skeleton-rows';
import { Txt } from '@/ds/components/Txt';
import { IconChevronLeftMedium } from '@/ds/icons/central/IconChevronLeftMedium';
import { TraceIcon } from '@/ds/icons/TraceIcon';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { textStyle } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

interface TraceInsightViewProps {
  traceId: string;
  onBack: () => void;
}

export function TraceInsightView({ traceId, onBack }: TraceInsightViewProps) {
  const { LinkComponent, getTraceHref } = useTraceIntelligence();
  const insightQuery = useTraceInsight(traceId);

  return (
    <div className="grid content-start gap-6">
      <div className="flex items-center justify-between gap-3">
        <Button icon={<IconChevronLeftMedium />} size="sm" onClick={onBack}>
          Back to examples
        </Button>
        <Button icon={<TraceIcon />} render={<LinkComponent href={getTraceHref(traceId)} />} size="sm">
          Open full trace
        </Button>
      </div>
      {insightQuery.isPending && <SkeletonRows label="Loading trace insight" />}
      {insightQuery.isError && <Txt className="text-destructive-foreground">Unable to load the trace insight.</Txt>}
      {insightQuery.data && <TraceInsightBody insight={insightQuery.data} />}
    </div>
  );
}

type ObservationSeverity = 'info' | 'success' | 'problem';

interface ParsedObservation {
  severity?: ObservationSeverity;
  kind?: string;
  text: string;
}

function isObservationSeverity(value: string): value is ObservationSeverity {
  return value === 'info' || value === 'success' || value === 'problem';
}

/**
 * Trace summaries prefix each observation with a machine-readable
 * `severity=… | kind=… |` header (see the trace-summary prompt). Strip it for
 * display and keep the parts so the UI can render them as visual cues, the
 * same way the observational-memory views parse their emoji markers out of
 * the raw text.
 */
function parseTraceObservation(observation: string): ParsedObservation {
  const match = observation.match(/^severity=(\w+)\s*\|\s*kind=(\w+)\s*\|\s*/);
  if (!match) return { text: observation };
  const [prefix, severity, kind] = match;
  return {
    severity: severity !== undefined && isObservationSeverity(severity) ? severity : undefined,
    kind,
    text: observation.slice(prefix.length),
  };
}

const OBSERVATION_SEVERITY_CARD: Record<ObservationSeverity, string> = {
  info: raisedSurfaceStyle,
  success: 'border border-success-edge bg-success-subtle',
  problem: 'border border-destructive-edge bg-destructive-subtle',
};

function ObservationItem({ observation }: { observation: string }) {
  const { severity, kind, text } = parseTraceObservation(observation);

  return (
    <li className={`rounded-md p-3 ${OBSERVATION_SEVERITY_CARD[severity ?? 'info']}`}>
      {kind !== undefined && (
        <Txt variant="meta" tone="muted" className="uppercase">
          <Metadata>
            {severity === 'problem' && <Metadata.Item className="text-destructive-foreground">problem</Metadata.Item>}
            <Metadata.Item>{kind}</Metadata.Item>
          </Metadata>
        </Txt>
      )}
      <Txt as="p" variant="body" tone="ink" className={kind === undefined ? '' : 'mt-1'}>
        {text}
      </Txt>
    </li>
  );
}

function TraceInsightBody({ insight }: { insight: TraceInsightResponse }) {
  const { signalCatalog } = useTraceIntelligence();
  return (
    <>
      {insight.summary === undefined ? (
        <Txt tone="muted">No insight available yet for this trace.</Txt>
      ) : (
        <section aria-labelledby="trace-insight-summary-heading">
          <Txt as="h2" variant="eyebrow" tone="muted" id="trace-insight-summary-heading">
            Trace summary
          </Txt>
          <Txt tone="ink" className="mt-3">
            {insight.summary.summary}
          </Txt>
          {insight.summary.currentTask !== undefined && (
            <dl className="mt-4">
              <dt className={textStyle({ tone: 'muted', variant: 'body' })}>Current task</dt>
              <dd className={cn(textStyle({ tone: 'ink', variant: 'body' }), 'mt-1')}>{insight.summary.currentTask}</dd>
            </dl>
          )}
          {insight.summary.degenerate === true && (
            <Txt className="mt-4 text-destructive-foreground">This trace was flagged as degenerate or looping.</Txt>
          )}
          {insight.summary.observations.length > 0 && (
            <>
              <Txt
                as="h3"
                variant="eyebrow"
                tone="muted"

                id="trace-insight-observations-heading"
                className="mt-4"
              >
                Observations
              </Txt>
              <ul aria-labelledby="trace-insight-observations-heading" className="mt-3 space-y-2">
                {insight.summary.observations.map((observation, index) => (
                  <ObservationItem key={`${observation}:${index}`} observation={observation} />
                ))}
              </ul>
            </>
          )}
        </section>
      )}
      {insight.signals.length > 0 && (
        <section aria-labelledby="trace-insight-signals-heading">
          <Txt as="h2" variant="eyebrow" tone="muted" id="trace-insight-signals-heading">
            Trace signal summaries
          </Txt>
          <ul className="mt-3 space-y-3">
            {insight.signals.map(signal => (
              <li key={signal.signalName} className={cn(raisedSurfaceStyle, 'rounded-md p-3')}>
                <Txt as="p" variant="body" tone="muted">
                  {signalLabel(signalCatalog, signal.signalName)}
                </Txt>
                <Txt as="p" variant="body" tone="ink" className="mt-1">
                  {signal.signalText}
                </Txt>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
