// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { OverlaysProvider } from '../overlays';
import type { OverlayName } from '../overlays';
import { useOverlays } from '../OverlaysContext';

// Search is drawn by the host, so its state is the provider's alone; shortcuts opens a modal that hides the probe.
const OVERLAY_NAMES: OverlayName[] = ['search', 'sidebar', 'shortcuts'];

function Probe() {
  const overlays = useOverlays();
  return (
    <div>
      {OVERLAY_NAMES.map(name => (
        <div key={name}>
          <span data-testid={`state-${name}`}>{overlays.isOpen(name) ? 'open' : 'closed'}</span>
          <button onClick={() => overlays.open(name)}>open {name}</button>
          <button onClick={() => overlays.close(name)}>close {name}</button>
          <button onClick={() => overlays.toggle(name)}>toggle {name}</button>
        </div>
      ))}
    </div>
  );
}

function renderProbe() {
  return render(
    <OverlaysProvider>
      <Probe />
    </OverlaysProvider>,
  );
}

function stateOf(name: OverlayName) {
  return screen.getByTestId(`state-${name}`).textContent;
}

describe('OverlaysProvider', () => {
  it('given a closed overlay, when opened, then only that overlay reports open', async () => {
    renderProbe();

    await userEvent.click(screen.getByRole('button', { name: 'open search' }));

    expect(stateOf('search')).toBe('open');
    for (const name of OVERLAY_NAMES.filter(n => n !== 'search')) {
      expect(stateOf(name)).toBe('closed');
    }
  });

  it('given two open overlays, when one is closed, then the other stays open', async () => {
    renderProbe();

    await userEvent.click(screen.getByRole('button', { name: 'open search' }));
    await userEvent.click(screen.getByRole('button', { name: 'open sidebar' }));
    await userEvent.click(screen.getByRole('button', { name: 'close search' }));

    expect(stateOf('search')).toBe('closed');
    expect(stateOf('sidebar')).toBe('open');
  });

  it('given an overlay, when toggled twice, then it returns to closed', async () => {
    renderProbe();

    await userEvent.click(screen.getByRole('button', { name: 'toggle search' }));
    expect(stateOf('search')).toBe('open');

    await userEvent.click(screen.getByRole('button', { name: 'toggle search' }));
    expect(stateOf('search')).toBe('closed');
  });

  it('given no provider, when useOverlays is called, then it throws a descriptive error', () => {
    expect(() => render(<Probe />)).toThrow('useOverlays must be used within an OverlaysProvider');
  });
});
