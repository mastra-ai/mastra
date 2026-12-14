// @vitest-environment jsdom
import type { GetScorersResponse } from '@mastra/client-js';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ScorerSelector } from '../scorer-selector';
import { ScorerSelectorSkeleton } from '../scorer-selector-skeleton';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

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

const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Scorers (Optional)' });

describe('ScorerSelector', () => {
  describe('when the host has the scorers', () => {
    it('offers the registered ones without sending a request of its own', async () => {
      const requests = recordRequests();
      renderWithProviders(<ScorerSelector scorers={scorers} selectedScorers={[]} setSelectedScorers={vi.fn()} />);

      await userEvent.click(field());

      expect(await screen.findByRole('option', { name: /^Relevance/ })).toBeTruthy();
      expect(screen.queryByRole('option', { name: /^Draft/ })).toBeNull();
      expect(requests).toEqual([]);
    });
  });

  describe('when the user picks a scorer', () => {
    it('reports the picked scorers', async () => {
      const setSelectedScorers = vi.fn<(scorers: string[]) => void>();
      renderWithProviders(
        <ScorerSelector scorers={scorers} selectedScorers={[]} setSelectedScorers={setSelectedScorers} />,
      );
      const user = userEvent.setup();

      await user.click(field());
      await user.click(await screen.findByRole('option', { name: /^Relevance/ }));

      expect(setSelectedScorers).toHaveBeenCalledWith(['relevance']);
    });
  });

  describe('when the host is still loading the scorers', () => {
    it('keeps the field with its label and a disabled picker', () => {
      renderWithProviders(<ScorerSelectorSkeleton label="Default scorers" helperText="Scored on every run" />);

      expect(screen.getByText('Default scorers')).toBeTruthy();
      expect(screen.getByText('Scored on every run')).toBeTruthy();
      const picker = screen.getByRole<HTMLInputElement>('combobox', { name: 'Default scorers' });
      expect(picker.disabled).toBe(true);
      expect(picker.placeholder).toBe('Loading scorers...');
    });
  });
});
