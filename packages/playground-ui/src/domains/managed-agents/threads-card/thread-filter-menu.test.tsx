// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreadFilterMenu } from './thread-filter-menu';

afterEach(cleanup);

const AGENTS = [
  { id: 'kit', name: 'Kit' },
  { id: 'triage', name: 'Triage' },
];

describe('ThreadFilterMenu', () => {
  it('clears every filter at once', async () => {
    const onAgentIdsChange = vi.fn();
    const onVisibilityChange = vi.fn();
    const onRecencyChange = vi.fn();
    render(
      <ThreadFilterMenu
        agents={AGENTS}
        agentIds={['kit']}
        onAgentIdsChange={onAgentIdsChange}
        visibility="private"
        onVisibilityChange={onVisibilityChange}
        recency="week"
        onRecencyChange={onRecencyChange}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /^Filter threads/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Clear filters' }));

    expect(onAgentIdsChange).toHaveBeenCalledWith([]);
    expect(onVisibilityChange).toHaveBeenCalledWith('all');
    expect(onRecencyChange).toHaveBeenCalledWith('any');
  });

  it('offers no Clear filters while nothing is filtered', async () => {
    render(
      <ThreadFilterMenu
        agents={AGENTS}
        agentIds={[]}
        onAgentIdsChange={vi.fn()}
        visibility="all"
        onVisibilityChange={vi.fn()}
        recency="any"
        onRecencyChange={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Filter threads' }));
    await screen.findByRole('menuitemradio', { name: 'All threads' });
    expect(screen.queryByRole('menuitem', { name: 'Clear filters' })).toBeNull();
  });

  it('filters by how recently a thread was updated', async () => {
    const onRecencyChange = vi.fn();
    render(
      <ThreadFilterMenu
        agents={AGENTS}
        agentIds={[]}
        onAgentIdsChange={vi.fn()}
        visibility="all"
        onVisibilityChange={vi.fn()}
        recency="any"
        onRecencyChange={onRecencyChange}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Filter threads' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Past 7 days' }));

    expect(onRecencyChange).toHaveBeenCalledWith('week');
  });
});
