import type { EntityLearningProgressResponse, SignalCatalogEntry } from '@mastra/client-js';
import type { CSSProperties, ReactNode } from 'react';

import { Button } from '../../../ds/components/Button';
import { Card, CardContent } from '../../../ds/components/Card';
import type { LinkComponent } from '../../../ds/types/link-component';
import { getSignalBadgeVariant, getSignalColor } from '../signal-colors';
import { BUILT_IN_SIGNAL_CATALOG, orderedSignals, signalDescription, signalLabel } from '../signal-formatting';
import { Badge } from '@/ds/components/Badge';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';
import { IconChip } from '@/ds/icons/central/IconChip';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { TraceIcon } from '@/ds/icons/TraceIcon';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { textStyle } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

const traceRows = [
  ['chat.completion', '1.2s'],
  ['tool.search_docs', '340ms'],
  ['workflow.support', '2.8s'],
];

const SIGNAL_STATUS_LABEL: Record<SignalCatalogEntry['status'], string> = {
  collecting: 'Collecting',
  processing: 'Processing',
  ready: 'Ready',
};

const signalStyle = (label: string): CSSProperties => ({
  color: getSignalColor(label),
});

const PipelineConnector = () => (
  <div aria-hidden="true" className="relative hidden h-full items-center lg:flex">
    <div className="w-full border-t border-dashed border-border" />
    <span className="absolute left-1/2 size-2.5 -translate-x-1/2 rounded-full bg-brand-green-indicator" />
  </div>
);

export type TraceIntelligenceProgress = EntityLearningProgressResponse;

export type SignalsEmptyStateProps = {
  actionSlot?: ReactNode;
  LinkComponent?: LinkComponent;
  progress?: TraceIntelligenceProgress;
  signalCatalog?: readonly SignalCatalogEntry[];
  isRangeEmpty?: boolean;
};

function formatNumber(value: number) {
  return new Intl.NumberFormat('en-US').format(value);
}

function statusCopy(progress?: TraceIntelligenceProgress, isRangeEmpty?: boolean) {
  if (isRangeEmpty) {
    return {
      title: 'No Trace Intelligence themes in this date range.',
      body: 'Choose a wider snapshot date range, or wait for newly processed traces to form recurring themes.',
    };
  }
  if (!progress || progress.status === 'collecting') {
    return {
      title: 'Collecting traces for Trace Intelligence.',
      body: 'Trace Intelligence starts grouping recurring patterns after your deployed agents send enough completed traces.',
    };
  }
  if (progress.status === 'ready') {
    return {
      title: 'Trace Intelligence themes are ready.',
      body: 'Select at least two available trace signal types to see how goals, outcomes, behaviors, and sentiment connect.',
    };
  }
  return {
    title: 'Analyzing traces for Trace Intelligence.',
    body: 'Trace signals have started processing. Themes appear after enough generated and embedded trace signals form recurring patterns.',
  };
}

function ProgressSummary({ progress }: { progress: TraceIntelligenceProgress }) {
  const catalog = progress.signalCatalog ?? BUILT_IN_SIGNAL_CATALOG;
  const enabledSignalCount = catalog.filter(signal => signal.enabled).length;
  const readySignalCount = catalog.filter(signal => signal.enabled && signal.status === 'ready').length;
  return (
    <dl className="mt-4 grid gap-2 sm:grid-cols-3">
      <div className={cn(raisedSurfaceStyle, 'rounded-md px-3 py-2')}>
        <dt className={textStyle({ tone: 'muted', variant: 'caption' })}>Traces analyzed</dt>
        <dd className={cn(textStyle({ tone: 'ink', variant: 'heading' }), 'mt-1')}>
          {formatNumber(progress.traceCount)}
        </dd>
      </div>
      <div className={cn(raisedSurfaceStyle, 'rounded-md px-3 py-2')}>
        <dt className={textStyle({ tone: 'muted', variant: 'caption' })}>Trace signal types ready</dt>
        <dd className={cn(textStyle({ tone: 'ink', variant: 'heading' }), 'mt-1')}>
          {progress.signalCatalog ? readySignalCount : progress.availableSignals.length} of {enabledSignalCount}
        </dd>
      </div>
      <div className={cn(raisedSurfaceStyle, 'rounded-md px-3 py-2')}>
        <dt className={textStyle({ tone: 'muted', variant: 'caption' })}>Status</dt>
        <dd className={cn(textStyle({ tone: 'ink', variant: 'heading' }), 'mt-1 capitalize')}>{progress.status}</dd>
      </div>
    </dl>
  );
}

