import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { KpiCardChange } from './kpi-card-change';

describe('KpiCardChange', () => {
  it.each([
    [15.3, '15%'],
    [9.9, '9.9%'],
    [-9.9, '-9.9%'],
    [999, '+999%'],
    [1000, '×11'],
    [250000, '×2.5K'],
    [187681, '×1.9K'],
  ])('formats %s as %s', (changePct, expected) => {
    expect(renderToStaticMarkup(<KpiCardChange changePct={changePct} comparison="vs previous 24h" />)).toContain(
      expected,
    );
  });

  it('shows no change as a neutral 0% without an arrow', () => {
    for (const changePct of [0, 0.04, -0.04]) {
      const html = renderToStaticMarkup(<KpiCardChange changePct={changePct} />);
      expect(html).toContain('>0%<');
      expect(html).not.toContain('data-central-icon="IconArrow');
    }
  });

  it('describes the change against the previous window', () => {
    const markup = renderToStaticMarkup(
      <KpiCardChange changePct={-8.2} comparison="vs previous 7d" previous="9,400" />,
    );
    expect(markup).toContain('-8.2% vs previous 7d (9,400)');
  });
});

describe('KpiCardChange comparison', () => {
  it('keeps the comparison for screen readers and the tooltip', () => {
    const html = renderToStaticMarkup(<KpiCardChange changePct={5} previous="10" />);
    expect(html).toContain('class="sr-only">+5.0% vs prior period (10)<');
  });
});
