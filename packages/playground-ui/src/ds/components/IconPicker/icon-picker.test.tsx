// @vitest-environment jsdom

import { ICON_NAMES, parseIconAppearance } from '@internal/icons';
import type { IconAppearance } from '@internal/icons';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IconPicker,
  IconPickerColors,
  IconPickerContent,
  IconPickerGrid,
  IconPickerHeader,
  IconPickerSearch,
  IconPickerTrigger,
} from './icon-picker';

afterEach(cleanup);

function Harness({ initial, defaultHue }: { initial?: IconAppearance; defaultHue?: number }) {
  const [value, setValue] = useState(initial);
  return (
    <IconPicker
      value={value}
      defaultHue={defaultHue}
      fallback={<span>default</span>}
      onValueChange={next => {
        emitted(next);
        setValue(next);
      }}
    >
      <IconPickerTrigger label="Board icon" />
      <IconPickerContent>
        <IconPickerHeader>
          <IconPickerSearch />
          <IconPickerColors />
        </IconPickerHeader>
        <IconPickerGrid />
      </IconPickerContent>
    </IconPicker>
  );
}

const emitted = vi.fn<(next: IconAppearance | undefined) => void>();

// jsdom has no Web Animations API. A spy stands in for it, so tests can read the pulse wave.
const cancel = vi.fn();
const animate = vi.fn(() => ({ cancel }) as unknown as Animation);
beforeEach(() => {
  animate.mockClear();
  cancel.mockClear();
  Element.prototype.animate = animate;
});

async function open(initial?: IconAppearance, defaultHue?: number) {
  emitted.mockClear();
  const user = userEvent.setup();
  render(<Harness initial={initial} defaultHue={defaultHue} />);
  await user.click(screen.getByRole('button', { name: /^Board icon/ }));
  await screen.findByRole('toolbar', { name: 'Icons' });
  return user;
}

const icon = (name: string) => screen.getByRole('button', { name });
const gridCells = () => within(screen.getByRole('toolbar', { name: 'Icons' })).getAllByRole('button');

