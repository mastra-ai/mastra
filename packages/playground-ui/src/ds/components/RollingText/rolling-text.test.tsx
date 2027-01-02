// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RollingText } from './rolling-text';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Lays the words out wider than their line, as jsdom has no layout of its own. */
function overflowLine() {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(200);
}

describe('RollingText', () => {
  it('shows its words', () => {
    render(<RollingText>Reading agent.ts</RollingText>);

    expect(screen.getByText('Reading agent.ts')).toBeTruthy();
  });

  it('fades words wider than the line at its edge', () => {
    overflowLine();

    render(<RollingText fade>Searching for MessageList in packages</RollingText>);

    expect(screen.getByText('Searching for MessageList in packages').style.maskImage).not.toBe('');
  });

  it('drops the fade when it is turned off', () => {
    overflowLine();
    const { rerender } = render(<RollingText fade>Searching for MessageList in packages</RollingText>);

    rerender(<RollingText fade={false}>Searching for MessageList in packages</RollingText>);

    expect(screen.getByText('Searching for MessageList in packages').style.maskImage).toBe('');
  });
});
