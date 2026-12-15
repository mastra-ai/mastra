import { EntityType, SpanType } from '@mastra/core/observability';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import type { LightSpanRecord } from '../../types';
import { SpanDataPanel } from '../span-data-panel';
import { TracePanel } from './index';
import type { TracePanelFrameProps, TraceSpanView } from './index';
import { Button } from '@/ds/components/Button';
import { DataPanel } from '@/ds/components/DataPanel';
import { Kbd } from '@/ds/components/Kbd';
import { Notice } from '@/ds/components/Notice';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { frameFillStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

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
  /** Sizes the drawer as the traces page does: fitting its header, and wider while a span is open. */
  widenOnSpan?: boolean;
  /** Docks a review card on the left of the trace's, as the platform does where annotations are on. */
  withReview?: boolean;
}

/** A floating card, as the drawer draws its own: rounded, raised over the page. */
const reviewFrameCard = cn('flex min-h-0 flex-col overflow-hidden rounded-xl p-px shadow-overlay', frameFillStyle);

// The review card's `w-96` and the `gap-4` beside it, on top of the trace's own width.
const REVIEW_ROOM = '25rem';

interface ReviewFrameProps {
  width: string;
  review: ReactNode;
  header: ReactNode;
  toolbar: ReactNode;
  body: ReactNode;
  dialogs: ReactNode;
}

/**
 * The platform's `TraceReviewFrame`: the drawer's own card steps back, and two cards sit in the drawer, the
 * review on the left of the trace. Being in the one drawer, the review stays usable over the backdrop. Where
 * the drawer is too narrow for both side by side, the review stacks above the trace.
 */
function ReviewFrame({ width, review, header, toolbar, body, dialogs }: ReviewFrameProps) {
  return (
    <TracePanel.Frame
      width={width}
      className="@container overflow-visible rounded-none bg-transparent p-0 shadow-none"
      body={
        <div className="flex min-h-0 flex-1 flex-col gap-4 @4xl:flex-row">
          <section
            aria-label="Reviews"
            className={cn(reviewFrameCard, 'max-h-[40%] shrink-0 @4xl:max-h-none @4xl:w-96')}
          >
            {review}
          </section>
          <section aria-label="Trace" className={cn(reviewFrameCard, 'min-w-0 flex-1')}>
            {header}
            {toolbar}
            {body}
          </section>
        </div>
      }
      dialogs={dialogs}
    />
  );
}

const FIELD_COUNT = 15;
const FAILURE_CAUSES = ['Timeout', 'Hallucination', 'Tool error', 'Bad prompt'];

