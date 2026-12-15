// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { fireEvent, render as renderUI, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  TRACE_ID,
  blockedRootDetail,
  blockedTraceStructure,
  panelTraceSpans,
  spanDetailById,
  stepLimitRootDetail,
  stepLimitTraceStructure,
  unknownOutcomeTraceStructure,
} from '../../__tests__/fixtures/trace-span-panel';
import { renderRecordedToolCall } from '../../__tests__/recorded-tool-call';
import { SpanDataPanel } from '../../span-data-panel';
import { TracePanel } from '../index';
import type { TracePanelFrameProps, TracePanelRootProps } from '../index';
import { panelScorers, skillSignalTraceSpans } from './fixtures/trace-panel';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { recordRequests } from '@/test/record-requests';

// jsdom reports zero-sized elements; give them a real size so the virtualized span tree
// materializes its rows.
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 800 });
  // Base UI comboboxes dispatch pointer events, which jsdom does not provide.
  vi.stubGlobal('PointerEvent', MouseEvent);
});
afterAll(() => {
  if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
  vi.unstubAllGlobals();
});

/** The main column most compositions below use: its tabs, the search and the span tree, plus Messages when given. */
const spanTree = (props: Partial<Parameters<typeof TracePanel.Spans>[0]> = {}, messages?: ReactNode) => (
  <TracePanel.Main search={<TracePanel.Search />} spans={<TracePanel.Spans {...props} />} messages={messages} />
);

type PanelProps = Partial<TracePanelRootProps> & Omit<TracePanelFrameProps, 'title'> & { initialSpanId?: string };

/** A host: span selection is its state, the slots are whatever it composes. */
function Panel({
  initialSpanId,
  onSpanSelect,
  variant,
  size,
  depth,
  banner,
  header,
  toolbar,
  body,
  dialogs,
  ...props
}: PanelProps) {
  const [selectedSpanId, setSelectedSpanId] = useState<string | undefined>(initialSpanId);
  return (
    <TracePanel
      traceId={TRACE_ID}
      spans={panelTraceSpans.spans}
      selectedSpanId={selectedSpanId}
      onSpanSelect={spanId => {
        setSelectedSpanId(spanId);
        onSpanSelect?.(spanId);
      }}
      onClose={() => {}}
      {...props}
    >
      <TracePanel.Frame
        variant={variant}
        size={size}
        depth={depth}
        banner={banner}
        header={header}
        toolbar={toolbar}
        body={body ?? <TracePanel.Body main={spanTree()} />}
        dialogs={dialogs}
      />
    </TracePanel>
  );
}

// No Mastra client, no React Query, no Studio router: the panel draws what it is given and needs nothing else.
const render = (ui: ReactNode) => renderUI(ui);
const treeRow = (title: string) => screen.findByLabelText(`View details for span ${title}`);
const openMessages = async () => fireEvent.click(await screen.findByRole('tab', { name: 'Messages' }));
/** The main column's tab names: the span detail has tabs of its own, so only the main tab list is read. */
const mainTabs = async () => {
  const list = (await screen.findByRole('tab', { name: 'Span tree' })).closest<HTMLElement>('[role="tablist"]');
  if (!list) throw new Error('the main column has no tab list');
  return within(list)
    .getAllByRole('tab')
    .map(tab => tab.textContent);
};

