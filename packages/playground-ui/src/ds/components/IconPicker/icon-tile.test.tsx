// @vitest-environment jsdom

import { ICON_COLORS, ICON_NAMES, parseIconAppearance } from '@internal/icons';
import type { IconColor } from '@internal/icons';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { IconTile } from './icon-tile';

afterEach(cleanup);

function tileIn(container: HTMLElement) {
  const tile = container.querySelector<HTMLElement>('[data-slot="icon-tile"]');
  if (!tile) throw new Error('IconTile rendered no tile');
  return tile;
}

/** Written out rather than read from ICON_COLOR_STYLES, so a wrong or missing entry there fails. */
function expectedClasses(color: IconColor) {
  if (color === 'neutral') return ['bg-fill-subtle', 'text-muted-foreground'];
  return [`bg-badge-${color}-subtle`, `text-badge-${color}-indicator`];
}

describe('IconTile', () => {
  it.each(ICON_NAMES)('draws a glyph for %s', name => {
    const { container } = render(<IconTile appearance={{ name, color: 'neutral' }} fallback="fallback" />);
    expect(tileIn(container).querySelector('svg')).not.toBeNull();
    expect(screen.queryByText('fallback')).toBeNull();
  });

  it.each(ICON_COLORS)('tints the tile and glyph %s', color => {
    const { container } = render(<IconTile appearance={{ name: 'rocket', color }} fallback={null} />);
    expect([...tileIn(container).classList]).toEqual(expect.arrayContaining(expectedClasses(color)));
  });

  // A control (Button, menu row) inks every glyph inside it that has no tone of its own.
  it.each(ICON_COLORS)('keeps the %s glyph in its color inside a control', color => {
    const { container } = render(<IconTile appearance={{ name: 'rocket', color }} fallback={null} />);
    expect(tileIn(container).querySelector('svg')?.getAttribute('data-tone')).toBe(
      color === 'neutral' ? 'muted' : color,
    );
  });

  it('draws the fallback on a neutral tile when there is no appearance', () => {
    const { container } = render(<IconTile appearance={undefined} fallback={<svg data-testid="host-default" />} />);
    expect(screen.getByTestId('host-default')).toBeDefined();
    expect(tileIn(container).classList.contains('bg-fill-subtle')).toBe(true);
  });

  it('draws the fallback for a stored name this build does not know', () => {
    render(
      <IconTile
        appearance={parseIconAppearance({ name: 'from-a-newer-release', color: 'orange' })}
        fallback={<svg data-testid="host-default" />}
      />,
    );
    expect(screen.getByTestId('host-default')).toBeDefined();
  });

  it('is hidden from screen readers without a label', () => {
    const { container } = render(<IconTile appearance={{ name: 'rocket', color: 'orange' }} fallback={null} />);
    expect(tileIn(container).getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('is named by its label', () => {
    render(<IconTile appearance={{ name: 'rocket', color: 'orange' }} fallback={null} label="Launch board" />);
    expect(screen.getByRole('img', { name: 'Launch board' })).toBeDefined();
  });
});
