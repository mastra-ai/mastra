// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  BoardIcon,
  PhaseIcon,
  laneHeaderTintClass,
  laneTintClass,
  phaseAppearance,
  phaseColorClass,
} from './board-icons';
import type { BoardPhaseKind } from './board-icons';

afterEach(() => {
  cleanup();
});

const KINDS: BoardPhaseKind[] = ['resting', 'working', 'terminal'];

function glyphOf(container: HTMLElement): string | null | undefined {
  return container.querySelector('svg')?.getAttribute('data-central-icon');
}

function fileUrls(container: HTMLElement): string[] {
  return [...container.querySelectorAll('*')]
    .flatMap(element => [...(element.getAttribute('style') ?? '').matchAll(/url\(\s*["']?([^"')]+)/g)])
    .map(match => match[1])
    .filter(url => !url.startsWith('data:'));
}

describe('phaseAppearance', () => {
  it('draws a phase with the icon stored on it, whatever its kind', () => {
    expect(phaseAppearance({ kind: 'working', icon: { name: 'rocket', color: 'orange' } })).toEqual({
      name: 'rocket',
      color: 'orange',
    });
  });

  it('draws a phase without an icon by its kind', () => {
    expect(phaseAppearance({ kind: 'resting', icon: null })).toEqual({ name: 'circle-dashed', color: 'neutral' });
    expect(phaseAppearance({ kind: 'working' })).toEqual({ name: 'progress-half', color: 'blue' });
    expect(phaseAppearance({ kind: 'terminal', icon: null })).toEqual({ name: 'circle-check', color: 'green' });
  });

  it('draws a phase of unknown kind as resting', () => {
    expect(phaseAppearance({})).toEqual({ name: 'circle-dashed', color: 'neutral' });
    // A kind a newer server added reaches the UI untyped, as it does over the wire.
    const newerKind: BoardPhaseKind = JSON.parse('"archived"');
    expect(phaseAppearance({ kind: newerKind })).toEqual({ name: 'circle-dashed', color: 'neutral' });
    expect(laneTintClass(phaseAppearance({ kind: newerKind }))).toBe('bg-fill-subtle');
  });

  it('falls back to the kind default for an icon name this build does not know', () => {
    expect(phaseAppearance({ kind: 'terminal', icon: { name: 'icon-from-a-newer-ui', color: 'pink' } })).toEqual({
      name: 'circle-check',
      color: 'green',
    });
  });

  it('keeps a known icon in neutral when its color is one this build does not know', () => {
    expect(phaseAppearance({ kind: 'working', icon: { name: 'rocket', color: 'teal' } })).toEqual({
      name: 'rocket',
      color: 'neutral',
    });
  });
});

describe('PhaseIcon', () => {
  it('draws the stored glyph in the stored color', () => {
    const { container } = render(<PhaseIcon kind="working" icon={{ name: 'rocket', color: 'orange' }} decorative />);

    expect(glyphOf(container)).toBe('IconRocket');
    expect(container.querySelector('svg')?.getAttribute('class')).toContain('text-badge-orange-indicator');
  });

  it.each([
    ['resting', 'IconCircleDashed'],
    ['working', 'ProgressHalfIcon'],
    ['terminal', 'IconCircleCheck'],
  ] as const)('draws a %s phase without an icon with its kind default', (kind, glyph) => {
    const { container } = render(<PhaseIcon kind={kind} icon={null} decorative />);

    expect(glyphOf(container)).toBe(glyph);
  });

  it.each(KINDS)('draws a %s phase without asking the host for a file', kind => {
    const { container } = render(<PhaseIcon kind={kind} decorative />);

    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    expect(fileUrls(container)).toEqual([]);
  });

  it('names the phase by its kind when it stands alone', () => {
    render(<PhaseIcon kind="working" icon={{ name: 'rocket', color: 'orange' }} />);

    expect(screen.getByRole('img', { name: 'working phase' })).toBeDefined();
  });

  // A control (Button, menu row) inks every glyph inside it that has no tone of its own.
  it.each([
    [{ name: 'rocket', color: 'orange' }, 'orange'],
    [null, 'blue'],
    [{ name: 'rocket', color: 'neutral' }, 'muted'],
  ] as const)('keeps its color inside a control (%o)', (icon, tone) => {
    const { container } = render(<PhaseIcon kind="working" icon={icon} decorative />);

    expect(container.querySelector('svg')?.getAttribute('data-tone')).toBe(tone);
  });
});

describe('BoardIcon', () => {
  it('keeps the stored color inside a control', () => {
    const { container } = render(<BoardIcon icon={{ name: 'bug', color: 'red' }} />);

    expect(container.querySelector('svg')?.getAttribute('data-tone')).toBe('red');
  });

  it('draws the board glyph in its control ink while the board has no icon', () => {
    const { container } = render(<BoardIcon icon={null} />);

    expect(glyphOf(container)).toBe('IconKanbanView');
    expect(container.querySelector('svg')?.hasAttribute('data-tone')).toBe(false);
  });
});

describe('lane tints', () => {
  it('tint the lane header, the span and the text in the color stored on the phase', () => {
    const appearance = phaseAppearance({ kind: 'terminal', icon: { name: 'trophy', color: 'amber' } });

    expect(laneHeaderTintClass(appearance)).toContain('from-badge-amber-subtle');
    expect(laneTintClass(appearance)).toBe('bg-badge-amber-subtle');
    expect(phaseColorClass(appearance)).toBe('text-badge-amber-indicator');
  });

  it('tint a phase without an icon in its kind default color', () => {
    expect(laneHeaderTintClass(phaseAppearance({ kind: 'working' }))).toContain('from-badge-blue-subtle');
    expect(laneHeaderTintClass(phaseAppearance({ kind: 'resting' }))).toContain('from-fill-subtle');
  });
});