/** The review card while the reader answers the project's fields, one at a time, as on the platform. */
function ReviewCard() {
  const [field, setField] = useState(1);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const toggle = (cause: string) =>
    setPicked(current => {
      const next = new Set(current);
      if (!next.delete(cause)) next.add(cause);
      return next;
    });

  return (
    <>
      <DataPanel.Header>
        <DataPanel.CloseButton label="Back to reviews" onClick={() => {}} />
        <DataPanel.Heading>Your review</DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.CloseButton icon="x" label="Close reviews" onClick={() => {}} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      <DataPanel.Content>
        <div className="grid content-start gap-4">
          <div className="grid gap-2">
            <Txt variant="caption" tone="muted">
              Field {field} of {FIELD_COUNT}
            </Txt>
            <div className="flex flex-wrap gap-1">
              {Array.from({ length: FIELD_COUNT }, (_, index) => index + 1).map(step => (
                <Button
                  key={step}
                  size="sm"
                  variant={step === field ? 'primary' : 'ghost'}
                  aria-current={step === field ? 'step' : undefined}
                  onClick={() => setField(step)}
                >
                  {step}
                </Button>
              ))}
            </div>
          </div>
          <div className="grid gap-1">
            <Txt variant="eyebrow" tone="muted">
              Pick any
            </Txt>
            <Txt as="h3" variant="subheading">
              Failure cause
            </Txt>
          </div>
          <div className="grid gap-2">
            {FAILURE_CAUSES.map((cause, index) => (
              <Button
                key={cause}
                variant={picked.has(cause) ? 'primary' : 'default'}
                aria-pressed={picked.has(cause)}
                onClick={() => toggle(cause)}
                align="start"
              >
                <Kbd size="xs">{index + 1}</Kbd>
                {cause}
              </Button>
            ))}
          </div>
          <div className="flex items-center justify-between">
            <Button size="sm" variant="ghost" disabled={field === 1} onClick={() => setField(field - 1)}>
              Back
            </Button>
            <Button size="sm" onClick={() => setField(Math.min(field + 1, FIELD_COUNT))}>
              Skip
            </Button>
          </div>
        </div>
      </DataPanel.Content>
    </>
  );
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

function FullComposition({ spans, variant, spanView, streamed, keepSpan, widenOnSpan, withReview }: StoryPanelProps) {
  const [traceId, setTraceId] = useState<string | undefined>(rootSpan.traceId);
  const [openSpanId, setOpenSpanId] = useState<string>();
  const traceWidth = openSpanId ? 'max(50%, 86rem)' : '56rem';

  const header = (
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
  );
  const toolbar = (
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
      <TracePanel.Feedback count={2}>
        <p className="text-label text-muted-foreground">The host renders its feedback here.</p>
      </TracePanel.Feedback>
    </TracePanel.Toolbar>
  );
  const body = (
    <TracePanel.Body
      main={
        <TracePanel.Main
          search={<TracePanel.Search />}
          notices={<TracePanel.RootError />}
          spans={
            <TracePanel.Spans
              streamingTimings={streamed ? { timeToFirstChunkMs: 1830, timeToFirstTokenMs: 210 } : undefined}
            />
          }
          messages={<p className="p-4 text-label text-muted-foreground">The host renders the agent turn here.</p>}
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
  );
  const dialogs = (
    <TracePanel.ScoreDialog>
      <TracePanel.ScorerPicker scorers={{}} onTriggerScorer={async () => {}} />
    </TracePanel.ScoreDialog>
  );

  return (
    <TracePanel
      traceId={traceId}
      spans={spans}
      spanView={spanView}
      keepSpan={keepSpan}
      onSpanSelect={setOpenSpanId}
      onClose={() => setTraceId(undefined)}
      // The story's own navigation: any host opens things through callbacks, here a no-op.
      navigation={{ onOpenAgent: () => {}, onOpenWorkflow: () => {}, onOpenTrace: () => {}, onOpenTool: () => {} }}
    >
      {withReview ? (
        <ReviewFrame
          width={`calc(${traceWidth} + ${REVIEW_ROOM})`}
          review={<ReviewCard />}
          header={header}
          toolbar={toolbar}
          body={body}
          dialogs={dialogs}
        />
      ) : (
        <TracePanel.Frame
          variant={variant}
          width={widenOnSpan ? traceWidth : undefined}
          header={header}
          toolbar={toolbar}
          body={body}
          dialogs={dialogs}
        />
      )}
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

/** Only the slots a host fills render: here, no Messages tab, no toolbar and a trimmed header. */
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
            main={
              <TracePanel.Main
                search={<TracePanel.Search />}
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

const DRAWER = '[data-slot="data-panel-popup"]';

/** The rendered width of an element in the document (the drawer is portaled out of the canvas). */
const renderedWidth = (selector: string) =>
  document.querySelector<HTMLElement>(selector)?.getBoundingClientRect().width ?? 0;

/** The drawer's and the main column's widths at every frame, until the drawer has kept its width for a few. */
async function sampleWhileDrawerResizes() {
  const samples: { drawer: number; main: number }[] = [];
  await new Promise<void>(resolve => {
    const sample = () => {
      const drawer = renderedWidth(DRAWER);
      samples.push({ drawer, main: renderedWidth('#trace-main') });
      const settled = samples.length > 5 && samples.slice(-5).every(frame => frame.drawer === drawer);
      if (settled) resolve();
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  return samples;
}

/**
 * A drawer sized as on the traces page: it fits its header, and widens to half the page (or more, for the
 * span column to fit) while a span is open. Open a span to watch the drawer grow around the span tree.
 */
export const DrawerWidensForSpan: Story = {
  args: { widenOnSpan: true },
};

/**
 * `DrawerWidensForSpan` with the trace's review docked on its left, as on the platform where annotations are
 * on: the drawer takes the review's room on top of the trace's width. Where the screen is too narrow for
 * both, the trace takes what is left.
 */
export const WithReview: Story = {
  args: { withReview: true },
};

/**
 * `DrawerWidensForSpan`, checked: on load it opens a span and closes it, and the main column keeps its width
 * while the drawer grows to fit the span column and while it narrows again, rather than stretching with it.
 */
export const SpanTreeKeepsWidth: Story = {
  args: { widenOnSpan: true },
  play: async () => {
    const body = within(document.body);
    await waitFor(() => expect(renderedWidth(DRAWER)).toBeGreaterThan(0));
    const narrowWidth = renderedWidth(DRAWER);

    await userEvent.click(await body.findByRole('button', { name: /get-weather/ }));
    const opening = await sampleWhileDrawerResizes();
    await expect(opening.at(-1)?.drawer).toBeGreaterThan(narrowWidth);
    await expect(new Set(opening.map(frame => Math.round(frame.main))).size).toBe(1);

    await userEvent.click(body.getByRole('button', { name: 'Close span' }));
    const closing = await sampleWhileDrawerResizes();
    await expect(closing.at(-1)?.drawer).toBe(narrowWidth);
    await expect(new Set(closing.map(frame => Math.round(frame.main))).size).toBe(1);
  },
};
