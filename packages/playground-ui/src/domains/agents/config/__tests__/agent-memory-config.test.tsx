// @vitest-environment jsdom
import type { GetMemoryConfigResponse } from '@mastra/client-js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AgentMemoryConfig } from '../agent-memory-config';
import { AgentMemoryConfigEmpty } from '../agent-memory-config-empty';
import { AgentMemoryConfigError } from '../agent-memory-config-error';
import { AgentMemoryConfigSkeleton } from '../agent-memory-config-skeleton';
import { recordRequests } from '@/test/record-requests';

/** The `config` of `GET /api/memory/config` for an agent with every memory feature on. */
const config: NonNullable<GetMemoryConfigResponse['config']> = {
  lastMessages: 10,
  semanticRecall: { topK: 4, messageRange: { before: 1, after: 2 }, scope: 'resource' },
  observationalMemory: {
    enabled: true,
    scope: 'thread',
    messageTokens: 30000,
    observationModel: 'openai/gpt-4o-mini',
    reflectionModel: 'openai/gpt-4o',
  },
};

const settings = () =>
  screen.getAllByRole('term').map(term => [term.textContent?.trim(), term.nextElementSibling?.textContent]);

/** A promise the test settles by hand. */
const deferred = () => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(settle => {
    resolve = settle;
  });
  return { promise, resolve };
};

describe('AgentMemoryConfig', () => {
  describe('when the host has the configuration', () => {
    it('lists the general settings and folds the observational memory, without a request of its own', () => {
      const requests = recordRequests();
      render(<AgentMemoryConfig config={config} />);

      expect(settings()).toEqual([
        ['Status', 'Enabled'],
        ['Last Messages', '10'],
        ['Auto-generate Titles', 'Disabled'],
        ['Status', 'Enabled'],
        ['Scope', 'resource'],
        ['Top K Results', '4'],
        ['Message Range', '1 before, 2 after'],
      ]);
      expect(screen.getByRole('button', { name: 'Observational Memory' })).not.toBeNull();
      expect(requests).toEqual([]);
    });
  });

  describe('when the host cannot report the general settings', () => {
    it('leaves them out and opens the observational memory', () => {
      render(<AgentMemoryConfig config={config} support={{ general: false }} />);

      expect(screen.queryByText('Last Messages')).toBeNull();
      expect(screen.getByText('30,000 tokens')).not.toBeNull();
    });
  });

  describe('when the host cannot report semantic recall or the observation models', () => {
    it('leaves them out and keeps the rest', () => {
      render(
        <AgentMemoryConfig config={config} support={{ semanticRecall: false, observationalMemoryModels: false }} />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Observational Memory' }));

      expect(screen.queryByRole('button', { name: 'Semantic Recall' })).toBeNull();
      expect(screen.getByText('30,000 tokens')).not.toBeNull();
      expect(screen.queryByText('Observation Model')).toBeNull();
      expect(screen.queryByText('Reflection Model')).toBeNull();
    });
  });
});

describe('AgentMemoryConfigEmpty', () => {
  it('says the agent has no memory configuration', () => {
    render(<AgentMemoryConfigEmpty />);

    expect(screen.getByText('No memory configuration available')).not.toBeNull();
  });
});

describe('AgentMemoryConfigSkeleton', () => {
  it('shows no setting while the host loads the configuration', () => {
    render(<AgentMemoryConfigSkeleton />);

    expect(screen.queryAllByRole('term')).toEqual([]);
  });
});

describe('AgentMemoryConfigError', () => {
  it('retries once at a time and waits for the host to reload', async () => {
    const reload = deferred();
    const onRetry = vi.fn(() => reload.promise);
    render(<AgentMemoryConfigError onRetry={onRetry} />);

    expect(screen.getByRole('alert').textContent).toContain('Unable to load memory configuration');
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    await waitFor(() => expect(retry.getAttribute('aria-disabled')).toBe('true'));
    fireEvent.click(retry);

    expect(onRetry).toHaveBeenCalledTimes(1);

    reload.resolve();
    await waitFor(() => expect(retry.getAttribute('aria-disabled')).toBeNull());
  });
});
