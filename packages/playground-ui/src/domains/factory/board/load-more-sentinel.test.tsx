// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoadMoreSentinel } from './load-more-sentinel';

const observers = new Set<TestIntersectionObserver>();

class TestIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = '';
  readonly scrollMargin = '';
  readonly thresholds = [];
  private readonly targets: Element[] = [];
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    this.targets.push(target);
    observers.add(this);
  }
  unobserve() {}
  disconnect() {
    observers.delete(this);
  }
  takeRecords() {
    return [];
  }
  intersect() {
    const entries = this.targets.map(
      target => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry,
    );
    this.callback(entries, this);
  }
}

const scrollEndIntoView = () => act(() => observers.forEach(observer => observer.intersect()));

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', TestIntersectionObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  observers.clear();
});

/**
 * A list whose pages land like a board's: the rows arrive first, and the page's promise settles in the
 * list's own effect afterwards, once the sentinel's effects already ran for the new rows.
 */
function PagedList({ pageSize, total, reads }: { pageSize: number; total: number; reads: { count: number } }) {
  const [rows, setRows] = useState(pageSize);
  const waiting = useRef<(() => void)[]>([]);
  useEffect(() => {
    const settled = waiting.current;
    waiting.current = [];
    for (const resolve of settled) resolve();
  }, [rows]);
  return (
    <>
      <p>{rows} rows</p>
      <LoadMoreSentinel
        hasNextPage={rows < total}
        loaded={rows}
        label="Load more"
        onLoadMore={() => {
          reads.count += 1;
          setTimeout(() => setRows(current => Math.min(current + pageSize, total)));
          return new Promise<void>(resolve => waiting.current.push(resolve));
        }}
      />
    </>
  );
}

describe('LoadMoreSentinel', () => {
  it('loads page after page while the end of the list stays in view', async () => {
    const reads = { count: 0 };
    render(<PagedList pageSize={10} total={40} reads={reads} />);
    scrollEndIntoView();
    expect(await screen.findByText('40 rows')).toBeTruthy();
    expect(reads.count).toBe(3);
  });

  it('stops at a page that adds nothing, leaving the button to ask again', async () => {
    let asked = 0;
    render(
      <LoadMoreSentinel
        hasNextPage
        loaded={5}
        label="Load more"
        onLoadMore={() => {
          asked += 1;
          return Promise.resolve();
        }}
      />,
    );
    scrollEndIntoView();
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeTruthy();
    await waitFor(() => expect(asked).toBe(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(asked).toBe(1);
  });
});
