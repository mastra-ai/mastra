// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ICON_COLOR_STYLES } from './icon-color-styles';
import { IconTile } from './icon-tile';
import { ICON_COLORS, ICON_NAMES, parseIconAppearance } from './lib/icon-appearance';

afterEach(cleanup);

const tileIn = (container: HTMLElement) => container.querySelector('[data-slot="icon-tile"]');

describe('IconTile', () => {
  it.each(ICON_NAMES)('draws a glyph for %s', name => {
    const { container } = render(<IconTile appearance={{ name, color: 'neutral' }} fallback="fallback" />);
    expect(tileIn(container)?.querySelector('svg')).not.toBeNull();
    expect(screen.queryByText('fallback')).toBeNull();
  });

  it.each(ICON_COLORS)('tints the tile and glyph %s', color => {
    const { container } = render(<IconTile appearance={{ name: 'rocket', color }} fallback={null} />);
    const tile = tileIn(container);
    expect(tile?.classList.contains(ICON_COLOR_STYLES[color].tile)).toBe(true);
    expect(tile?.classList.contains(ICON_COLOR_STYLES[color].glyph)).toBe(true);
  });

  it('draws the fallback on a neutral tile when there is no appearance', () => {
    const { container } = render(<IconTile appearance={undefined} fallback={<svg data-testid="host-default" />} />);
    expect(screen.getByTestId('host-default')).toBeDefined();
    expect(tileIn(container)?.classList.contains(ICON_COLOR_STYLES.neutral.tile)).toBe(true);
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
    expect(tileIn(container)?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('is named by its label', () => {
    render(<IconTile appearance={{ name: 'rocket', color: 'orange' }} fallback={null} label="Launch board" />);
    expect(screen.getByRole('img', { name: 'Launch board' })).toBeDefined();
  });
});
