import { useState } from 'react';

import { EXAMPLES_PAGE_SIZE, ExamplesPager } from './examples-pager';
import { useNoise, useNoiseExamples } from './hooks';
import { shareSentence } from './signal-formatting';
import type { ThemeSelection, ThemeSelectionStats } from './theme-drilldown-data';
import { TraceInsightView } from './trace-insight-view';
import type { TraceSignalName } from './types';
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/ds/components/Drawer';
import { Txt } from '@/ds/components/Txt';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

interface NoiseDetailPanelProps {
  entityId: string;
  entityType: string;
  snapshotId: string;
  signalName: TraceSignalName | undefined;
  filters?: ThemeSelection[];
  filteredStats?: ThemeSelectionStats;
  onClose: () => void;
}

export function NoiseDetailPanel({
  entityId,
  entityType,
  snapshotId,
  signalName,
  filters = [],
  filteredStats,
  onClose,
}: NoiseDetailPanelProps) {
  const filterKey = filters
    .map(filter => `${filter.signalName}:${filter.kind === 'theme' ? filter.themeId : 'noise'}`)
    .join(',');
  const examplesContextKey = `${snapshotId}:${signalName ?? ''}:${filterKey}`;
  const [examplesPage, setExamplesPage] = useState(() => ({ contextKey: examplesContextKey, offset: 0 }));
  const examplesOffset = examplesPage.contextKey === examplesContextKey ? examplesPage.offset : 0;
  const [insightTraceId, setInsightTraceId] = useState<string>();
  const noiseQuery = useNoise(entityId, entityType, signalName, snapshotId);
  const examplesQuery = useNoiseExamples(
    entityId,
    entityType,
    signalName,
    snapshotId,
    EXAMPLES_PAGE_SIZE,
    examplesOffset,
    filters,
  );

  return (
    <Drawer
      onOpenChange={open => {
        if (!open) {
          setExamplesPage({ contextKey: '', offset: 0 });
          setInsightTraceId(undefined);
          onClose();
        }
      }}
      open={signalName !== undefined}
      overlay="none"
      side="right"
      variant="floating"
    >
      <DrawerContent>
        <DrawerHeader divided>
          <DrawerTitle>Noise</DrawerTitle>
          <DrawerDescription className="sr-only">Noise details for the {signalName} trace signal</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          <div className="flex flex-col gap-6">
            {insightTraceId !== undefined && (
              <TraceInsightView traceId={insightTraceId} onBack={() => setInsightTraceId(undefined)} />
            )}
            {insightTraceId === undefined && (
              <>
                <section aria-labelledby="noise-summary-heading">
                  <Txt as="h2" variant="eyebrow" tone="muted" id="noise-summary-heading">
                    Summary
                  </Txt>
                  <Txt tone="ink" className="mt-3">
                    Noise contains trace signal summaries that did not consistently match a recurring theme in this
                    snapshot.
                  </Txt>
                  {noiseQuery.isPending && (
                    <Txt tone="muted" className="mt-4">
                      Loading noise details…
                    </Txt>
                  )}
                  {noiseQuery.isError && (
                    <Txt tone="destructive" className="mt-4">
                      Unable to load noise details.
                    </Txt>
                  )}
                  {noiseQuery.data && (
                    <Txt tone="ink" numeric className="mt-4">
                      {shareSentence(
                        filteredStats?.traceCount ?? noiseQuery.data.noise.traceCount,
                        filteredStats?.stageShare ?? noiseQuery.data.noise.coverage,
                      )}
                    </Txt>
                  )}
                </section>

                <section aria-labelledby="noise-examples-heading">
                  <Txt as="h2" variant="eyebrow" tone="muted" id="noise-examples-heading">
                    Example summaries
                  </Txt>
                  {examplesQuery.isPending && (
                    <Txt tone="muted" className="mt-3">
                      Loading examples…
                    </Txt>
                  )}
                  {examplesQuery.isError && (
                    <Txt tone="destructive" className="mt-3">
                      Unable to load examples.
                    </Txt>
                  )}
                  {examplesQuery.data && (
                    <>
                      {examplesQuery.data.examples.length === 0 ? (
                        <Txt tone="muted" className="mt-3">
                          No noise examples in this snapshot.
                        </Txt>
                      ) : (
                        <ul className="mt-3 space-y-3">
                          {examplesQuery.data.examples.map(example => (
                            <li key={example.traceId}>
                              <button
                                type="button"
                                aria-label={`View trace insight for ${example.signalText}`}
                                onClick={() => setInsightTraceId(example.traceId)}
                                className={cn(
                                  'text-foreground',
                                  raisedSurfaceStyle,
                                  'w-full cursor-pointer rounded-md state-layer p-3 text-left',
                                )}
                              >
                                <Txt as="span" variant="body" className="block">
                                  {example.signalText}
                                </Txt>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                      {noiseQuery.data && (
                        <ExamplesPager
                          traceCount={filteredStats?.traceCount ?? noiseQuery.data.noise.traceCount}
                          offset={examplesOffset}
                          onOffsetChange={offset => setExamplesPage({ contextKey: examplesContextKey, offset })}
                        />
                      )}
                    </>
                  )}
                </section>
              </>
            )}
          </div>
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}
