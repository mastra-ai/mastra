import { EntityType, SpanType } from '@mastra/core/observability';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import { expect, waitFor } from 'storybook/test';

import type { LightSpanRecord } from '../../types';
import { SpanDataPanel } from '../span-data-panel';
import { TracePanel } from './index';
import type { TracePanelFrameProps, TraceSpanView } from './index';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { TooltipProvider } from '@/ds/components/Tooltip';

const traceStart = new Date('2026-06-01T10:00:00.000Z').getTime();
const at = (ms: number) => new Date(traceStart + ms).toISOString();

const rootSpan: LightSpanRecord = {
  traceId: 'a3f9c2e1b7d04e5f',
  spanId: 'root',
  parentSpanId: null,
  name: "agent run: 'weather-agent'",
  spanType: SpanType.AGENT_RUN,
  isEvent: false,
  entityType: 'agent',
  entityId: 'weather-agent',
  entityName: 'Weather Agent',
  startedAt: at(0),
  endedAt: at(2340),
  createdAt: at(0),
  updatedAt: at(2340),
};

const childSpan = (
  spanId: string,
  parentSpanId: string,
  name: string,
  spanType: SpanType,
  start: number,
  end: number,
): LightSpanRecord => ({
  ...rootSpan,
  spanId,
  parentSpanId,
  name,
  spanType,
  startedAt: at(start),
  endedAt: at(end),
});

function traceSpans(root: LightSpanRecord): LightSpanRecord[] {
  return [
    root,
    childSpan('gen-1', 'root', 'llm: gpt-4o-mini', SpanType.MODEL_GENERATION, 20, 1400),
    childSpan('tool-1', 'gen-1', "tool: 'get-weather'", SpanType.TOOL_CALL, 400, 1100),
    childSpan('gen-2', 'root', 'llm: gpt-4o-mini', SpanType.MODEL_GENERATION, 1420, 2320),
  ];
}

const usage = { inputTokens: 12_400, outputTokens: 860, estimatedCost: 0.0042, costUnit: 'usd' };

interface StoryPanelProps {
  spans: LightSpanRecord[];
  variant?: TracePanelFrameProps['variant'];
  spanView?: TraceSpanView;
  streamed?: boolean;
  keepSpan?: boolean;
}

/**
 * Every part of the panel, each in its slot. The data comes from the story, as it would from any host:
 * nothing inside the panel fetches.
 */
/** Counts how often the span column mounts its content, for stories that check it never does. */
const spanMounts = { count: 0 };
function CountSpanMounts() {
  useEffect(() => {
    spanMounts.count += 1;
  }, []);
  return null;
}

function FullComposition({ spans, variant, spanView, streamed, keepSpan }: StoryPanelProps) {
  const [traceId, setTraceId] = useState<string | undefined>(rootSpan.traceId);
  return (
    <TracePanel
      traceId={traceId}
      spans={spans}
      spanView={spanView}
      keepSpan={keepSpan}
      onClose={() => setTraceId(undefined)}
      // The story's own navigation: any host opens things through callbacks, here a no-op.
      navigation={{ onOpenAgent: () => {}, onOpenWorkflow: () => {}, onOpenTrace: () => {}, onOpenTool: () => {} }}
    >
      <TracePanel.Frame
        variant={variant}
        header={
          <TracePanel.Header
            navigation={<TracePanel.Navigation onPrevious={() => {}} onNext={() => {}} />}
            title={<TracePanel.TraceId />}
            meta={
              <TracePanel.Meta
                entity={<TracePanel.Entity />}
                status={<TracePanel.Status />}
                stats={<TracePanel.Stats usage={usage} />}
              />
            }
            actions={variant !== 'inline' && <TracePanel.CloseButton />}
          />
        }
        toolbar={
          <TracePanel.Toolbar
            end={
              <>
                <TracePanel.DatasetButton onSaveAsDatasetItem={() => {}} />
                <TracePanel.OpenPageButton />
                <TracePanel.DownloadButton onDownload={async () => {}} />
              </>
            }
          >
            <TracePanel.Scores count={0} action={<TracePanel.ScoreButton />}>
              <p className="p-3 text-label text-muted-foreground">The host renders its scores here.</p>
            </TracePanel.Scores>
          </TracePanel.Toolbar>
        }
        body={
          <TracePanel.Body
            side={
              <TracePanel.Side>
                <TracePanel.SideView value="feedback" count={2}>
                  <p className="text-label text-muted-foreground">The host renders its feedback here.</p>
                </TracePanel.SideView>
              </TracePanel.Side>
            }
            main={
              <TracePanel.Main
                toolbar={
                  <TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />
                }
                notices={<TracePanel.RootError />}
                spans={
                  <TracePanel.Spans
                    streamingTimings={streamed ? { timeToFirstChunkMs: 1830, timeToFirstTokenMs: 210 } : undefined}
                  />
                }
              />
            }
            span={
              <>
                <CountSpanMounts />
                <TracePanel.SpanDetail span={undefined}>
                  <SpanDataPanel.Tab value="details">
                    <SpanDataPanel.Details />
                  </SpanDataPanel.Tab>
                </TracePanel.SpanDetail>
              </>
            }
          />
        }
        dialogs={
          <TracePanel.ScoreDialog>
            <TracePanel.ScorerPicker scorers={{}} onTriggerScorer={async () => {}} />
          </TracePanel.ScoreDialog>
        }
      />
    </TracePanel>
  );
}

const meta = {
  title: 'Domains/Traces/TracePanel',
  component: FullComposition,
  decorators: [
    Story => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
  },
  args: {
    spans: traceSpans(rootSpan),
  },
} satisfies Meta<typeof FullComposition>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Drawer: Story = {};

