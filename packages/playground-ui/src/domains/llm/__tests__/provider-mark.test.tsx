// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderMark } from '../provider-mark';

describe('ProviderMark', () => {
  afterEach(() => cleanup());

  it('keeps the tinted tile but draws nothing in it without a provider', () => {
    const { container } = render(<ProviderMark provider={undefined} color="rgb(1, 2, 3)" />);
    const tile = container.querySelector<HTMLElement>('[data-slot="series-mark"]');
    expect(tile?.classList.contains('size-4.5')).toBe(true);
    expect(tile?.style.color).toBe('rgb(1, 2, 3)');
    expect(tile?.querySelector('svg, img')).toBeNull();
  });

  it('draws the provider logo in the tile', () => {
    const { container } = render(<ProviderMark provider="openai" color="rgb(1, 2, 3)" />);
    const tile = container.querySelector<HTMLElement>('[data-slot="series-mark"]');
    expect(tile?.querySelector('[aria-label="openai logo"]')).not.toBeNull();
  });
});