function SignalProgressList({ progress }: { progress?: TraceIntelligenceProgress }) {
  if (!progress) return null;

  const catalog = progress.signalCatalog ?? BUILT_IN_SIGNAL_CATALOG;
  return (
    <ul aria-label="Trace signal processing progress" className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
      {orderedSignals(
        catalog,
        catalog.filter(signal => signal.enabled).map(signal => signal.name),
      ).map(signalName => {
        const value = progress.signals[signalName] ?? { generated: 0, embedded: 0 };
        const catalogEntry = catalog.find(signal => signal.name === signalName);
        const label = signalLabel(catalog, signalName);
        const isReady = catalogEntry ? catalogEntry.status === 'ready' : progress.availableSignals.includes(signalName);
        return (
          <li className="rounded-md bg-nested px-3 py-2" key={signalName}>
            <div className="flex items-center justify-between gap-2">
              <Txt as="span" variant="subheading" style={signalStyle(signalName)}>
                {label}
              </Txt>
              <Txt as="span" variant="caption" tone="muted">
                {isReady ? 'Themes ready' : 'Processing'}
              </Txt>
            </div>
            <Txt variant="caption" tone="muted" className="mt-1">
              <Metadata>
                <Metadata.Item>{formatNumber(value.generated)} generated</Metadata.Item>
                <Metadata.Item>{formatNumber(value.embedded)} embedded</Metadata.Item>
              </Metadata>
            </Txt>
          </li>
        );
      })}
    </ul>
  );
}

