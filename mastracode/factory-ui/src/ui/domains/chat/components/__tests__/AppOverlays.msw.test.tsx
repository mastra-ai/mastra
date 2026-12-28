import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../../../e2e/ui/render';
import { useOverlays } from '@mastra/playground-ui/domains/factory/session/thread/chat/overlays';
import { GlobalSearchOverlay } from '../../../search/components/GlobalSearchOverlay';
import { OverlayTestProviders, useOverlayControllerHandlers } from './overlay-test-utils';

function OverlayLauncher() {
  const { open } = useOverlays();
  return (
    <>
      <button onClick={() => open('shortcuts')}>Shortcuts</button>
      <button onClick={() => open('search')}>Search</button>
      <GlobalSearchOverlay />
    </>
  );
}

function renderOverlays() {
  return renderWithProviders(
    <OverlayTestProviders>
      <OverlayLauncher />
    </OverlayTestProviders>,
  );
}

beforeEach(useOverlayControllerHandlers);

describe('Factory app overlays', () => {
  it('mounts and closes the keyboard-shortcuts dialog, listing the global search shortcut', async () => {
    const user = userEvent.setup();
    renderOverlays();

    await user.click(await screen.findByRole('button', { name: 'Shortcuts' }));
    expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    expect(screen.getByText('Search and navigate')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument();
  });

  it('mounts and closes the global-search dialog', async () => {
    const user = userEvent.setup();
    renderOverlays();

    await user.click(await screen.findByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('dialog', { name: 'Global search' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Global search' })).not.toBeInTheDocument();
  });
});
