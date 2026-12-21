// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { bucketCountRows } from '../../lib/histogram-buckets';
import {
  ObservabilityHistogram,
  ObservabilityHistogramError,
  ObservabilityHistogramSkeleton,
} from '../observability-histogram';

afterEach(cleanup);

const WINDOW = { from: '2026-08-31T00:00:00.000Z', to: '2026-08-31T12:00:00.000Z' };
const buckets = bucketCountRows(
  [
    { bucket: '2026-08-31T10:00:00.000Z', measures: { count: 4, errorCount: 1 } },
    { bucket: '2026-08-31T11:00:00.000Z', measures: { count: 5, errorCount: 0 } },
  ],
  WINDOW,
);

describe('ObservabilityHistogram', () => {
  it('announces the totals of its buckets', () => {
    render(<ObservabilityHistogram label="Traces over time" resourceLabel="Traces" buckets={buckets} />);

    expect(screen.getByRole('region', { name: 'Traces over time' }).textContent).toContain('9 traces, 1 errors');
  });
});

describe('ObservabilityHistogramSkeleton', () => {
  it('holds the chart region while the counts load', () => {
    render(<ObservabilityHistogramSkeleton label="Traces over time" />);

    expect(screen.getByRole('region', { name: 'Traces over time' }).getAttribute('aria-busy')).toBe('true');
  });
});

describe('ObservabilityHistogramError', () => {
  it('says the chart could not be loaded', () => {
    render(<ObservabilityHistogramError label="Traces over time" />);

    expect(screen.getByText("Couldn't load the chart.")).toBeTruthy();
  });
});
