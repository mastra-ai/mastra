// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useRankedSearch } from '../use-ranked-search';

type Project = { name: string; slug: string };

const projects: Project[] = [
  { name: 'Mothership', slug: 'acme/mothership' },
  { name: 'Billing', slug: 'acme/billing' },
  { name: 'Shipyard', slug: 'acme/shipyard' },
];

function useProjects(query: string) {
  return useRankedSearch(
    projects,
    query,
    project => project.name,
    project => [project.slug],
  ).map(project => project.name);
}

describe('useRankedSearch', () => {
  it('lists every item, in order, before anything is typed', () => {
    const { result } = renderHook(() => useProjects(''));

    expect(result.current).toEqual(['Mothership', 'Billing', 'Shipyard']);
  });

  it('lists the best match first as the query changes', async () => {
    const { result, rerender } = renderHook(({ query }) => useProjects(query), { initialProps: { query: '' } });

    rerender({ query: 'ship' });

    await waitFor(() => expect(result.current).toEqual(['Shipyard', 'Mothership']));
  });

  it('finds an item through its keywords, after the items whose name matches', async () => {
    const { result, rerender } = renderHook(({ query }) => useProjects(query), { initialProps: { query: '' } });

    rerender({ query: 'acme' });

    await waitFor(() => expect(result.current).toEqual(['Mothership', 'Billing', 'Shipyard']));
    rerender({ query: 'billing' });
    await waitFor(() => expect(result.current).toEqual(['Billing']));
  });
});
