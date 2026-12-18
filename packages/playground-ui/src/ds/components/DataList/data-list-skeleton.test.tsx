// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DataList } from './data-list';
import { DataListSkeleton } from './data-list-skeleton';

describe('DataListSkeleton', () => {
  it('renders one header cell per track, including minmax() tracks with spaces', () => {
    const { container } = render(<DataListSkeleton columns="auto auto minmax(0, 10rem) minmax(0, 40rem)" />);
    const top = container.querySelector('.data-list-top');
    expect(top?.children).toHaveLength(4);
  });

  it.each([
    ['auto repeat(2, minmax(0, 1fr) auto)', 5],
    ['repeat(2, minmax(0, calc(100% - (2rem + 1px))))', 2],
    ['[start] auto [content-start wide] 1fr [end]', 2],
    ['repeat(2, [name] auto [value] 1fr)', 4],
    ['repeat(2,[start]1fr[end])', 2],
    ['REPEAT(2, 1fr)', 2],
    ['auto repeat(auto-fill, minmax(8rem, 1fr))', 2],
  ])('renders one header cell per track of %s', (columns, tracks) => {
    const { container } = render(<DataListSkeleton columns={columns} />);
    expect(container.querySelector('.data-list-top')?.children).toHaveLength(tracks);
  });

  it('shows the column labels it is given while the rows load', () => {
    const { container } = render(<DataListSkeleton columns="auto 1fr auto" headers={['Name', 'Region', '']} />);
    const top = container.querySelector('.data-list-top');
    expect(top?.children).toHaveLength(3);
    expect(top?.textContent).toBe('NameRegion');
  });
});

describe('DataList.LoadingRows', () => {
  it('fills every column of its list under the real header', () => {
    const { getByRole, container } = render(
      <DataList columns="auto minmax(0, 1fr) auto">
        <DataList.Top>
          <DataList.TopCell>Name</DataList.TopCell>
          <DataList.TopCell>Purpose</DataList.TopCell>
          <DataList.TopCell>Provider</DataList.TopCell>
        </DataList.Top>
        <DataList.LoadingRows label="Loading agents" rows={4} />
      </DataList>,
    );

    const status = getByRole('status', { name: 'Loading agents' });
    expect(status.children).toHaveLength(4);
    expect(status.children[0]?.children).toHaveLength(3);
    expect(container.querySelector('.data-list-top')?.textContent).toBe('NamePurposeProvider');
  });

  it('places each bar where the column aligns its values', () => {
    const { getByRole } = render(
      <DataList columns="1fr 1fr 1fr">
        <DataList.LoadingRows rows={1} columns={[{}, { align: 'center' }, { align: 'end' }]} />
      </DataList>,
    );

    const bars = [...getByRole('status').querySelectorAll('[data-shape]')].map(bar => getComputedStyle(bar));
    expect(bars.map(bar => [bar.marginLeft === 'auto', bar.marginRight === 'auto'])).toEqual([
      [false, false],
      [true, true],
      [true, false],
    ]);
  });
});
