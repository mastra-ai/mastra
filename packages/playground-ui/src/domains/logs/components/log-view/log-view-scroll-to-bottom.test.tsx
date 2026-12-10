// @vitest-environment jsdom
import '@/test/english-locale';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LogRecord } from '../../types';
import { LogView } from './index';
import { TooltipProvider } from '@/ds/components/Tooltip';

/** Callbacks of the ResizeObservers watching each element, so a test can report a resize. */
const resizeCallbacks = new Map<Element, ResizeObserverCallback[]>();

beforeAll(() => {
  window.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(element: Element) {
      resizeCallbacks.set(element, [...(resizeCallbacks.get(element) ?? []), this.callback]);
    }
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  resizeCallbacks.clear();
});

const logs: LogRecord[] = Array.from({ length: 200 }, (_, index) => ({
  timestamp: new Date(Date.UTC(2026, 11, 9, 9, 0, index)).toISOString(),
  level: 'info',
  message: `pnpm install line ${index}`,
}));
const logIdMap = new Map(logs.map((log, index) => [log, String(index)]));

function renderList(scrollToBottom?: boolean) {
  const { container } = render(
    <TooltipProvider>
      <LogView>
        <LogView.List
          logs={logs}
          logIdMap={logIdMap}
          order="oldest-first"
          nextPage="newer"
          scrollToBottom={scrollToBottom}
        />
      </LogView>
    </TooltipProvider>,
  );
  const viewport = container.querySelector<HTMLDivElement>('.overscroll-x-none');
  if (!viewport) throw new Error('log viewport not rendered');
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 200 * 24 });
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 240 });
  viewport.scrollTo = vi.fn();
  return viewport;
}

function scrollTo(viewport: HTMLDivElement, top: number) {
  act(() => {
    viewport.scrollTop = top;
    fireEvent.scroll(viewport);
  });
}

const button = () => screen.queryByRole('button', { name: 'Scroll to bottom' });

describe('LogView scroll to bottom', () => {
  it('shows the button only while the reader is scrolled away from the last line', () => {
    const viewport = renderList(true);

    scrollTo(viewport, 0);
    expect(button()).not.toBeNull();

    scrollTo(viewport, 200 * 24 - 240);
    expect(button()).toBeNull();
  });

  it('shows the button when the list shrinks so the last line falls out of view', () => {
    const viewport = renderList(true);
    scrollTo(viewport, 200 * 24 - 240);
    expect(button()).toBeNull();

    act(() => {
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 120 });
      for (const callback of resizeCallbacks.get(viewport) ?? []) callback([], {} as ResizeObserver);
    });
    expect(button()).not.toBeNull();
  });

  it('jumps to the last line when clicked', () => {
    const viewport = renderList(true);
    scrollTo(viewport, 0);

    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));

    expect(viewport.scrollTo).toHaveBeenCalled();
    const [{ top }] = vi.mocked(viewport.scrollTo).mock.calls.at(-1) as [ScrollToOptions];
    expect(top).toBeGreaterThan(0);
  });

  it('has no button unless the host opts in', () => {
    const viewport = renderList();
    scrollTo(viewport, 0);

    expect(button()).toBeNull();
  });
});
