// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Scores } from './fixtures/hosts/scores';
import { pendingMetrics, renderInMetrics } from './metrics-msw';

describe('ScoresCard', () => {
  it('shows its title while the data loads', () => {
    pendingMetrics();
    renderInMetrics(<Scores />);
    expect(screen.getByText('Scores')).toBeDefined();
  });
});
