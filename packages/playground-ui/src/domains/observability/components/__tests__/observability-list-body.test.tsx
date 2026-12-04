// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ObservabilityListBody } from '../observability-list-body';

const chart = <section aria-label="Traces over time" />;
const toolbar = <div role="toolbar" aria-label="Filters" />;

describe('ObservabilityListBody', () => {
  afterEach(cleanup);

  describe('when the list renders', () => {
    it('places the chart between the toolbar and the list', () => {
      render(
        <ObservabilityListBody toolbar={toolbar} chart={chart}>
          <ul aria-label="Traces" />
        </ObservabilityListBody>,
      );

      const order = [
        screen.getByRole('toolbar', { name: 'Filters' }),
        screen.getByRole('region', { name: 'Traces over time' }),
        screen.getByRole('list', { name: 'Traces' }),
      ];
      expect(order[0].compareDocumentPosition(order[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(order[1].compareDocumentPosition(order[2]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });

  describe('when the host fills the fallback (the list failed, or has nothing to show)', () => {
    const withFallback = () =>
      render(
        <ObservabilityListBody toolbar={toolbar} chart={chart} fallback={<p>Failed</p>}>
          <ul aria-label="Traces" />
        </ObservabilityListBody>,
      );

    it('shows it in place of the list', () => {
      withFallback();

      expect(screen.getByText('Failed')).toBeTruthy();
      expect(screen.queryByRole('list', { name: 'Traces' })).toBeNull();
    });

    it('hides the chart', () => {
      withFallback();

      expect(screen.queryByRole('region', { name: 'Traces over time' })).toBeNull();
    });

    it('keeps the toolbar', () => {
      withFallback();

      expect(screen.getByRole('toolbar', { name: 'Filters' })).toBeTruthy();
    });
  });
});
