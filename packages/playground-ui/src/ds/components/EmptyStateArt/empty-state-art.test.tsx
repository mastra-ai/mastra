// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmptyState } from '../EmptyState';
import { sceneByName } from './art/scenes';
import type { EmptyStateArtName } from './art/scenes';
import { EmptyStateArt } from './empty-state-art';

// A drawing that can't be downloaded.
vi.mock('./art/widgets-scene', () => {
  throw new Error('download failed');
});

const art = () => document.querySelector<HTMLElement>('[data-slot="empty-state-art"]');
const drawing = (name: EmptyStateArtName) => document.querySelector(`svg[data-illustration="${name}"]`);
const drawn = (name: EmptyStateArtName) => waitFor(() => expect(drawing(name)?.childElementCount).toBeGreaterThan(0));

describe('EmptyStateArt', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    Element.prototype.getAnimations = () => [];
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders the named drawing hidden from assistive tech', () => {
    render(<EmptyStateArt name="knowledge" />);
    const svg = document.querySelector('svg[data-illustration="knowledge"]');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.getAttribute('viewBox')).toBe(sceneByName.knowledge.viewBox);
  });

  it('holds the space of a drawing while it downloads', async () => {
    render(<EmptyStateArt name="vault" />);
    const size = () => [drawing('vault')?.getAttribute('width'), drawing('vault')?.getAttribute('height')];
    const reserved = size();
    expect(drawing('vault')?.childElementCount).toBe(0);
    await drawn('vault');
    expect(size()).toEqual(reserved);
  });

  it.each(['disconnected', 'server-error', 'rate-limited', 'locked', 'not-a-member'] as const)(
    'draws %s at once, as the page may not be able to download it',
    name => {
      render(<EmptyStateArt name={name} />);
      expect(drawing(name)?.childElementCount).toBeGreaterThan(0);
    },
  );

  it('leaves the space empty when the drawing can’t be downloaded', async () => {
    render(<EmptyState titleSlot="No widgets yet" iconSlot={<EmptyStateArt name="widgets" />} />);
    // The frame is replaced once the download settles, here with nothing in it.
    const loading = art();
    await waitFor(() => expect(art()).not.toBe(loading));
    expect(drawing('widgets')?.childElementCount).toBe(0);
    expect(screen.getByRole('heading', { name: 'No widgets yet' })).toBeDefined();
  });

  it('plays at once when focus reached its empty state before the drawing did', async () => {
    render(
      <EmptyState
        layout="split"
        titleSlot="No projects yet"
        iconSlot={<EmptyStateArt name="projects" />}
        actionSlot={<button type="button">New project</button>}
      />,
    );
    expect(drawing('projects')?.childElementCount).toBe(0);
    screen.getByRole('button', { name: 'New project' }).focus();
    await drawn('projects');
    expect(art()?.hasAttribute('data-live')).toBe(true);
  });

  it('plays at once when the pointer reached its empty state before the drawing did', async () => {
    render(<EmptyState layout="split" titleSlot="No logs yet" iconSlot={<EmptyStateArt name="logs" />} />);
    expect(drawing('logs')?.childElementCount).toBe(0);
    const host = document.querySelector('[data-slot="empty-state"]');
    if (!host) throw new Error('missing empty state');
    // jsdom has no pointer, so `:hover` is answered here.
    const matches = host.matches.bind(host);
    host.matches = selector => selector === ':hover' || matches(selector);
    await drawn('logs');
    expect(art()?.hasAttribute('data-live')).toBe(true);
  });

  it('draws every object at the same visual area, whatever its drawn size', () => {
    const names = Object.keys(sceneByName).filter((name): name is EmptyStateArtName => name in sceneByName);
    const areas = names.map(name => {
      cleanup();
      render(<EmptyStateArt name={name} />);
      const svg = document.querySelector('svg[data-illustration]');
      return Number(svg?.getAttribute('width')) * Number(svg?.getAttribute('height'));
    });
    for (const area of areas) expect(Math.abs(area / (150 * 150) - 1)).toBeLessThan(0.01);
  });

  it('defaults to the idle state and reflects the state it is given', () => {
    const { rerender } = render(<EmptyStateArt name="deploys" />);
    expect(art()?.dataset.state).toBe('idle');
    rerender(<EmptyStateArt name="deploys" state="failed" />);
    expect(art()?.dataset.state).toBe('failed');
  });

  it('uses the drawing hue unless one is passed', () => {
    const { rerender } = render(<EmptyStateArt name="knowledge" />);
    expect(art()?.style.getPropertyValue('--art-tint')).toBe('var(--color-brand-purple)');
    rerender(<EmptyStateArt name="knowledge" hue="green" />);
    expect(art()?.style.getPropertyValue('--art-tint')).toBe('var(--color-brand-green)');
  });

  it('gives each rendered drawing its own clip and mask ids', async () => {
    render(
      <>
        <EmptyStateArt name="knowledge" />
        <EmptyStateArt name="knowledge" />
      </>,
    );
    await drawn('knowledge');
    const ids = [...document.querySelectorAll('[id]')].map(element => element.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('plays while the pointer is over its empty state and stops when it leaves', async () => {
    render(
      <EmptyState
        layout="split"
        titleSlot="Give your agents shared knowledge"
        iconSlot={<EmptyStateArt name="knowledge" />}
      />,
    );
    await drawn('knowledge');
    const host = document.querySelector('[data-slot="empty-state"]');
    if (!host) throw new Error('missing empty state');
    fireEvent.pointerEnter(host);
    expect(art()?.hasAttribute('data-live')).toBe(true);
    fireEvent.pointerLeave(host);
    expect(art()?.hasAttribute('data-live')).toBe(false);
  });
});

describe('EmptyState split layout', () => {
  afterEach(cleanup);

  it('puts the text before the art', () => {
    render(<EmptyState layout="split" titleSlot="No alerts yet" iconSlot={<span data-testid="art" />} />);
    const title = screen.getByRole('heading', { name: 'No alerts yet' });
    expect(title.compareDocumentPosition(screen.getByTestId('art')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders the status line after the actions', () => {
    render(
      <EmptyState
        layout="split"
        titleSlot="Importing your first pages"
        actionSlot={<button type="button">View importer</button>}
        statusSlot="Importing from Notion, 1,284 pages so far"
      />,
    );
    const button = screen.getByRole('button', { name: 'View importer' });
    const status = screen.getByText('Importing from Notion, 1,284 pages so far');
    expect(button.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector('[data-slot="empty-state"]')?.getAttribute('data-layout')).toBe('split');
  });
});
