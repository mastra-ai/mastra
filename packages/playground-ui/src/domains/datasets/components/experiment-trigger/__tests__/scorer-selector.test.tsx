// @vitest-environment jsdom
import type { GetScorersResponse } from '@mastra/client-js';
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ScorerSelector } from '../scorer-selector';
import { ScorerSelectorSkeleton } from '../scorer-selector-skeleton';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

vi.mock('@/ds/components/Combobox', () => ({
  Combobox: ({
    options,
    placeholder,
    disabled,
  }: {
    options: Array<{ label: string; value: string }>;
    placeholder?: string;
    disabled?: boolean;
  }) => (
    <select aria-label="Scorers" disabled={disabled}>
      <option value="">{placeholder}</option>
      {options.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const listedScorer = (id: string, name: string, isRegistered: boolean): GetScorersResponse[string] => ({
  scorer: { config: { id, name, description: `${name} description` } },
  source: 'code',
  isRegistered,
  agentIds: [],
  agentNames: [],
  workflowIds: [],
});

const scorers: GetScorersResponse = {
  relevance: listedScorer('relevance', 'Relevance', true),
  draft: listedScorer('draft', 'Draft', false),
};

describe('ScorerSelector', () => {
  describe('when the host has the scorers', () => {
    it('offers the registered ones without sending a request of its own', () => {
      const requests = recordRequests();

      renderWithProviders(<ScorerSelector scorers={scorers} selectedScorers={[]} setSelectedScorers={vi.fn()} />);

      expect(screen.getByRole('option', { name: 'Relevance' })).toBeTruthy();
      expect(screen.queryByRole('option', { name: 'Draft' })).toBeNull();
      expect(requests).toEqual([]);
    });
  });

  describe('when the host is still loading the scorers', () => {
    it('keeps the field with its label and a disabled picker', () => {
      renderWithProviders(<ScorerSelectorSkeleton label="Default scorers" helperText="Scored on every run" />);

      expect(screen.getByText('Default scorers')).toBeTruthy();
      expect(screen.getByText('Scored on every run')).toBeTruthy();
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Scorers' }).disabled).toBe(true);
    });
  });
});
