// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Table, Tbody, Th, Thead } from './Table';
import { TableSkeletonRows } from './table-skeleton-rows';

describe('TableSkeletonRows', () => {
  it('fills every column under the real header while the rows load', () => {
    render(
      <Table aria-busy>
        <Thead>
          <Th>Name</Th>
          <Th>Created</Th>
          <Th>Status</Th>
        </Thead>
        <Tbody>
          <TableSkeletonRows columns={3} rows={4} />
        </Tbody>
      </Table>,
    );

    expect(screen.getByRole('columnheader', { name: 'Created' })).toBeTruthy();
    const body = screen.getAllByRole('rowgroup').at(-1);
    if (!body) throw new Error('no table body');
    const rows = within(body).getAllByRole('row', { hidden: true });
    expect(rows).toHaveLength(4);
    const [first] = rows;
    if (!first) throw new Error('no rows');
    expect(within(first).getAllByRole('cell', { hidden: true })).toHaveLength(3);
  });

  it('places each bar where the column aligns its values', () => {
    render(
      <Table variant="inset" aria-busy>
        <Tbody>
          <TableSkeletonRows columns={[{}, { align: 'center' }, { align: 'end' }, { align: 'right' }]} rows={1} />
        </Tbody>
      </Table>,
    );

    const autoMargins = screen.getAllByRole('cell', { hidden: true }).map(cell => {
      const bar = cell.querySelector('[data-shape]');
      if (!bar) throw new Error('no loading bar');
      const { marginLeft, marginRight } = getComputedStyle(bar);
      return { before: marginLeft === 'auto', after: marginRight === 'auto' };
    });
    expect(autoMargins).toEqual([
      { before: false, after: false },
      { before: true, after: true },
      { before: true, after: false },
      { before: true, after: false },
    ]);
  });
});
