// @vitest-environment jsdom
import { useAgents } from '@mastra/react/hooks/agents';
import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetsFilters } from '../datasets-filter-bar';
import { DatasetsToolbar } from '../datasets-toolbar';
import { targetFilterFields } from '@/domains/datasets/utils/target-filter-fields';
import {
  agents,
  noProcessors,
  noScorers,
  noWorkflows,
} from '@/domains/experiments/components/__tests__/fixtures/target-registries';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

beforeEach(() => {
  server.use(
    http.get(`${TEST_BASE_URL}/api/agents`, () => HttpResponse.json(agents)),
    http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json(noWorkflows)),
    http.get(`${TEST_BASE_URL}/api/processors`, () => HttpResponse.json(noProcessors)),
    http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json(noScorers)),
  );
});

const getChips = () => document.querySelectorAll<HTMLElement>('[data-slot="filter-bar-chip"]');

const noFilters: DatasetsFilters = {
  search: '',
  experimentFilter: 'all',
  tagFilter: 'all',
  targetType: '',
  targetId: '',
};

const tagOptions = [
  { value: 'all', label: 'All tags' },
  { value: 'prod', label: 'prod' },
];

/** The toolbar as a host renders it: the host loads the target fields and hands them over. */
function StudioToolbar({ filters }: { filters: DatasetsFilters }) {
  const { data: agents } = useAgents({ queryOptions: { enabled: filters.targetType === 'agent' } });
  const targetFields = targetFilterFields(filters.targetType, { agents });
  return (
    <DatasetsToolbar filters={filters} onFiltersChange={vi.fn()} tagOptions={tagOptions} targetFields={targetFields} />
  );
}

const renderToolbar = (overrides: Partial<DatasetsFilters> = {}) =>
  renderWithProviders(
    <TooltipProvider>
      <StudioToolbar filters={{ ...noFilters, ...overrides }} />
    </TooltipProvider>,
  );

describe('DatasetsToolbar', () => {
  describe('when the host hands it the target fields', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderWithProviders(
        <TooltipProvider>
          <DatasetsToolbar filters={noFilters} onFiltersChange={vi.fn()} tagOptions={tagOptions} targetFields={[]} />
        </TooltipProvider>,
      );

      expect(screen.getByRole('group', { name: 'Datasets filters' })).not.toBeNull();
      expect(requests).toEqual([]);
    });
  });

  describe('when no filter is set', () => {
    it('renders an empty Datasets filter bar', () => {
      renderToolbar();

      expect(screen.getByRole('group', { name: 'Datasets filters' })).not.toBeNull();
      expect(getChips()).toHaveLength(0);
    });
  });

  describe('when a target is selected', () => {
    it('shows the target type and the target name as chips', async () => {
      renderToolbar({ targetType: 'agent', targetId: 'agent-1' });

      expect(screen.getByRole('group', { name: 'Target type Agent' })).not.toBeNull();
      expect(await screen.findByRole('group', { name: 'Agent Support Agent' })).not.toBeNull();
    });
  });
});
