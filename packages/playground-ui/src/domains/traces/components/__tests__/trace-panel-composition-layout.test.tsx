// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render as renderUI, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TraceInFlight } from './compositions/fixture-trace';
import { FullTracePanel } from './compositions/full-trace-panel';
import type { FullTracePanelProps } from './compositions/full-trace-panel';
import { rootSpanFixture } from './fixtures/trace-spans';

// jsdom has no layout, so it ships no scrollIntoView (the open span's row is brought into view).
Element.prototype.scrollIntoView = vi.fn();

let queryClient: QueryClient;
beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

const render = (ui: ReactNode) =>
  renderUI(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  });

const withEntityType = (entityType: string) => rootSpanFixture.map(span => ({ ...span, entityType }));

const props = (entityType: string): FullTracePanelProps => ({
  traceId: 'trace-1',
  spans: withEntityType(entityType),
  onClose: vi.fn(),
  placement: 'traces-list',
  initialSpanId: 'root',
  spanPanelSlot: <div>span details</div>,
});

const storageKey = (entityType: string) => `mastra:trace-panel-widths:${entityType}`;
const storedSpanWidth = (entityType: string) => JSON.parse(localStorage.getItem(storageKey(entityType)) ?? '{}').span;

const spanColumn = () => {
  const column = document.body.querySelector<HTMLElement>('[data-trace-column="span"]');
  if (!column) throw new Error('no span column');
  return column;
};
// The width the open span column lays out at (it gives way past the room the main column leaves).
const spanWidth = () => spanColumn().style.getPropertyValue('--trace-span-width');
const separator = () => screen.getByRole('separator', { name: 'Resize span details' });

describe('TracePanel, fully composed — default span column width', () => {
  it('opens the span column at 480px', async () => {
    render(<FullTracePanel {...props('agent')} />);

    await screen.findByText('span details');
    expect(spanWidth()).toBe('480px');
    expect(spanColumn().hasAttribute('inert')).toBe(false);
  });
});

describe('TracePanel, fully composed — persisted widths', () => {
  it('restores the span column width, in pixels, stored for the trace entity type', async () => {
    localStorage.setItem(storageKey('agent'), JSON.stringify({ span: 560 }));

    render(<FullTracePanel {...props('agent')} />);

    await screen.findByText('span details');
    expect(spanWidth()).toBe('560px');
  });

  it('does not apply a width stored for another entity type', async () => {
    localStorage.setItem(storageKey('agent'), JSON.stringify({ span: 560 }));

    render(<FullTracePanel {...props('scorer')} />);

    await screen.findByText('span details');
    expect(spanWidth()).toBe('480px');
  });

  it('falls back to the default width when the stored value is corrupted', async () => {
    localStorage.setItem(storageKey('agent'), '{not json');

    render(<FullTracePanel {...props('agent')} />);

    await screen.findByText('span details');
    expect(spanWidth()).toBe('480px');
  });

  it('falls back to the default width when storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });

    render(<FullTracePanel {...props('agent')} />);

    await screen.findByText('span details');
    expect(spanWidth()).toBe('480px');
  });

  it('keeps the same span column at its stored width while the trace loads and once it lands', async () => {
    localStorage.setItem(storageKey('agent'), JSON.stringify({ span: 560 }));
    const { rerender } = render(
      <TraceInFlight inFlight>
        <FullTracePanel {...props('agent')} entityType="agent" />
      </TraceInFlight>,
    );
    await screen.findByText('span details');
    const column = spanColumn();
    expect(spanWidth()).toBe('560px');

    rerender(
      <TraceInFlight inFlight={false}>
        <FullTracePanel {...props('agent')} entityType="agent" />
      </TraceInFlight>,
    );

    // Same column once the spans land: no remount, so nothing shifts.
    await waitFor(() => expect(spanColumn()).toBe(column));
    expect(spanWidth()).toBe('560px');
  });
});

describe('TracePanel, fully composed — resizing the span column', () => {
  it('stores nothing until the reader resizes the column', async () => {
    render(<FullTracePanel {...props('agent')} />);

    await screen.findByText('span details');

    expect(localStorage.getItem(storageKey('agent'))).toBeNull();
  });

  it('widens the column from the keyboard and stores its width in pixels', async () => {
    render(<FullTracePanel {...props('agent')} />);
    await screen.findByText('span details');

    fireEvent.keyDown(separator(), { key: 'ArrowLeft' });

    expect(spanWidth()).toBe('496px');
    expect(storedSpanWidth('agent')).toBe(496);
  });

  it('follows a drag of the separator and stores the width it ends on', async () => {
    render(<FullTracePanel {...props('agent')} />);
    await screen.findByText('span details');

    fireEvent.pointerDown(separator(), { pointerId: 1, button: 0, clientX: 600 });
    fireEvent.pointerMove(separator(), { pointerId: 1, clientX: 500 });

    expect(spanWidth()).toBe('580px');
    expect(localStorage.getItem(storageKey('agent'))).toBeNull();

    fireEvent.pointerUp(separator(), { pointerId: 1, clientX: 500 });

    expect(storedSpanWidth('agent')).toBe(580);
  });

  it('never takes the room the span tree needs beside it', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-trace-columns') ? 1000 : 0;
    });
    render(<FullTracePanel {...props('agent')} />);
    await screen.findByText('span details');

    fireEvent.keyDown(separator(), { key: 'End' });

    // 1000px across, less the span tree's 384px minimum.
    expect(storedSpanWidth('agent')).toBe(616);
    expect(separator().getAttribute('aria-valuemax')).toBe('616');
  });

  it('narrows a column stored wider than the room from the width it shows', async () => {
    // Stored on a wider screen: the body now leaves the column 616px.
    localStorage.setItem(storageKey('agent'), JSON.stringify({ span: 900 }));
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-trace-columns') ? 1000 : 0;
    });
    render(<FullTracePanel {...props('agent')} />);
    await screen.findByText('span details');

    fireEvent.keyDown(separator(), { key: 'ArrowRight' });

    expect(storedSpanWidth('agent')).toBe(600);
  });

  it('keeps the column at least 384px wide', async () => {
    render(<FullTracePanel {...props('agent')} />);
    await screen.findByText('span details');

    fireEvent.keyDown(separator(), { key: 'Home' });

    expect(storedSpanWidth('agent')).toBe(384);
  });
});
