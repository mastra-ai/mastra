// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EmptyStateIllustration } from './empty-state-illustration';
import { EmptyState, EmptyStatePrimaryAction } from './EmptyState';
import { Button } from '@/ds/components/Button';
import type { ButtonProps } from '@/ds/components/Button';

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

describe('EmptyStatePrimaryAction', () => {
  afterEach(cleanup);

  it('stays the default-size primary button when spread props carry a size or variant', () => {
    const shared: ButtonProps = { size: 'sm', variant: 'ghost', children: 'New environment' };
    render(
      <>
        <EmptyStatePrimaryAction {...shared} />
        <Button variant="primary">Reference</Button>
      </>,
    );
    const action = screen.getByRole('button', { name: 'New environment' });
    const reference = screen.getByRole('button', { name: 'Reference' });
    expect(action.className).toBe(reference.className);
    expect(action.getAttribute('data-variant')).toBe('primary');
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
