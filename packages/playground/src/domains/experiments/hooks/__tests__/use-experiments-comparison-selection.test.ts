// @vitest-environment jsdom
import type { DatasetExperiment } from '@mastra/client-js';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { experiment } from '../../../datasets/components/datasets-list/__tests__/fixtures/datasets';
import {
  compareDisabledReason,
  comparePath,
  useExperimentsComparisonSelection,
} from '../use-experiments-comparison-selection';

const orphan = (id: string): DatasetExperiment => ({ ...experiment(id, ''), datasetId: null });

afterEach(() => cleanup());

describe('compareDisabledReason', () => {
  it('allows two experiments of the same dataset', () => {
    const picks = [experiment('a', 'ds-1'), experiment('b', 'ds-1')];

    expect(compareDisabledReason(picks)).toBeUndefined();
    expect(comparePath(picks)).toBe('/experiments/compare?dataset=ds-1&baseline=a&contender=b');
  });

  it('disables Compare for experiments without a dataset, as there is no page to compare them on', () => {
    const picks = [orphan('a'), orphan('b')];

    expect(compareDisabledReason(picks)).toBe('Only experiments with a dataset can be compared');
    expect(comparePath(picks)).toBeUndefined();
  });
});

describe('useExperimentsComparisonSelection', () => {
  it('selects the listed experiments when the only pick has left the list', () => {
    const { result, rerender } = renderHook(({ experiments }) => useExperimentsComparisonSelection(experiments), {
      initialProps: { experiments: [experiment('a', 'ds-1'), experiment('b', 'ds-1')] },
    });
    act(() => result.current.toggle('a'));

    rerender({ experiments: [experiment('b', 'ds-1'), experiment('c', 'ds-1')] });
    expect(result.current.selected).toEqual([]);

    act(() => result.current.toggleAll(['b', 'c']));

    expect(result.current.selected.map(picked => picked.id)).toEqual(['b', 'c']);
  });

  it('clears the selection when a listed experiment is picked', () => {
    const experiments = [experiment('a', 'ds-1'), experiment('b', 'ds-1')];
    const { result } = renderHook(() => useExperimentsComparisonSelection(experiments));
    act(() => result.current.toggle('a'));

    act(() => result.current.toggleAll(['a', 'b']));

    expect(result.current.selected).toEqual([]);
  });
});