describe('TracePanel', () => {
  describe('when the reader collapses a span and then searches for one of its children', () => {
    it('shows the matching child', async () => {
      render(<Panel />);
      expect(await treeRow('Second tool call')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /^Collapse children/ }));
      await waitFor(() => expect(screen.queryByLabelText('View details for span Second tool call')).toBeNull());

      fireEvent.change(screen.getByRole('searchbox', { name: 'Search spans' }), { target: { value: 'Second' } });

      expect(await treeRow('Second tool call')).toBeTruthy();
    });
  });

  describe('when the host fills every slot with the data it loaded', () => {
    const composeEverything = () =>
      render(
        <Panel
          initialSpanId="child1"
          header={
            <TracePanel.Header
              navigation={<TracePanel.Navigation onPrevious={() => {}} onNext={() => {}} />}
              title={<TracePanel.TraceId />}
              meta={
                <TracePanel.Meta
                  entity={<TracePanel.Entity />}
                  status={<TracePanel.Status />}
                  stats={<TracePanel.Stats />}
                />
              }
              actions={<TracePanel.CloseButton />}
            />
          }
          toolbar={
            <TracePanel.Toolbar end={<TracePanel.DownloadButton onDownload={() => {}} />}>
              <TracePanel.Feedback count={2}>
                <p>Host feedback</p>
              </TracePanel.Feedback>
            </TracePanel.Toolbar>
          }
          body={
            <TracePanel.Body
              main={spanTree(
                { traceSpans: panelTraceSpans.spans },
                <TracePanel.Messages renderToolCall={renderRecordedToolCall} spans={panelTraceSpans.spans} />,
              )}
              span={
                <TracePanel.SpanDetail span={spanDetailById.child1?.span}>
                  <SpanDataPanel.Tab value="details">
                    <SpanDataPanel.Details />
                  </SpanDataPanel.Tab>
                  <SpanDataPanel.Tab value="output">
                    <SpanDataPanel.Output renderToolCall={renderRecordedToolCall} traceSpans={panelTraceSpans.spans} />
                  </SpanDataPanel.Tab>
                </TracePanel.SpanDetail>
              }
            />
          }
        />,
      );

    it('draws the span tree from the spans given to the root', async () => {
      composeEverything();

      expect(await treeRow('Root agent run')).toBeTruthy();
      expect(await treeRow('Second tool call')).toBeTruthy();
    });

    it('shows the selected span record given to the span slot', async () => {
      composeEverything();

      const detail = await screen.findByRole('region', { name: 'First tool call' });

      expect(within(detail).getByText('session-42')).toBeTruthy();
    });

    it('reconstructs the turn from the full trace given to the messages slot', async () => {
      composeEverything();
      await openMessages();

      const messages = await screen.findByTestId('messages-panel');

      expect(await within(messages).findByText('No rain is expected.')).toBeTruthy();
    });

    it('opens on the span tree and offers the timeline and the messages as tabs', async () => {
      composeEverything();

      expect(await mainTabs()).toEqual(['Span tree', 'Timeline', 'Messages']);
      expect(screen.getByRole('tab', { name: 'Span tree', selected: true })).toBeTruthy();
    });

    it('draws the spans in the Span tree tab panel', async () => {
      composeEverything();

      const panel = await screen.findByRole('tabpanel', { name: 'Span tree' });

      expect(await within(panel).findByLabelText('View details for span Root agent run')).toBeTruthy();
    });

    it('draws the spans in the Timeline tab panel once the reader opens it', async () => {
      composeEverything();
      fireEvent.click(await screen.findByRole('tab', { name: 'Timeline' }));

      const panel = await screen.findByRole('tabpanel', { name: 'Timeline' });

      expect(await within(panel).findByLabelText('View details for span Root agent run')).toBeTruthy();
    });

    it('draws the messages in the Messages tab panel once the reader opens it', async () => {
      composeEverything();
      await openMessages();

      const panel = await screen.findByRole('tabpanel', { name: 'Messages' });

      expect(await within(panel).findByText('No rain is expected.')).toBeTruthy();
    });

    it('shows how much feedback the trace has on the Feedback action', async () => {
      composeEverything();

      expect((await screen.findByRole('button', { name: /^Feedback/ })).textContent).toBe('Feedback2');
    });

    it('shows what the host put in the feedback popover only once the reader opens it', async () => {
      composeEverything();
      const feedback = await screen.findByRole('button', { name: /^Feedback/ });

      expect(screen.queryByText('Host feedback')).toBeNull();

      fireEvent.click(feedback);

      expect(await screen.findByText('Host feedback')).toBeTruthy();
    });

    it('summarizes what ran and how it ended from the root span', async () => {
      composeEverything();

      expect(await screen.findByLabelText('Trace status')).toBeTruthy();
      expect(screen.getByText('Weather Agent')).toBeTruthy();
    });

    it('asks the network for nothing', async () => {
      const requests = recordRequests();
      composeEverything();
      await openMessages();

      await screen.findByText('No rain is expected.');

      expect(requests).toEqual([]);
    });
  });

  describe('when the host leaves a slot empty', () => {
    it('offers no Messages tab without the messages slot', async () => {
      render(<Panel />);

      await treeRow('Root agent run');

      expect(await mainTabs()).toEqual(['Span tree', 'Timeline']);
    });

    it('draws no search field without the search slot', async () => {
      render(<Panel body={<TracePanel.Body main={<TracePanel.Main spans={<TracePanel.Spans />} />} />} />);

      await treeRow('Root agent run');

      expect(screen.queryByRole('searchbox', { name: 'Search spans' })).toBeNull();
    });

    it('draws no span column without the span slot, even with a span selected', async () => {
      render(<Panel initialSpanId="child1" />);

      await treeRow('Root agent run');

      expect(document.querySelector('[data-slot="span-data-panel"]')).toBeNull();
    });

    it('keeps the span column closed while no span is selected, even with the span slot', async () => {
      // A host element: it would be in reach if the column were open, since nothing in it reads the selection.
      render(<Panel body={<TracePanel.Body main={spanTree()} span={<p>Host span detail</p>} />} />);

      await treeRow('Root agent run');

      expect(screen.getByText('Host span detail').closest('[inert]')).not.toBeNull();
    });

    it('keeps the span column open with no span selected when the host asks', async () => {
      render(<Panel keepSpan body={<TracePanel.Body main={spanTree()} span={<p>Host messages</p>} />} />);

      await treeRow('Root agent run');

      expect(screen.getByText('Host messages').closest('[inert]')).toBeNull();
    });

    it('draws the span slot once the reader opens a span', async () => {
      render(<Panel body={<TracePanel.Body main={spanTree()} span={<p>Host span detail</p>} />} />);

      fireEvent.click(await treeRow('First tool call'));

      expect(await screen.findByText('Host span detail')).toBeTruthy();
    });

    it('draws no header without the header slot', async () => {
      render(<Panel />);

      await treeRow('Root agent run');

      expect(screen.queryByRole('button', { name: 'Close trace' })).toBeNull();
    });

    it('offers no download without the download action', async () => {
      render(<Panel header={<TracePanel.Header actions={<TracePanel.CloseButton />} />} />);

      await treeRow('Root agent run');

      expect(screen.queryByRole('button', { name: 'Download trace JSON' })).toBeNull();
    });

    it('draws no action row without the toolbar slot', async () => {
      render(<Panel header={<TracePanel.Header actions={<TracePanel.CloseButton />} />} />);

      await treeRow('Root agent run');

      expect(screen.queryByRole('toolbar', { name: 'Trace actions' })).toBeNull();
    });

    it('draws only the metadata the host put in the header', async () => {
      render(<Panel header={<TracePanel.Header meta={<TracePanel.Meta status={<TracePanel.Status />} />} />} />);

      expect(await screen.findByLabelText('Trace status')).toBeTruthy();
      expect(screen.queryByText('Weather Agent')).toBeNull();
    });
  });

  describe('when the host navigates', () => {
    const navigation = () => ({ onOpenAgent: vi.fn(), onOpenWorkflow: vi.fn(), onOpenTrace: vi.fn() });
    const renderNavigable = (props: Partial<PanelProps> = {}) =>
      render(
        <Panel
          header={
            <TracePanel.Header
              title={<TracePanel.TraceId />}
              meta={<TracePanel.Meta entity={<TracePanel.Entity />} />}
            />
          }
          toolbar={<TracePanel.Toolbar end={<TracePanel.OpenPageButton />} />}
          {...props}
        />,
      );

    it('opens the agent the trace ran through onOpenAgent', async () => {
      const host = navigation();
      renderNavigable({ navigation: host });

      fireEvent.click(await screen.findByRole('button', { name: /Weather Agent/ }));

      expect(host.onOpenAgent).toHaveBeenCalledWith('weather-agent');
    });

    it('opens the trace on its own page through onOpenTrace', async () => {
      const host = navigation();
      renderNavigable({ navigation: host });

      fireEvent.click(await screen.findByRole('button', { name: 'Open trace page' }));

      expect(host.onOpenTrace).toHaveBeenCalledWith(TRACE_ID);
    });

    it('draws no link: every navigation goes through the host', async () => {
      const { container } = renderNavigable({ navigation: navigation() });

      await screen.findByRole('button', { name: /Weather Agent/ });

      expect(container.ownerDocument.querySelectorAll('a')).toHaveLength(0);
    });

    describe('when the host does not navigate', () => {
      it('shows the entity as text', async () => {
        renderNavigable();

        expect(await screen.findByText('Weather Agent')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Weather Agent/ })).toBeNull();
      });

      it('offers no trace page', async () => {
        renderNavigable();

        await screen.findByText('Weather Agent');

        expect(screen.queryByRole('button', { name: 'Open trace page' })).toBeNull();
      });
    });
  });

  describe('when the host puts its own elements in the slots', () => {
    it('renders its action among the standard ones', async () => {
      render(
        <Panel
          header={
            <TracePanel.Header
              actions={
                <>
                  <button type="button">Replay trace</button>
                  <TracePanel.CloseButton />
                </>
              }
            />
          }
        />,
      );

      expect(await screen.findByRole('button', { name: 'Replay trace' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Close trace' })).toBeTruthy();
    });

    it('renders its banner above the header', async () => {
      render(
        <Panel banner={<p>Opened from feedback</p>} header={<TracePanel.Header title={<TracePanel.TraceId />} />} />,
      );

      const banner = await screen.findByText('Opened from feedback');
      const heading = screen.getByRole('heading', { name: /Trace/ });

      expect(banner.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('renders its actions at the end of the tab row', async () => {
      render(
        <Panel
          body={
            <TracePanel.Body
              main={
                <TracePanel.Main spans={<TracePanel.Spans />} actions={<button type="button">Host action</button>} />
              }
            />
          }
        />,
      );

      expect(await screen.findByRole('button', { name: 'Host action' })).toBeTruthy();
    });

    it('renders its notices above the spans', async () => {
      render(
        <Panel
          body={
            <TracePanel.Body main={<TracePanel.Main notices={<p>Sampled trace</p>} spans={<TracePanel.Spans />} />} />
          }
        />,
      );

      const notice = await screen.findByText('Sampled trace');
      const firstRow = await treeRow('Root agent run');

      expect(notice.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('renders its cell at the end of each span row', async () => {
      render(
        <Panel
          body={
            <TracePanel.Body
              main={
                <TracePanel.Main
                  spans={<TracePanel.Spans renderRowTrailing={({ span }) => <span>cost of {span.name}</span>} />}
                />
              }
            />
          }
        />,
      );

      expect(await screen.findByText('cost of First tool call')).toBeTruthy();
    });

    it('keeps its cell at the end of each span row on the timeline', async () => {
      render(
        <Panel
          spanView="timeline"
          body={
            <TracePanel.Body
              main={
                <TracePanel.Main
                  spans={<TracePanel.Spans renderRowTrailing={({ span }) => <span>cost of {span.name}</span>} />}
                />
              }
            />
          }
        />,
      );

      const row = await treeRow('First tool call');
      expect(within(row).getByText('cost of First tool call')).toBeTruthy();
    });

    it('renders its element above the span rows', async () => {
      render(
        <Panel
          body={<TracePanel.Body main={<TracePanel.Main spans={<TracePanel.Spans leading={<p>Legend</p>} />} />} />}
        />,
      );

      expect(await screen.findByText('Legend')).toBeTruthy();
    });
  });

  // Technical: a guardrail tripwire ends the run without an error, so the status read only the error and
  // the end time and called the run a success, and its reason sat in the root span's Output tab. (OBS-974)
  describe('when a guardrail blocked the run', () => {
    const composeBlocked = (props: PanelProps = {}) =>
      render(
        <Panel
          spans={blockedTraceStructure.spans}
          header={
            <TracePanel.Header
              meta={<TracePanel.Meta entity={<TracePanel.Entity />} status={<TracePanel.Status />} />}
            />
          }
          body={
            <TracePanel.Body
              main={<TracePanel.Main notices={<TracePanel.RootError />} spans={<TracePanel.Spans />} />}
              span={
                <TracePanel.SpanDetail span={blockedRootDetail.span}>
                  <SpanDataPanel.Tab value="details">
                    <SpanDataPanel.Details />
                  </SpanDataPanel.Tab>
                  <SpanDataPanel.Tab value="output">
                    <SpanDataPanel.Output renderToolCall={renderRecordedToolCall} />
                  </SpanDataPanel.Tab>
                </TracePanel.SpanDetail>
              }
            />
          }
          {...props}
        />,
      );

    it('shows the trace as blocked, not as a success', async () => {
      composeBlocked();

      expect((await screen.findByLabelText('Trace status')).textContent).toBe('Blocked');
    });

    it('says which guardrail stopped it above the spans', async () => {
      composeBlocked();

      const title = await screen.findByText('The run was blocked');
      const notice = title.closest<HTMLElement>('[data-slot="notice"]');
      expect(notice?.textContent).toContain('guardrail');
      expect(notice?.textContent).toContain('prompt-injection-detector');
      expect(
        title.compareDocumentPosition(await treeRow('Root agent run')) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it("opens the run on its details, which lead with the guardrail's reason", async () => {
      const onSpanSelect = vi.fn();
      composeBlocked({ onSpanSelect });

      fireEvent.click(await screen.findByRole('button', { name: 'View details' }));

      expect(onSpanSelect).toHaveBeenCalledWith('root01');
      expect(await screen.findByRole('tab', { name: 'Details', selected: true })).toBeTruthy();
      expect(
        await screen.findByText(/Prompt injection detected: the message asks the agent to ignore its instructions/),
      ).toBeTruthy();
    });

    it('shows no stop notice for a run that ended normally', async () => {
      composeBlocked({ spans: panelTraceSpans.spans });

      expect((await screen.findByLabelText('Trace status')).textContent).toBe('Success');
      expect(screen.queryByRole('button', { name: 'View details' })).toBeNull();
    });

    // Custom producers record any outcome string; one named like an object key must not reach the
    // notice or the badge as an inherited value.
    it('shows an outcome it does not know as recorded, with no stop notice', async () => {
      composeBlocked({ spans: unknownOutcomeTraceStructure.spans });

      expect((await screen.findByLabelText('Trace status')).textContent).toBe('__proto__');
      expect(await treeRow('Root agent run')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'View details' })).toBeNull();
    });
  });

  // Technical: a step limit ends the run without an error or a tripwire, so the span's own account of
  // it said it answered; only its recorded outcome and stop reason say it was cut. (OBS-974)
  describe('when the run hit its step limit', () => {
    const composeStepLimit = () =>
      render(
        <Panel
          spans={stepLimitTraceStructure.spans}
          header={
            <TracePanel.Header
              meta={<TracePanel.Meta entity={<TracePanel.Entity />} status={<TracePanel.Status />} />}
            />
          }
          body={
            <TracePanel.Body
              main={<TracePanel.Main notices={<TracePanel.RootError />} spans={<TracePanel.Spans />} />}
              span={
                <TracePanel.SpanDetail span={stepLimitRootDetail.span}>
                  <SpanDataPanel.Tab value="details">
                    <SpanDataPanel.Details />
                  </SpanDataPanel.Tab>
                </TracePanel.SpanDetail>
              }
            />
          }
        />,
      );

    it('says the run hit a limit, and the run details name it', async () => {
      composeStepLimit();

      expect((await screen.findByLabelText('Trace status')).textContent).toBe('Limit');
      const notice = (await screen.findByText('The run hit a limit')).closest<HTMLElement>('[data-slot="notice"]');
      expect(notice?.textContent).toContain('max_steps');
      expect(notice?.textContent).toContain('maxSteps: 5');

      fireEvent.click(screen.getByRole('button', { name: 'View details' }));

      expect(await screen.findByRole('tab', { name: 'Details', selected: true })).toBeTruthy();
      const summary = (await screen.findByText('Weather Agent hit a limit (max_steps)')).closest<HTMLElement>(
        '[data-slot="span-outcome"]',
      );
      expect(summary?.textContent).toContain('maxSteps: 5');
    });
  });

  describe('when the host frames the panel inline', () => {
    it('draws it where it is mounted, as a card rather than a drawer', async () => {
      render(<Panel variant="inline" header={<TracePanel.Header title={<TracePanel.TraceId />} />} />);

      expect(await treeRow('Root agent run')).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('region', { name: `Trace ${TRACE_ID}` })).toBeTruthy();
    });
  });

  describe('when the host hands the full trace to the span tree', () => {
    it('badges the run a skill signal started with that skill', async () => {
      render(<Panel body={<TracePanel.Body main={spanTree({ traceSpans: skillSignalTraceSpans })} />} />);

      const badge = await waitFor(() => {
        const element = document.querySelector('[data-slot="span-signal-badge"]');
        if (!element) throw new Error('no signal badge yet');
        return element;
      });

      expect(badge.textContent).toBe('Skill weather-check');
    });
  });

  describe('when the reader opens and closes a span', () => {
    it('reports the selection to the host', async () => {
      const onSpanSelect = vi.fn<(spanId: string | undefined) => void>();
      render(<Panel onSpanSelect={onSpanSelect} />);

      fireEvent.click(await treeRow('First tool call'));

      expect(onSpanSelect).toHaveBeenLastCalledWith('child1');
    });

    it('closes the span through the span detail', async () => {
      const onSpanSelect = vi.fn<(spanId: string | undefined) => void>();
      render(
        <Panel
          initialSpanId="child1"
          onSpanSelect={onSpanSelect}
          body={
            <TracePanel.Body
              main={spanTree()}
              span={
                <TracePanel.SpanDetail span={spanDetailById.child1?.span}>
                  <SpanDataPanel.Tab value="details">
                    <SpanDataPanel.Details />
                  </SpanDataPanel.Tab>
                </TracePanel.SpanDetail>
              }
            />
          }
        />,
      );

      fireEvent.click(await screen.findByRole('button', { name: 'Close span' }));

      expect(onSpanSelect).toHaveBeenLastCalledWith(undefined);
    });

    /** A span detail open in the span column, with the button that closes it. */
    const openSpanDetail = async () => {
      render(
        <Panel
          initialSpanId="child1"
          body={
            <TracePanel.Body
              main={spanTree()}
              span={
                <TracePanel.SpanDetail span={spanDetailById.child1?.span}>
                  <SpanDataPanel.Tab value="details">
                    <SpanDataPanel.Details />
                  </SpanDataPanel.Tab>
                </TracePanel.SpanDetail>
              }
            />
          }
        />,
      );
      const closeSpan = await screen.findByRole('button', { name: 'Close span' });
      const spanDetail = () => document.querySelector('[data-slot="span-data-panel"]');
      const column = spanDetail()?.closest<HTMLElement>('[data-trace-column="span"]');
      if (!column) throw new Error('the span detail is not in the span column');
      return { closeSpan, spanDetail, column };
    };

    it('keeps the closed span in the column while it collapses, out of reach, then lets it go', async () => {
      const { closeSpan, spanDetail, column } = await openSpanDetail();

      fireEvent.click(closeSpan);

      // It fades out with the column rather than leaving it empty at once.
      expect(spanDetail()?.closest('[inert]')).toBe(column);
      expect(screen.queryByRole('button', { name: 'Close span' })).toBeNull();

      fireEvent.transitionEnd(column, { propertyName: 'width' });

      expect(spanDetail()).toBeNull();
    });

    it('lets the closed span go when the collapse is cancelled', async () => {
      const { closeSpan, spanDetail, column } = await openSpanDetail();
      fireEvent.click(closeSpan);

      fireEvent.transitionCancel(column, { propertyName: 'width' });

      expect(spanDetail()).toBeNull();
    });

    it('drops the closed span at once when the reader prefers reduced motion', async () => {
      const reducedMotion = (query: string): MediaQueryList => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      });
      const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(reducedMotion);
      try {
        const { closeSpan, spanDetail } = await openSpanDetail();

        // The column collapses at once, with no transition to end: nothing is kept for it.
        fireEvent.click(closeSpan);

        expect(spanDetail()).toBeNull();
      } finally {
        matchMedia.mockRestore();
      }
    });
  });

  describe('when the host holds the open span tab', () => {
    const withSpanTab = (onSpanTabChange = vi.fn()) =>
      render(
        <Panel
          initialSpanId="child1"
          spanTab="output"
          onSpanTabChange={onSpanTabChange}
          body={
            <TracePanel.Body
              main={spanTree()}
              span={
                <TracePanel.SpanDetail span={spanDetailById.child1?.span}>
                  <SpanDataPanel.Tab value="details">
                    <SpanDataPanel.Details />
                  </SpanDataPanel.Tab>
                  <SpanDataPanel.Tab value="input">
                    <p>Host input</p>
                  </SpanDataPanel.Tab>
                  <SpanDataPanel.Tab value="output">
                    <p>Host output</p>
                  </SpanDataPanel.Tab>
                </TracePanel.SpanDetail>
              }
            />
          }
        />,
      );

    it('opens the span on that tab', async () => {
      withSpanTab();

      expect(await screen.findByText('Host output')).toBeTruthy();
    });

    it('reports the tab the reader picks', async () => {
      const onSpanTabChange = vi.fn();
      withSpanTab(onSpanTabChange);

      fireEvent.click(await screen.findByRole('tab', { name: /Input/ }));

      expect(onSpanTabChange).toHaveBeenLastCalledWith('input');
    });
  });

  describe('when the host can start scorers', () => {
    const composeScoring = (messages?: ReactNode) => {
      const onTriggerScorer = vi.fn(() => Promise.resolve());
      render(
        <Panel
          toolbar={
            <TracePanel.Toolbar>
              <TracePanel.Scores count={3} action={<TracePanel.ScoreButton />}>
                <p>Host scores</p>
              </TracePanel.Scores>
            </TracePanel.Toolbar>
          }
          dialogs={
            <TracePanel.ScoreDialog>
              <TracePanel.ScorerPicker scorers={panelScorers} onTriggerScorer={onTriggerScorer} />
            </TracePanel.ScoreDialog>
          }
          body={<TracePanel.Body main={spanTree({}, messages)} />}
        />,
      );
      return { onTriggerScorer };
    };

    const openScores = async () => fireEvent.click(await screen.findByRole('button', { name: /^Scores/ }));

    const scoreWithHelpfulness = async () => {
      await openScores();
      fireEvent.click(await screen.findByRole('button', { name: 'Score trace' }));
      const dialog = await screen.findByRole('dialog', { name: 'Score trace' });
      fireEvent.click(within(dialog).getByRole('combobox', { name: 'Select scorer' }));
      fireEvent.click(await screen.findByRole('option', { name: 'Helpfulness' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start scoring' }));
    };

    it('starts the picked scorer on the root span', async () => {
      const { onTriggerScorer } = composeScoring();

      await scoreWithHelpfulness();

      await waitFor(() =>
        expect(onTriggerScorer).toHaveBeenCalledWith({
          scorerName: 'helpfulness',
          traceId: TRACE_ID,
          spanId: 'root01',
        }),
      );
    });

    it('shows how many scores the trace has on the Scores action', async () => {
      composeScoring();

      expect((await screen.findByRole('button', { name: /^Scores/ })).textContent).toBe('Scores3');
    });

    it('draws the scores only once the reader opens them', async () => {
      composeScoring();
      await screen.findByRole('button', { name: /^Scores/ });

      expect(screen.queryByText('Host scores')).toBeNull();

      await openScores();

      expect(await screen.findByText('Host scores')).toBeTruthy();
    });

    it('shows the scores again once the scorer started', async () => {
      composeScoring();

      await scoreWithHelpfulness();

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Score trace' })).toBeNull());
      expect(await screen.findByText('Host scores')).toBeTruthy();
    });

    it('leaves the main column on its open tab', async () => {
      composeScoring(<p>Host messages</p>);
      await openMessages();
      await screen.findByText('Host messages');

      await scoreWithHelpfulness();

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Score trace' })).toBeNull());
      expect(screen.getByText('Host messages')).toBeTruthy();
    });
  });

  describe('when the host can download the trace', () => {
    it('downloads it through onDownload', async () => {
      const onDownload = vi.fn(() => Promise.resolve());
      render(<Panel header={<TracePanel.Header actions={<TracePanel.DownloadButton onDownload={onDownload} />} />} />);

      fireEvent.click(await screen.findByRole('button', { name: 'Download trace JSON' }));

      expect(onDownload).toHaveBeenCalledWith(TRACE_ID);
    });

    describe('and a download is in flight', () => {
      it('waits for it before starting another one', async () => {
        let finish: () => void = () => {};
        const onDownload = vi.fn(() => new Promise<void>(resolve => (finish = resolve)));
        render(
          <Panel header={<TracePanel.Header actions={<TracePanel.DownloadButton onDownload={onDownload} />} />} />,
        );

        fireEvent.click(await screen.findByRole('button', { name: 'Download trace JSON' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Download trace JSON', busy: true }));
        finish();
        await screen.findByRole('button', { name: 'Download trace JSON', busy: false });

        expect(onDownload).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('when the host is still loading the trace', () => {
    const loading = () =>
      render(
        <Panel
          spans={undefined}
          header={<TracePanel.Header meta={<TracePanel.MetaSkeleton />} />}
          body={<TracePanel.Body main={<TracePanel.Main spans={<TracePanel.SpansSkeleton />} />} />}
        />,
      );

    it('holds the header metadata', async () => {
      loading();

      expect(await screen.findByRole('status', { name: 'Loading trace metadata' })).toBeTruthy();
    });

    it('holds the spans', async () => {
      loading();

      expect(await screen.findByRole('status', { name: 'Loading spans' })).toBeTruthy();
    });
  });

  describe('when the host is still loading the messages', () => {
    it('holds the Messages view', async () => {
      render(<Panel body={<TracePanel.Body main={spanTree({}, <TracePanel.MessagesSkeleton />)} />} />);
      await openMessages();

      expect(await screen.findByRole('status', { name: 'Loading messages' })).toBeTruthy();
    });
  });

  describe('when the messages failed to load', () => {
    it('says so in the Messages view', async () => {
      render(
        <Panel
          body={
            <TracePanel.Body
              main={spanTree(
                {},
                <TracePanel.MessagesError sessionExpired={<SessionExpired />} error={new Error('store down')} />,
              )}
            />
          }
        />,
      );
      await openMessages();

      expect(await screen.findByText('Failed to load partial thread')).toBeTruthy();
    });
  });

  describe('when the trace failed to load', () => {
    it('says so in the span tree', async () => {
      render(
        <Panel
          body={
            <TracePanel.Body
              main={
                <TracePanel.Main
                  search={<TracePanel.Search />}
                  spans={<TracePanel.SpansError sessionExpired={<SessionExpired />} error={new Error('store down')} />}
                />
              }
            />
          }
        />,
      );

      expect(await screen.findByText('Failed to load trace')).toBeTruthy();
    });
  });

  describe('when the host is still loading the scorers', () => {
    it('holds the scoring dialog', async () => {
      render(
        <Panel
          toolbar={
            <TracePanel.Toolbar>
              <TracePanel.ScoreButton />
            </TracePanel.Toolbar>
          }
          dialogs={
            <TracePanel.ScoreDialog>
              <TracePanel.ScorerPickerSkeleton />
            </TracePanel.ScoreDialog>
          }
        />,
      );

      fireEvent.click(await screen.findByRole('button', { name: 'Score trace' }));

      const dialog = await screen.findByRole('dialog', { name: 'Score trace' });
      expect(within(dialog).getByRole('status', { name: 'Loading scorers' })).toBeTruthy();
    });
  });

  describe('when the scorers failed to load', () => {
    it('says so in the scoring dialog', async () => {
      render(
        <Panel
          toolbar={
            <TracePanel.Toolbar>
              <TracePanel.ScoreButton />
            </TracePanel.Toolbar>
          }
          dialogs={
            <TracePanel.ScoreDialog>
              <TracePanel.ScorerPickerError />
            </TracePanel.ScoreDialog>
          }
        />,
      );

      fireEvent.click(await screen.findByRole('button', { name: 'Score trace' }));

      const dialog = await screen.findByRole('dialog', { name: 'Score trace' });
      expect(within(dialog).getByText('Failed to load scorers.')).toBeTruthy();
    });
  });

  describe('when the host searches the spans itself', () => {
    it('draws only the matches it hands down, keeping their ancestors', async () => {
      const [root, childOne] = panelTraceSpans.spans;
      if (!root || !childOne) throw new Error('fixture spans missing');
      render(
        <Panel
          searchQuery="first"
          onSearchQueryChange={() => {}}
          body={
            <TracePanel.Body
              main={spanTree({ results: { results: [root, childOne], payloadOnlyMatchIds: new Set() } })}
            />
          }
        />,
      );

      await treeRow('First tool call');

      expect(screen.queryByLabelText('View details for span Second tool call')).toBeNull();
    });

    it('reports what the reader types through onSearchQueryChange', async () => {
      const onSearchQueryChange = vi.fn<(query: string) => void>();
      render(<Panel searchQuery="" onSearchQueryChange={onSearchQueryChange} />);

      fireEvent.change(await screen.findByRole('searchbox', { name: 'Search spans' }), { target: { value: 'tool' } });

      expect(onSearchQueryChange).toHaveBeenCalledWith('tool');
    });
  });

  describe('when the host says the thread has more turns', () => {
    it('opens the full thread from above the messages', async () => {
      const onOpenFullThread = vi.fn();
      render(
        <Panel
          body={
            <TracePanel.Body
              main={spanTree(
                {},
                <TracePanel.Messages
                  leading={<TracePanel.OpenFullThreadButton onClick={onOpenFullThread} />}
                  renderToolCall={renderRecordedToolCall}
                  spans={panelTraceSpans.spans}
                />,
              )}
            />
          }
        />,
      );
      await openMessages();

      fireEvent.click(await screen.findByRole('button', { name: 'Open full thread' }));

      expect(onOpenFullThread).toHaveBeenCalledOnce();
    });
  });

  describe('when the trace has no spans', () => {
    it('says so in place of the spans', async () => {
      render(<Panel spans={[]} />);

      expect(await screen.findByText('No spans found for this trace.')).toBeTruthy();
    });
  });
});
