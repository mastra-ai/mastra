// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { formatHierarchicalSpans } from '../../components/format-hierarchical-spans';

import { traceASpans, traceBSpans } from '../../components/thread-trace/__tests__/fixtures/thread-trace';
import { useExpandedSpanIds } from '../use-expanded-span-ids';

const treeA = formatHierarchicalSpans(traceASpans.spans);
const idsA = traceASpans.spans.map(span => span.spanId);

afterEach(() => cleanup());

describe('useExpandedSpanIds', () => {
  it('expands every span by default, including once the tree arrives after an empty first render', () => {
    const { result, rerender } = renderHook(({ tree }) => useExpandedSpanIds(tree), {
      initialProps: { tree: [] as typeof treeA },
    });
    expect(result.current.expandedSpanIds).toEqual([]);

    rerender({ tree: treeA });
    expect(result.current.expandedSpanIds).toEqual(idsA);
  });

  it('lets the user collapse a node with a functional update based on the current expanded set', () => {
    const { result } = renderHook(() => useExpandedSpanIds(treeA));

    act(() => result.current.setExpandedSpanIds(current => current.filter(id => id !== idsA[0])));

    expect(result.current.expandedSpanIds).toEqual(idsA.filter(id => id !== idsA[0]));
  });

  it('keeps the rows the user collapsed when the tree changes, and opens the spans that arrive later', () => {
    const { result, rerender } = renderHook(({ tree }) => useExpandedSpanIds(tree), {
      initialProps: { tree: treeA },
    });
    act(() => result.current.setExpandedSpanIds(current => current.filter(id => id !== idsA[0])));

    // The rest of the trace lands: its spans start open, the collapsed one stays collapsed.
    const treeAB = formatHierarchicalSpans([...traceASpans.spans, ...traceBSpans.spans]);
    rerender({ tree: treeAB });

    const idsAB = [...traceASpans.spans, ...traceBSpans.spans].map(span => span.spanId);
    expect(result.current.expandedSpanIds.toSorted()).toEqual(idsAB.filter(id => id !== idsA[0]).toSorted());
  });

  it('accepts a plain value update', () => {
    const { result } = renderHook(() => useExpandedSpanIds(treeA));

    act(() => result.current.setExpandedSpanIds([]));

    expect(result.current.expandedSpanIds).toEqual([]);
  });
});
