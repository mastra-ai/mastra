// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DataListSkeleton } from './data-list-skeleton';

describe('DataListSkeleton', () => {
  it('renders one header cell per track, including minmax() tracks with spaces', () => {
    const { container } = render(<DataListSkeleton columns="auto auto minmax(0, 10rem) minmax(0, 40rem)" />);
    const top = container.querySelector('.data-list-top');
    expect(top?.children).toHaveLength(4);
  });

  it('shows the column labels it is given while the rows load', () => {
    const { container } = render(<DataListSkeleton columns="auto 1fr auto" headers={['Name', 'Region', null]} />);
    const top = container.querySelector('.data-list-top');
    expect(top?.children).toHaveLength(3);
    expect(top?.textContent).toBe('NameRegion');
  });
});

describe('DataList.LoadingRows', () => {
  it('fills every column of its list under the real header', async () => {
    const { DataList } = await import('./data-list');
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
});
