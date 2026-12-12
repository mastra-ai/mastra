// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DataListSkeleton } from './data-list-skeleton';
import { DataListTop } from './data-list-top';
import { DataListTopCell } from './data-list-top-cell';

describe('DataListSkeleton', () => {
  it('renders one header cell per track, including minmax() tracks with spaces', () => {
    const { container } = render(<DataListSkeleton columns="auto auto minmax(0, 10rem) minmax(0, 40rem)" />);
    const top = container.querySelector('.data-list-top');
    expect(top?.children).toHaveLength(4);
  });

  it("shows the list's own header instead of placeholder labels", () => {
    const { container, getByText } = render(
      <DataListSkeleton
        columns="1fr auto"
        header={
          <DataListTop>
            <DataListTopCell>Database</DataListTopCell>
            <DataListTopCell>Status</DataListTopCell>
          </DataListTop>
        }
      />,
    );
    expect(getByText('Database')).toBeDefined();
    expect(container.querySelectorAll('.data-list-top')).toHaveLength(1);
  });
});
