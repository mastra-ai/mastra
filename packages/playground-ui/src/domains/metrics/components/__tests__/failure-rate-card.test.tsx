// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FailureRate } from './fixtures/hosts/failure-rate';
import { pendingMetrics, renderInMetrics, seedMetrics } from './metrics-msw';

describe('FailureRateCard', () => {
  it('shows its title while the data loads', () => {
    pendingMetrics();
    renderInMetrics(<FailureRate />);
    expect(screen.getByText('Failure rate')).toBeDefined();
    expect(screen.queryByText('20.0%')).toBeNull();
  });

  it('shows the share of runs that failed', async () => {
    seedMetrics();
    renderInMetrics(<FailureRate />);
    expect(await screen.findByText('20.0%')).toBeDefined();
  });

  it('calls the handler from "View errors in logs"', async () => {
    seedMetrics();
    const onViewErrors = vi.fn();
    renderInMetrics(<FailureRate onViewErrors={onViewErrors} />);
    fireEvent.click(await screen.findByRole('button', { name: 'View errors in logs' }));
    expect(onViewErrors).toHaveBeenCalledOnce();
  });
});
