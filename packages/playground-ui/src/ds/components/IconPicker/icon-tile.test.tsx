// @vitest-environment jsdom

import { ICON_NAMES, parseIconAppearance } from '@internal/icons';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { IconTile } from './icon-tile';

afterEach(cleanup);

function tileIn(container: HTMLElement) {
  const tile = container.querySelector<HTMLElement>('[data-slot="icon-tile"]');
  if (!tile) throw new Error('IconTile rendered no tile');
  return tile;
}

describe('IconTile', () => {
  it.each(ICON_NAMES)('draws a glyph for %s', name => {
    const { container } = render(<IconTile appearance={{ name }} fallback="fallback" />);
    expect(tileIn(container).querySelector('svg')).not.toBeNull();
    expect(screen.queryByText('fallback')).toBeNull();
  });

  it('tints the tile and glyph in any hue, keeping the host style', () => {
    const { container } = render(
      <IconTile appearance={{ name: 'rocket', hue: 200 }} fallback={null} style={{ marginTop: 4 }} />,
    );
    const tile = tileIn(container);
    expect([...tile.classList]).toEqual(expect.arrayContaining(['bg-icon-hue-subtle', 'text-icon-hue']));
    expect(tile.style.getPropertyValue('--icon-hue')).toBe('200');
    expect(tile.style.marginTop).toBe('4px');
  });

  it('draws a tile without a hue in neutral', () => {
    const { container } = render(<IconTile appearance={{ name: 'rocket' }} fallback={null} />);
    expect([...tileIn(container).classList]).toEqual(
      expect.arrayContaining(['bg-fill-subtle', 'text-muted-foreground']),
    );
    expect(tileIn(container).style.getPropertyValue('--icon-hue')).toBe('');
  });

  // A control (Button, menu row) inks every glyph inside it that has no tone of its own.
  it.each([
    [{ name: 'rocket', hue: 44 }, 'hue'],
    [{ name: 'rocket' }, 'muted'],
  ] as const)('keeps the glyph in its color inside a control (%o)', (appearance, tone) => {
    const { container } = render(<IconTile appearance={appearance} fallback={null} />);
    expect(tileIn(container).querySelector('svg')?.getAttribute('data-tone')).toBe(tone);
  });

  it('draws the fallback on a neutral tile when there is no appearance', () => {
    const { container } = render(<IconTile appearance={undefined} fallback={<svg data-testid="host-default" />} />);
    expect(screen.getByTestId('host-default')).toBeDefined();
    expect(tileIn(container).classList.contains('bg-fill-subtle')).toBe(true);
  });

  it('draws the fallback for a stored name this build does not know', () => {
    render(
      <IconTile
        appearance={parseIconAppearance({ name: 'from-a-newer-release', hue: 44 })}
        fallback={<svg data-testid="host-default" />}
      />,
    );
    expect(screen.getByTestId('host-default')).toBeDefined();
  });

  it('is hidden from screen readers without a label', () => {
    const { container } = render(<IconTile appearance={{ name: 'rocket', hue: 44 }} fallback={null} />);
    expect(tileIn(container).getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('is named by its label', () => {
    render(<IconTile appearance={{ name: 'rocket', hue: 44 }} fallback={null} label="Launch board" />);
    expect(screen.getByRole('img', { name: 'Launch board' })).toBeDefined();
  });
});
