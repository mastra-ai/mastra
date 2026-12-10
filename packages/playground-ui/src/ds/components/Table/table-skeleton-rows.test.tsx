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

  it('keeps the loaded columns alignment', () => {
    render(
      <Table aria-busy>
        <Tbody>
          <TableSkeletonRows columns={[{}, { align: 'end' }]} rows={1} />
        </Tbody>
      </Table>,
    );

    const [name, created] = screen.getAllByRole('cell', { hidden: true });
    expect(name?.getAttribute('align')).not.toBe('right');
    expect(created?.getAttribute('align')).toBe('right');
  });
});