export function PendingSignalProgress({
  progress,
  signalCatalog,
}: {
  progress?: TraceIntelligenceProgress;
  signalCatalog: readonly SignalCatalogEntry[];
}) {
  const catalog = progress?.signalCatalog ?? signalCatalog;
  const pendingSignals = catalog.filter(signal => signal.enabled && signal.status !== 'ready');
  if (pendingSignals.length === 0) return null;

  return (
    <section className="rounded-lg bg-nested p-4" aria-labelledby="pending-signals-heading">
      <Txt as="h2" variant="subheading" tone="ink" id="pending-signals-heading">
        Signals building themes
      </Txt>
      <Txt variant="caption" tone="muted" className="mt-1">
        Themes appear once enough new traces are analyzed, embedded, and clustered.
      </Txt>
      <ul aria-label="Pending trace signals" className="mt-3 grid gap-2 sm:grid-cols-2">
        {pendingSignals.map(signal => {
          const value = progress?.signals[signal.name] ?? { generated: 0, embedded: 0 };
          return (
            <li className={cn(raisedSurfaceStyle, 'rounded-md px-3 py-2')} key={signal.name}>
              <div className="flex items-center justify-between gap-2">
                <Txt font="body" as="span" variant="subheading" style={signalStyle(signal.name)}>
                  {signalLabel(catalog, signal.name)}
                </Txt>
                <Txt font="body" as="span" variant="caption" tone="muted">
                  {SIGNAL_STATUS_LABEL[signal.status]}
                </Txt>
              </div>
              {signalDescription(catalog, signal.name) ? (
                <Txt font="body" variant="caption" tone="muted" className="mt-1">
                  {signalDescription(catalog, signal.name)}
                </Txt>
              ) : null}
              <Txt font="body" variant="caption" tone="muted" className="mt-1">
                <Metadata>
                  <Metadata.Item>{formatNumber(value.generated)} generated</Metadata.Item>
                  <Metadata.Item>{formatNumber(value.embedded)} embedded</Metadata.Item>
                </Metadata>
              </Txt>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export const SignalsEmptyState = ({
  actionSlot,
  LinkComponent = 'a',
  progress,
  signalCatalog,
  isRangeEmpty,
}: SignalsEmptyStateProps) => {
  const copy = statusCopy(progress, isRangeEmpty);
  const catalog = signalCatalog ?? progress?.signalCatalog ?? BUILT_IN_SIGNAL_CATALOG;
  const enabledSignalNames = orderedSignals(
    catalog,
    catalog.filter(signal => signal.enabled).map(signal => signal.name),
  );
  const signalDefinitions = enabledSignalNames.map(name => ({
    key: name,
    label: signalLabel(catalog, name),
    description: signalDescription(catalog, name),
  }));

  return (
    <section className="min-h-full w-full bg-sidebar p-6 md:px-8 lg:px-12 xl:px-16">
      <div className="mx-auto w-full max-w-260">
        <header>
          <p className="flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2 rounded-full bg-brand-green-indicator" />
            <Txt as="span" variant="eyebrow" tone="muted">
              Trace Intelligence
            </Txt>
          </p>
          <Txt as="h1" variant="display" tone="ink" className="mt-2">
            Understand what drives every agent interaction
          </Txt>
          <Txt tone="muted" className="mt-2 max-w-180">
            Trace Intelligence groups recurring goals, outcomes, behaviors, and sentiment across completed traces.
          </Txt>
        </header>

        <div
          role="list"
          aria-label="Trace Intelligence analysis pipeline"
          className="mt-12 grid gap-4 lg:grid-cols-[17.5rem_4.5rem_17.5rem_4.5rem_minmax(0,1fr)] lg:gap-0"
        >
          <div role="listitem" className="min-h-50 p-4">
            <Txt as="h2" variant="heading" tone="ink">
              Traces
            </Txt>
            <Txt variant="caption" tone="muted" className="mt-0.5">
              Every agent interaction
            </Txt>
            <Txt variant="eyebrow" tone="muted" className="mt-4">
              Input
            </Txt>
            <div className="mt-2 space-y-2">
              {traceRows.map(([name, duration]) => (
                <div
                  className={cn(raisedSurfaceStyle, 'flex items-center justify-between rounded px-3 py-1.5')}
                  key={name}
                >
                  <Txt as="span" variant="meta" font="mono" tone="muted">
                    {name}
                  </Txt>
                  <Txt as="span" variant="meta" font="mono" tone="muted">
                    {duration}
                  </Txt>
                </div>
              ))}
            </div>
          </div>

          <PipelineConnector />

          <Card as="div" role="listitem" className="min-h-50" elevation="raised">
            <CardContent>
              <div className="flex flex-col items-center">
                <Txt as="h2" variant="heading" tone="ink" align="center">
                  Trace Intelligence
                </Txt>
                <Txt variant="caption" tone="muted" align="center" className="mt-0.5">
                  Finds recurring themes
                </Txt>
                <div
                  aria-hidden="true"
                  className="mt-4 flex size-14 items-center justify-center rounded-full border border-brand-green-indicator bg-fill-subtle"
                >
                  <IconChip tone="green" className="size-icon-md" />
                </div>
                <Txt variant="meta" tone="muted" align="center" className="mt-3 max-w-40">
                  Clusters similar trace signals into themes for each dimension
                </Txt>
              </div>
            </CardContent>
          </Card>

          <PipelineConnector />

          <div role="listitem" className="min-h-50 p-4">
            <Txt as="h2" variant="heading" tone="ink">
              Theme analysis
            </Txt>
            <Txt variant="caption" tone="muted" className="mt-0.5">
              How recurring patterns connect
            </Txt>
            <Txt variant="eyebrow" tone="muted" className="mt-4">
              Output
            </Txt>
            <div className="mt-3 flex flex-wrap gap-2">
              {signalDefinitions.map(signal => (
                <Badge key={signal.key} variant={getSignalBadgeVariant(signal.key)} emphasis="subtle" indicator="dot">
                  {signal.label}
                </Badge>
              ))}
            </div>
          </div>
        </div>

        <section className="mt-12" aria-labelledby="signal-definitions-heading">
          <Txt as="h2" variant="heading" tone="ink" id="signal-definitions-heading">
            What each trace signal means
          </Txt>
          <ul aria-label="Trace signal definitions" className="mt-4 grid gap-3 sm:grid-cols-2">
            {signalDefinitions.map(signal => (
              <li className="px-1 py-2" key={signal.key}>
                <Txt as="h3" variant="subheading" style={signalStyle(signal.key)}>
                  {signal.label}
                </Txt>
                {signal.description ? (
                  <Txt variant="caption" tone="muted" className="mt-1.5">
                    {signal.description}
                  </Txt>
                ) : null}
              </li>
            ))}
          </ul>
        </section>

        <aside className="mt-8 rounded-md bg-nested p-4">
          <div className="flex min-w-0 items-start gap-3">
            <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-warning-indicator" />
            <div className="min-w-0 flex-1">
              <Txt variant="caption" tone="muted">
                <Txt as="strong" variant="column" tone="ink">
                  {copy.title}
                </Txt>{' '}
                {copy.body}
              </Txt>
              {progress ? <ProgressSummary progress={progress} /> : null}
              <SignalProgressList progress={progress} />
            </div>
          </div>
          <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
            {actionSlot}
            <Button
              icon={<IconSquareArrowTopRight />}
              render={
                <a
                  href="https://mastra.ai/en/docs/mastra-platform/trace-intelligence"
                  target="_blank"
                  rel="noopener noreferrer"
                />
              }
              size="sm"
            >
              Read the docs<span className="sr-only"> (opens in new tab)</span>
            </Button>
            <Button icon={<TraceIcon />} render={<LinkComponent href="/traces" />} variant="primary" size="sm">
              View incoming traces
            </Button>
          </div>
        </aside>
      </div>
    </section>
  );
};
