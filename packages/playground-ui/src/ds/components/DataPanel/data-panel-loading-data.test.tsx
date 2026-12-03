// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { DataPanelLoadingData } from './data-panel-loading-data';

afterEach(cleanup);

describe('DataPanelLoadingData', () => {
  it('names the loading status after text children', () => {
    render(<DataPanelLoadingData>Loading span details...</DataPanelLoadingData>);
    expect(screen.getByRole('status', { name: 'Loading span details' })).toBeDefined();
    expect(screen.getByText('Loading span details...')).toBeDefined();
  });

  it('still shows custom content passed as children', () => {
    render(
      <DataPanelLoadingData>
        <strong>Fetching trace</strong>
      </DataPanelLoadingData>,
    );
    expect(screen.getByText('Fetching trace')).toBeDefined();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeDefined();
  });
});
