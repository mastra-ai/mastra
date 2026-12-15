// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, assert, describe, expect, it } from 'vitest';

import { GradientFill } from './gradient-fill';

afterEach(cleanup);

describe('GradientFill', () => {
  it('renders on the server without a theme provider or drawing API', () => {
    const markup = renderToString(<GradientFill tone="warning" width={464} height={200} />);

    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain('data-gradient-tone="warning"');
  });

  it('forwards the caller class and hides the decorative layer from assistive technology', () => {
    const { container } = render(<GradientFill tone="warning" width={464} height={200} className="my-fill" />);
    const layer = container.firstElementChild;
    assert(layer instanceof HTMLElement, 'Expected the fill layer');

    expect(layer.getAttribute('aria-hidden')).toBe('true');
    expect(layer.classList.contains('my-fill')).toBe(true);
  });

  it('resolves fixed brand colors in the Tailwind namespace', () => {
    const { container } = render(<GradientFill tone="brand-purple" width={464} height={200} />);
    const layer = container.firstElementChild;
    assert(layer instanceof HTMLElement, 'Expected the fill layer');

    expect(layer.style.getPropertyValue('--gradient-ink')).toBe('var(--color-brand-purple)');
  });

  it('updates the color token and dimensions when the props change', () => {
    const { container, rerender } = render(<GradientFill tone="warning" width={464} height={200} />);
    const layer = container.firstElementChild;
    assert(layer instanceof HTMLElement, 'Expected the fill layer');

    rerender(<GradientFill tone="chart-purple" width={800} height={240} />);
    expect(layer.dataset.gradientTone).toBe('color');
    expect(layer.style.getPropertyValue('--gradient-ink')).toBe('var(--chart-purple)');
    expect(layer.style.getPropertyValue('--gradient-width')).toBe('800px');
    expect(layer.style.getPropertyValue('--gradient-height')).toBe('240px');

    rerender(<GradientFill tone="success" width={464} height={200} />);
    expect(layer.dataset.gradientTone).toBe('success');
    expect(layer.style.getPropertyValue('--gradient-ink')).toBe('');
  });
});