export const Inline: Story = {
  args: { variant: 'inline' },
  render: args => (
    <div className="h-screen">
      <FullComposition {...args} />
    </div>
  ),
};

export const Running: Story = {
  args: { spans: traceSpans({ ...rootSpan, endedAt: null }) },
};

export const Failed: Story = {
  args: { spans: traceSpans({ ...rootSpan, error: { message: 'Weather API returned 503' } }) },
};

/** The second generation's inference started at 1.62s and sent its first chunk at 1.83s. */
export const StreamedOnTimeline: Story = {
  args: { spanView: 'timeline', streamed: true },
};

/** Only the slots a host fills render: here, no side column, no toolbar and a trimmed header. */
export const Minimal: Story = {
  render: args => (
    <TracePanel traceId={rootSpan.traceId} spans={args.spans} onClose={() => {}}>
      <TracePanel.Frame
        header={<TracePanel.Header title={<TracePanel.TraceId />} actions={<TracePanel.CloseButton />} />}
        body={<TracePanel.Body main={<TracePanel.Main spans={<TracePanel.Spans />} />} />}
      />
    </TracePanel>
  ),
};

/** A host drops its own elements in the slots, next to the parts or instead of them. */
export const HostElements: Story = {
  render: args => (
    <TracePanel traceId={rootSpan.traceId} spans={args.spans} onClose={() => {}}>
      <TracePanel.Frame
        banner={
          <Notice variant="info">
            <Notice.Message>Opened from a feedback review.</Notice.Message>
          </Notice>
        }
        header={
          <TracePanel.Header
            title={<TracePanel.TraceId />}
            actions={
              <>
                <Button size="sm" variant="ghost">
                  Share
                </Button>
                <TracePanel.CloseButton />
              </>
            }
          />
        }
        body={
          <TracePanel.Body
            side={<div className="p-4 text-label text-muted-foreground">A side column of the host's own.</div>}
            main={
              <TracePanel.Main
                toolbar={<TracePanel.SpansToolbar search={<TracePanel.Search />} />}
                spans={<TracePanel.Spans renderRowTrailing={() => <span className="text-muted-foreground">●</span>} />}
              />
            }
          />
        }
      />
    </TracePanel>
  ),
};

const workflowRoot: LightSpanRecord = {
  ...rootSpan,
  name: "workflow run: 'daily-report'",
  spanType: SpanType.WORKFLOW_RUN,
  entityType: EntityType.WORKFLOW_RUN,
  entityId: 'daily-report',
  entityName: 'Daily report',
};

/** The rendered width of a trace column, or `undefined` when it is not mounted. */
const columnWidth = (canvasElement: HTMLElement, id: string) =>
  canvasElement.querySelector<HTMLElement>(`#${id}`)?.getBoundingClientRect().width;

/**
 * A kept span column in a drawer too narrow for it (a wide drawer at a 960px viewport): it stays closed
 * until a span opens, so the timeline keeps its full grid.
 */
export const KeptSpanColumnNarrow: Story = {
  args: { spans: traceSpans(workflowRoot), variant: 'inline', spanView: 'timeline', keepSpan: true },
  render: args => (
    <div className="h-screen w-[768px]">
      <FullComposition {...args} />
    </div>
  ),
  beforeEach: () => {
    spanMounts.count = 0;
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(columnWidth(canvasElement, 'trace-main')).toBeGreaterThan(0));
    await expect(columnWidth(canvasElement, 'trace-span')).toBeUndefined();
    await expect(columnWidth(canvasElement, 'trace-main')).toBeGreaterThanOrEqual(384);
    // Not even mounted for a frame before the body was measured.
    await expect(spanMounts.count).toBe(0);
  },
};

/** The same kept column where the drawer has room: it shows beside the timeline, which keeps its grid. */
export const KeptSpanColumnWide: Story = {
  ...KeptSpanColumnNarrow,
  render: args => (
    <div className="h-screen w-[1400px]">
      <FullComposition {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(columnWidth(canvasElement, 'trace-span')).toBeGreaterThan(0));
    await expect(columnWidth(canvasElement, 'trace-main')).toBeGreaterThanOrEqual(384);
  },
};

/**
 * Resizing the drawer across the width the kept column needs: it drops and returns with no errors. A
 * layout the library queued for three columns must not be applied once the span column has gone.
 */
export const KeptSpanColumnResize: Story = {
  ...KeptSpanColumnNarrow,
  render: args => (
    <div data-resize-host className="h-screen" style={{ width: 1400 }}>
      <FullComposition {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const errors: string[] = [];
    // The browser reports a ResizeObserver loop as an error event while the drawer resizes; it is benign.
    const onError = (event: ErrorEvent) => {
      if (!event.message.startsWith('ResizeObserver loop')) errors.push(event.message);
    };
    window.addEventListener('error', onError);
    try {
      const host = canvasElement.querySelector<HTMLElement>('[data-resize-host]');
      if (!host) throw new Error('resize host not rendered');
      await waitFor(() => expect(columnWidth(canvasElement, 'trace-span')).toBeGreaterThan(0));
      for (const width of [768, 1400, 960, 1400]) {
        host.style.width = `${width}px`;
        await waitFor(() =>
          width >= 1400
            ? expect(columnWidth(canvasElement, 'trace-span')).toBeGreaterThan(0)
            : expect(columnWidth(canvasElement, 'trace-span')).toBeUndefined(),
        );
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await expect(columnWidth(canvasElement, 'trace-main')).toBeGreaterThanOrEqual(384);
      await expect(errors).toEqual([]);
    } finally {
      window.removeEventListener('error', onError);
    }
  },
};
