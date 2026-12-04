// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EmptyStateIllustration } from './empty-state-illustration';
import { EmptyState } from './EmptyState';

describe('EmptyState', () => {
  afterEach(cleanup);

  describe('when variant is not set', () => {
    it('renders the block in place without a fill wrapper', () => {
      render(<EmptyState iconSlot={null} titleSlot="Nothing here" />);
      expect(screen.getByRole('heading', { name: 'Nothing here' })).toBeTruthy();
      expect(document.querySelector('[data-slot="empty-state-fill"]')).toBeNull();
    });
  });

  describe('when variant is fill', () => {
    it('wraps the block in a full-height centered container', () => {
      render(<EmptyState iconSlot={null} titleSlot="Nothing here" variant="fill" />);
      const wrapper = document.querySelector('[data-slot="empty-state-fill"]');
      expect(wrapper?.className).toContain('h-full');
      expect(wrapper?.className).toContain('items-center-safe');
      expect(wrapper?.className).toContain('justify-center-safe');
      expect(wrapper?.contains(screen.getByRole('heading', { name: 'Nothing here' }))).toBe(true);
    });
  });
});

describe('EmptyState illustration', () => {
  afterEach(cleanup);

  it('renders the named illustration instead of the icon, hidden from assistive tech', () => {
    render(<EmptyState iconSlot={<EmptyStateIllustration name="logs" />} titleSlot="No logs yet" />);
    const art = document.querySelector('svg[data-illustration="logs"]');
    expect(art?.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelectorAll('svg')).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'No logs yet' })).toBeTruthy();
  });

  it.each(['api-keys', 'no-charges'] as const)(
    'gives each rendered %s illustration its own mask and gradient ids',
    name => {
      render(
        <>
          <EmptyState iconSlot={<EmptyStateIllustration name={name} />} titleSlot="First" />
          <EmptyState iconSlot={<EmptyStateIllustration name={name} />} titleSlot="Second" />
        </>,
      );
      const ids = [...document.querySelectorAll('[id]')].map(element => element.id);
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids).size).toBe(ids.length);
      for (const element of document.querySelectorAll('[mask], [fill^="url("]')) {
        const reference = (element.getAttribute('mask') ?? element.getAttribute('fill'))?.match(/url\(#(.+)\)/)?.[1];
        expect(reference && ids.includes(reference)).toBe(true);
      }
    },
  );
});

describe('EmptyState while a setup runs', () => {
  afterEach(cleanup);

  const controls = (
    <>
      <button type="button">Set up workspaces</button>
      <a href="https://mastra.ai/docs">Docs</a>
    </>
  );

  it('offers its controls until a setup starts', () => {
    render(
      <EmptyState titleSlot="Give every environment a file system" actionSlot={controls} statusSlot="Adds a bucket." />,
    );

    expect(screen.getByRole('button', { name: 'Set up workspaces' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Docs' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says the step it is on in place of the controls, which leave the accessibility tree', () => {
    render(
      <EmptyState
        titleSlot="Setting up workspaces"
        actionSlot={controls}
        statusSlot="Adds a bucket."
        progress={['Creating storage buckets…', 'Almost ready…']}
      />,
    );

    expect(screen.getByRole('status').textContent).toBe('Creating storage buckets…');
    expect(screen.queryByRole('button', { name: 'Set up workspaces' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Docs' })).toBeNull();
  });

  it('keeps its controls when there is no step to show', () => {
    render(<EmptyState titleSlot="Setting up" actionSlot={controls} progress={[]} />);

    expect(screen.getByRole('button', { name: 'Set up workspaces' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('follows a single step as it changes', () => {
    const { rerender } = render(
      <EmptyState titleSlot="Setting up" actionSlot={controls} progress="Creating storage…" />,
    );

    rerender(<EmptyState titleSlot="Setting up" actionSlot={controls} progress="Almost ready…" />);

    expect(screen.getByRole('status').textContent).toBe('Almost ready…');
  });

  it('keeps the same controls mounted when the setup starts, so they fade rather than disappear', () => {
    const { rerender } = render(<EmptyState titleSlot="Turn it on" actionSlot={controls} />);
    const button = screen.getByRole('button', { name: 'Set up workspaces' });

    rerender(<EmptyState titleSlot="Setting up" actionSlot={controls} progress="Creating storage…" />);

    expect(button.isConnected).toBe(true);
  });
});
