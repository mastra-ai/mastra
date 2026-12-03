// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { DataDetailsPanel } from './index';

afterEach(cleanup);

describe('DataDetailsPanel.LoadingData', () => {
  it('keeps its "Loading..." caption when given no children', () => {
    render(<DataDetailsPanel.LoadingData />);
    expect(screen.getByText('Loading...')).toBeDefined();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeDefined();
  });

  it('shows the caption it is given', () => {
    render(<DataDetailsPanel.LoadingData>Loading trace data...</DataDetailsPanel.LoadingData>);
    expect(screen.getByText('Loading trace data...')).toBeDefined();
    expect(screen.getByRole('status', { name: 'Loading trace data' })).toBeDefined();
  });
});