describe('IconPicker', () => {
  it('searches and picks an icon in the current color, then closes', async () => {
    const user = await open(undefined, 44);

    await user.type(screen.getByRole('searchbox', { name: 'Search icons' }), 'rock');
    expect(screen.getAllByRole('button', { pressed: false }).map(cell => cell.getAttribute('aria-label'))).toEqual([
      'Rocket',
    ]);
    await user.click(icon('Rocket'));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'rocket', hue: 44 });
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(screen.getByRole('button', { name: 'Board icon: Rocket, Orange' })).toBeTruthy();
  });

  it('picks the first match with Enter in the search', async () => {
    const user = await open();

    await user.type(screen.getByRole('searchbox', { name: 'Search icons' }), 'rock{Enter}');

    expect(emitted).toHaveBeenLastCalledWith({ name: 'rocket' });
  });

  it('does nothing on Enter before anything is typed', async () => {
    const user = await open();

    await user.type(screen.getByRole('searchbox', { name: 'Search icons' }), '{Enter}');

    expect(emitted).not.toHaveBeenCalled();
    expect(screen.getByRole('toolbar', { name: 'Icons' })).toBeTruthy();
  });

  it('names the picker dialog and keeps the colors behind one swatch until it is opened', async () => {
    await open({ name: 'bot', hue: 256 });

    expect(screen.getByRole('dialog', { name: 'Choose an icon' })).toBeTruthy();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByRole('button', { name: 'Color: Blue' })).toBeTruthy();
  });

  it('applies a clicked color at once when an icon is set, and gives the row back to the search', async () => {
    const user = await open({ name: 'bot', hue: 256 });
    const toggle = screen.getByRole('button', { name: 'Color: Blue' });

    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('searchbox', { name: 'Search icons' }).closest('[inert]')).not.toBeNull();
    await user.click(screen.getByRole('radio', { name: 'Green' }));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'bot', hue: 154 });
    expect(screen.queryByRole('radiogroup', { name: 'Color' })).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('searchbox', { name: 'Search icons' }).closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(toggle);
    expect(screen.getByRole('dialog', { name: 'Choose an icon' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Color: Green' })).toBeTruthy();
  });

  it('focuses the current color on opening, moves with arrow keys, and Escape folds the colors before the picker', async () => {
    const user = await open({ name: 'bot', hue: 256 });

    await user.click(screen.getByRole('button', { name: 'Color: Blue' }));
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Blue' }));
    await user.keyboard('{ArrowRight}');

    expect(emitted).toHaveBeenLastCalledWith({ name: 'bot', hue: 294 });
    expect(screen.getByRole('radiogroup', { name: 'Color' })).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('radiogroup', { name: 'Color' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Color: Purple' }));
    expect(screen.getByRole('dialog', { name: 'Choose an icon' })).toBeTruthy();
  });

  it('ripples a new color out from the top-left icon, leaving the default still', async () => {
    const user = await open({ name: 'bot', hue: 256 });
    const cells = gridCells();
    // 8 columns: the first icon sits right of the default, then one step right and one step down are equally far.
    const nearTopLeft = [cells[1], cells[2], cells[9], cells[10]];

    // Each color waits for its glyph's charge (108ms) on top of its place in the wave; the default never turns.
    expect(cells[0]?.style.transitionDelay).toBe('');
    expect(nearTopLeft.map(cell => cell?.style.transitionDelay)).toEqual(['126ms', '144ms', '144ms', '162ms']);
    expect(animate).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Color: Blue' }));
    await user.click(screen.getByRole('radio', { name: 'Green' }));

    // The glyphs pulse on the same wave, the default cell's glyph left out.
    const pulseDelays = new Map(
      animate.mock.contexts.map((glyph, call) => [(glyph as Element).parentElement, animate.mock.calls[call]?.[1]]),
    );
    expect(pulseDelays.has(cells[0] ?? null)).toBe(false);
    expect(nearTopLeft.map(cell => (pulseDelays.get(cell ?? null) as KeyframeAnimationOptions)?.delay)).toEqual([
      18, 36, 36, 54,
    ]);
    expect(pulseDelays.size).toBe(cells.length - 1);
  });

  it('changes color without a pulse in a browser that has no Web Animations', async () => {
    Reflect.deleteProperty(Element.prototype, 'animate');
    const user = await open({ name: 'bot', hue: 256 });

    await user.click(screen.getByRole('button', { name: 'Color: Blue' }));
    await user.click(screen.getByRole('radio', { name: 'Green' }));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'bot', hue: 154 });
    expect(screen.getByRole('button', { name: 'Color: Green' })).toBeTruthy();
  });

  it('restarts the pulse wave when the color changes again mid-wave', async () => {
    const user = await open({ name: 'bot', hue: 256 });
    await user.click(screen.getByRole('button', { name: 'Color: Blue' }));
    await user.click(screen.getByRole('radio', { name: 'Green' }));
    const firstWave = animate.mock.calls.length;

    await user.click(screen.getByRole('button', { name: 'Color: Green' }));
    await user.click(screen.getByRole('radio', { name: 'Purple' }));

    expect(cancel).toHaveBeenCalledTimes(firstWave);
    expect(animate).toHaveBeenCalledTimes(firstWave * 2);
  });

  it('folds the colors when Tab moves on to the icons, giving the row back to the search', async () => {
    const user = await open({ name: 'bot', hue: 256 });
    const toggle = screen.getByRole('button', { name: 'Color: Blue' });
    await user.click(toggle);

    await user.tab();

    expect(gridCells()).toContain(document.activeElement);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('searchbox', { name: 'Search icons' }).closest('[inert]')).toBeNull();
  });

  it('closes the colors by playing their opening backwards', async () => {
    const user = await open({ name: 'bot', hue: 256 });
    await user.click(screen.getByRole('button', { name: 'Color: Blue' }));
    const row = screen.getByRole('radiogroup', { name: 'Color' });
    const search = screen.getByRole('searchbox', { name: 'Search icons' }).closest<HTMLElement>('[inert]');
    const ends = [screen.getByRole('radio', { name: 'Neutral' }), screen.getByRole('radio', { name: 'Pink' })];
    const delays = () => [...ends, row, search].map(part => part?.style.transitionDelay);

    // Opening: the swatches grow out of the button at the right end, while the search leaves at once.
    expect(delays()).toEqual(['160ms', '0ms', '0ms', '0ms']);

    await user.click(screen.getByRole('radio', { name: 'Green' }));
    // Closing: the far end leaves first, and the row and the search wait until the last swatch is gone.
    expect(delays()).toEqual(['0ms', '160ms', '160ms', '160ms']);
  });

  it('keeps a color for the next pick when no icon is set', async () => {
    const user = await open();

    await user.click(screen.getByRole('button', { name: 'Color: Neutral' }));
    await user.click(screen.getByRole('radio', { name: 'Pink' }));
    expect(emitted).not.toHaveBeenCalled();
    await user.click(icon('Star'));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'star', hue: 356 });
  });

  it('says so when nothing matches, in a live region that was already there', async () => {
    const user = await open();
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');

    await user.type(screen.getByRole('searchbox', { name: 'Search icons' }), 'zebra');

    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('No icons match “zebra”');
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('moves focus by one with left/right and by a row with up/down, and picks with Enter', async () => {
    const user = await open();
    const cells = gridCells();
    const at = (index: number) => cells[index]?.getAttribute('aria-label');

    act(() => cells[1]?.focus());
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement?.getAttribute('aria-label')).toBe(at(2));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement?.getAttribute('aria-label')).toBe(at(10));
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement?.getAttribute('aria-label')).toBe(at(11));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement?.getAttribute('aria-label')).toBe(at(3));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement?.getAttribute('aria-label')).toBe(at(3));
    await user.keyboard('{Enter}');

    // The default leads the grid, so the fourth cell is the third icon.
    expect(emitted).toHaveBeenLastCalledWith({ name: ICON_NAMES[2] });
  });

  it('jumps to the default and the last icon with Home and End', async () => {
    const user = await open();
    const cells = gridCells();

    act(() => cells[3]?.focus());
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(cells.at(-1));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(icon('Default icon'));
  });

  it('moves down into a shorter last row onto its last icon', async () => {
    const user = await open();
    const cells = gridCells();
    const lastFullRowEnd = Math.floor((cells.length - 1) / 8) * 8 - 1;

    act(() => cells[lastFullRowEnd]?.focus());
    await user.keyboard('{ArrowDown}');

    expect(document.activeElement).toBe(cells.at(-1));
  });

  it('goes back to the host default from the first cell, which draws the fallback', async () => {
    const user = await open({ name: 'bot', hue: 256 });

    expect(gridCells()[0]).toBe(icon('Default icon'));
    expect(icon('Default icon').textContent).toBe('default');
    await user.click(icon('Default icon'));

    expect(emitted).toHaveBeenLastCalledWith(undefined);
    expect(screen.getByRole('button', { name: 'Board icon' }).textContent).toBe('default');
  });

  it('keeps the cleared icon color for the next pick', async () => {
    const user = await open({ name: 'bot', hue: 256 });

    await user.click(icon('Default icon'));
    await user.click(screen.getByRole('button', { name: 'Board icon' }));
    await user.click(await screen.findByRole('button', { name: 'Star' }));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'star', hue: 256 });
  });

  it('draws a stored hue out of range as Neutral', async () => {
    await open(parseIconAppearance({ name: 'rocket', hue: 400 }));

    expect(screen.getByRole('button', { name: 'Board icon: Rocket, Neutral' })).toBeTruthy();
  });

  it('names a hue no swatch has by its degrees, checks no swatch, and keeps it until another is picked', async () => {
    const user = await open({ name: 'rocket', hue: 200 });

    expect(screen.getByRole('button', { name: 'Board icon: Rocket, Hue 200°' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Color: Hue 200°' }));
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Neutral' }));
    await user.click(screen.getByRole('radio', { name: 'Blue' }));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'rocket', hue: 256 });
  });

  it('follows the host default hue until a hue is chosen', async () => {
    const user = userEvent.setup();
    const withDefault = (defaultHue: number) => (
      <IconPicker value={undefined} defaultHue={defaultHue} fallback={<span>default</span>} onValueChange={emitted}>
        <IconPickerTrigger label="Board icon" />
        <IconPickerContent>
          <IconPickerGrid />
        </IconPickerContent>
      </IconPicker>
    );
    const { rerender } = render(withDefault(0));
    emitted.mockClear();
    // The host's default changes, as when a phase moves from resting to working.
    rerender(withDefault(256));
    await user.click(screen.getByRole('button', { name: /^Board icon/ }));
    await user.click(await screen.findByRole('button', { name: 'Star' }));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'star', hue: 256 });
  });

  it('keeps a neutral icon neutral, not the hue chosen before it', async () => {
    const user = await open(undefined, 44);

    await user.click(screen.getByRole('button', { name: 'Color: Orange' }));
    await user.click(screen.getByRole('radio', { name: 'Neutral' }));
    await user.click(icon('Star'));

    expect(emitted).toHaveBeenLastCalledWith({ name: 'star', hue: undefined });
    expect(screen.getByRole('button', { name: 'Board icon: Star, Neutral' })).toBeTruthy();
  });

  it('marks the default pressed while no icon is set, and leaves it out of a search', async () => {
    const user = await open();

    expect(screen.getAllByRole('button', { pressed: true }).map(cell => cell.getAttribute('aria-label'))).toEqual([
      'Default icon',
    ]);
    await user.type(screen.getByRole('searchbox', { name: 'Search icons' }), 'rock');
    expect(screen.queryByRole('button', { name: 'Default icon' })).toBeNull();
  });

  it('marks the current icon pressed and the colors as a labelled radio group', async () => {
    const user = await open({ name: 'rocket', hue: 294 });

    expect(screen.getAllByRole('button', { pressed: true }).map(cell => cell.getAttribute('aria-label'))).toEqual([
      'Rocket',
    ]);
    await user.click(screen.getByRole('button', { name: 'Color: Purple' }));
    const colors = screen.getByRole('radiogroup', { name: 'Color' });
    expect(colors.querySelectorAll('[role="radio"]')).toHaveLength(9);
    expect(screen.getByRole('radio', { name: 'Purple' }).getAttribute('aria-checked')).toBe('true');
  });

  it('shows every icon again after closing a search', async () => {
    const user = await open();
    const all = screen.getAllByRole('button', { pressed: false }).length;

    await user.type(screen.getByRole('searchbox', { name: 'Search icons' }), 'rock');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Board icon' }));
    await screen.findByRole('toolbar', { name: 'Icons' });

    expect(screen.getAllByRole('button', { pressed: false })).toHaveLength(all);
  });
});
