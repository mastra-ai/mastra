// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LoadingMore } from './loading-more';

describe('LoadingMore', () => {
  describe('when idle', () => {
    it('keeps an empty status region mounted', () => {
      render(<LoadingMore loading={false} label="Loading more traces" />);

      expect(screen.getByRole('status', { name: 'Loading more traces' }).textContent).toBe('');
    });
  });

  describe('when the next page starts loading', () => {
    it('fills the same status region, so screen readers announce it', () => {
      const { rerender } = render(<LoadingMore loading={false} label="Loading more traces" />);
      const region = screen.getByRole('status', { name: 'Loading more traces' });

      rerender(<LoadingMore loading label="Loading more traces" />);

      expect(screen.getByRole('status', { name: 'Loading more traces' })).toBe(region);
      expect(region.textContent).toBe('Loading more…Loading more traces');
    });
  });
});
