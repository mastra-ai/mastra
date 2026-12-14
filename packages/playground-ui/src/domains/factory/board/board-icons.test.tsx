// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { BoardIcon, PhaseIcon, laneHeaderTintClass, phaseAppearance, phasePaint } from './board-icons';
import type { BoardPhaseKind } from './board-icons';

afterEach(() => {
  cleanup();
});

const KINDS: BoardPhaseKind[] = ['resting', 'working', 'terminal'];

function glyphOf(container: HTMLElement): string | null | undefined {
  return container.querySelector('svg')?.getAttribute('data-central-icon');
}

function hueOf(element: Element | null | undefined): string | undefined {
  return element instanceof HTMLElement || element instanceof SVGElement
    ? element.style.getPropertyValue('--icon-hue') || undefined
    : undefined;
}

function fileUrls(container: HTMLElement): string[] {
  return [...container.querySelectorAll('*')]
    .flatMap(element => [...(element.getAttribute('style') ?? '').matchAll(/url\(\s*["']?([^"')]+)/g)])
    .map(match => match[1])
    .filter(url => !url.startsWith('data:'));
}

describe('phaseAppearance', () => {
  it('draws a phase with the icon stored on it, whatever its kind', () => {
    expect(phaseAppearance({ kind: 'working', icon: { name: 'rocket', hue: 44 } })).toEqual({
      name: 'rocket',
      hue: 44,
    });
  });

  it('draws a phase without an icon by its kind', () => {
    expect(phaseAppearance({ kind: 'resting', icon: null })).toEqual({ name: 'circle-dashed' });
    expect(phaseAppearance({ kind: 'working' })).toEqual({ name: 'progress-half', hue: 256 });
    expect(phaseAppearance({ kind: 'terminal', icon: null })).toEqual({ name: 'circle-check', hue: 154 });
  });

  it('draws a phase of unknown kind as resting', () => {
    expect(phaseAppearance({})).toEqual({ name: 'circle-dashed' });
    // A kind a newer server added reaches the UI untyped, as it does over the wire.
    const newerKind: BoardPhaseKind = JSON.parse('"archived"');
    expect(phaseAppearance({ kind: newerKind })).toEqual({ name: 'circle-dashed' });
    expect(phasePaint({ kind: newerKind }).tile).toBe('bg-fill-subtle');
  });

  it('falls back to the kind default for an icon name this build does not know', () => {
    expect(phaseAppearance({ kind: 'terminal', icon: { name: 'icon-from-a-newer-ui', hue: 356 } })).toEqual({
      name: 'circle-check',
      hue: 154,
    });
  });

  it('keeps a known icon in neutral when its hue is out of range', () => {
    expect(phaseAppearance({ kind: 'working', icon: { name: 'rocket', hue: 400 } })).toEqual({ name: 'rocket' });
  });
});

describe('PhaseIcon', () => {
  it('draws the stored glyph in the stored hue', () => {
    const { container } = render(<PhaseIcon kind="working" icon={{ name: 'rocket', hue: 200 }} decorative />);

    expect(glyphOf(container)).toBe('IconRocket');
    expect(container.querySelector('svg')?.getAttribute('class')).toContain('text-icon-hue');
    expect(hueOf(container.querySelector('svg'))).toBe('200');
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
    render(<PhaseIcon kind="working" icon={{ name: 'rocket', hue: 44 }} />);

    expect(screen.getByRole('img', { name: 'working phase' })).toBeDefined();
  });

  // A control (Button, menu row) inks every glyph inside it that has no tone of its own.
  it.each([
    [{ name: 'rocket', hue: 44 }, 'hue'],
    [null, 'hue'],
    [{ name: 'rocket' }, 'muted'],
  ] as const)('keeps its color inside a control (%o)', (icon, tone) => {
    const { container } = render(<PhaseIcon kind="working" icon={icon} decorative />);

    expect(container.querySelector('svg')?.getAttribute('data-tone')).toBe(tone);
  });
});

describe('BoardIcon', () => {
  it('keeps the stored hue inside a control', () => {
    const { container } = render(<BoardIcon icon={{ name: 'bug', hue: 24 }} />);

    expect(container.querySelector('svg')?.getAttribute('data-tone')).toBe('hue');
    expect(hueOf(container.querySelector('svg'))).toBe('24');
  });

  it('draws the board glyph in its control ink while the board has no icon', () => {
    const { container } = render(<BoardIcon icon={null} />);

    expect(glyphOf(container)).toBe('IconKanbanView');
    expect(container.querySelector('svg')?.hasAttribute('data-tone')).toBe(false);
  });
});

describe('lane tints', () => {
  it('tint the lane header, the span and the marks in the hue stored on the phase', () => {
    const paint = phasePaint({ kind: 'terminal', icon: { name: 'trophy', hue: 70 } });

    expect(paint.style).toEqual({ '--icon-hue': 70 });
    expect(laneHeaderTintClass(paint)).toContain('from-icon-hue-subtle');
    expect(paint.tile).toBe('bg-icon-hue-subtle');
    expect(paint.strongTile).toBe('bg-icon-hue-strong');
  });

  it('tint a phase without an icon in its kind default hue', () => {
    expect(phasePaint({ kind: 'working' }).style).toEqual({ '--icon-hue': 256 });
    expect(laneHeaderTintClass(phasePaint({ kind: 'resting' }))).toContain('from-fill-subtle');
    expect(phasePaint({ kind: 'resting' }).style).toBeUndefined();
  });
});
