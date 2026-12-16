// @vitest-environment jsdom
import type { ListWorkflowRunsResponse } from '@mastra/client-js';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowRecentRuns } from '../workflow-recent-runs';

import {
  oneSuccessfulRun,
  runWithInputById,
  runsWithInput,
  runsWithResource,
  workflowRun,
} from './fixtures/workflow-runs';
import { LoadingMore } from '@/ds/components/LoadingMore';
import { TestLinkProvider, stubLinkPaths } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';

const WORKFLOW_ID = 'demo-workflow';

type Run = ListWorkflowRunsResponse['runs'][number];

const renderInLink = (ui: ReactNode) => render(<TestLinkProvider>{ui}</TestLinkProvider>);

/** The loaded history as a host composes it: a count over one row per run. */
function LoadedRuns({ runs, onDeleteRun }: { runs: Run[]; onDeleteRun?: (runId: string) => void }) {
  return (
    <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={runs.length} />}>
      <WorkflowRecentRuns.List>
        {runs.map(run => (
          <WorkflowRecentRuns.Run
            key={run.runId}
            workflowId={WORKFLOW_ID}
            run={run}
            onDelete={onDeleteRun ? () => onDeleteRun(run.runId) : undefined}
          />
        ))}
      </WorkflowRecentRuns.List>
    </WorkflowRecentRuns>
  );
}

const recentRunsToggle = () => screen.getByRole('button', { name: /Recent runs/ });
const findRun = (runId: string) => screen.findByRole('link', { name: new RegExp(runId) });

describe('WorkflowRecentRuns', () => {
  describe('while the history loads', () => {
    it('holds its place with a placeholder and shows no count', () => {
      renderInLink(
        <WorkflowRecentRuns>
          <WorkflowRecentRuns.Skeleton />
        </WorkflowRecentRuns>,
      );

      expect(screen.getByRole('status', { name: 'Loading workflow runs' })).not.toBeNull();
      expect(recentRunsToggle().textContent).toBe('Recent runs');
    });
  });

  describe('when the history failed to load', () => {
    it('says so in the runs list', () => {
      renderInLink(
        <WorkflowRecentRuns>
          <WorkflowRecentRuns.Error />
        </WorkflowRecentRuns>,
      );

      const runs = screen.getByRole('navigation', { name: 'Workflow runs' });
      expect(within(runs).getByText('Unable to load workflow runs.')).not.toBeNull();
    });
  });

  describe('when the workflow has never run', () => {
    it('says the history will appear once it runs, and counts none', () => {
      renderInLink(
        <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={0} />}>
          <WorkflowRecentRuns.Empty />
        </WorkflowRecentRuns>,
      );

      const runs = screen.getByRole('navigation', { name: 'Workflow runs' });
      expect(within(runs).getByText('Your run history will appear here once you run the workflow')).not.toBeNull();
      expect(within(recentRunsToggle()).getByText('0')).not.toBeNull();
    });
  });

  describe('when more runs can be loaded', () => {
    it('marks the count as partial', () => {
      renderInLink(
        <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={20} hasMore />}>{null}</WorkflowRecentRuns>,
      );

      expect(within(recentRunsToggle()).getByText('20+')).not.toBeNull();
    });
  });

  describe('when the history is collapsed', () => {
    it('keeps the count visible and restores the same rows', async () => {
      renderInLink(<LoadedRuns runs={oneSuccessfulRun.runs} />);
      const row = await findRun('run-success-1');

      fireEvent.click(recentRunsToggle());

      await waitFor(() => expect(screen.queryByRole('link', { name: /run-success-1/ })).toBeNull());
      expect(recentRunsToggle().getAttribute('aria-expanded')).toBe('false');
      expect(within(recentRunsToggle()).getByText('1')).not.toBeNull();

      fireEvent.click(recentRunsToggle());

      expect(await findRun('run-success-1')).toBe(row);
    });
  });

  describe('a run row', () => {
    it('shows the status as an icon named for screen readers', async () => {
      renderInLink(<LoadedRuns runs={oneSuccessfulRun.runs} />);

      expect(within(await findRun('run-success-1')).getByLabelText('success')).not.toBeNull();
    });

    it('keeps the full run id reachable next to a readable date', async () => {
      renderInLink(<LoadedRuns runs={oneSuccessfulRun.runs} />);

      const row = await findRun('run-success-1');

      expect(within(row).getByTitle('run-success-1')).not.toBeNull();
      expect(within(row).getByText(/2026/).getAttribute('datetime')).not.toBeNull();
    });

    it('names the resource of an attributed run, and none on the others', async () => {
      renderInLink(<LoadedRuns runs={runsWithResource.runs} />);

      expect(within(await findRun('run-tenant')).getByTitle('Resource tenant-42')).not.toBeNull();
      expect(within(await findRun('run-anonymous')).queryByTitle(/^Resource /)).toBeNull();
    });

    it('opens the run', async () => {
      renderInLink(<LoadedRuns runs={oneSuccessfulRun.runs} />);

      expect((await findRun('run-success-1')).getAttribute('href')).toBe(
        stubLinkPaths.workflowRunLink(WORKFLOW_ID, 'run-success-1'),
      );
    });

    it('shows what the host puts under it, such as the input of the open run', async () => {
      renderInLink(
        <WorkflowRecentRuns>
          <WorkflowRecentRuns.List>
            {runsWithInput.runs.map(run => (
              <WorkflowRecentRuns.Run key={run.runId} workflowId={WORKFLOW_ID} run={run} isActive>
                <WorkflowRecentRuns.RunInput input={runWithInputById.payload} />
              </WorkflowRecentRuns.Run>
            ))}
          </WorkflowRecentRuns.List>
        </WorkflowRecentRuns>,
      );

      expect(within(await findRun('run-with-input')).getByText('{"city":"Paris"}')).not.toBeNull();
    });
  });

  describe('a run input', () => {
    const renderInput = (input: unknown) =>
      render(
        <span data-testid="input">
          <WorkflowRecentRuns.RunInput input={input} />
        </span>,
      );

    it('shows the output a step handed to the run as JSON', () => {
      renderInput({ output: { city: 'Paris' } });

      expect(screen.getByTestId('input').textContent).toBe('{"city":"Paris"}');
    });

    it('shows a text input as it was typed', () => {
      renderInput('Paris');

      expect(screen.getByTestId('input').textContent).toBe('Paris');
    });

    it('shows nothing when the run had no input', () => {
      renderInput(undefined);

      expect(screen.getByTestId('input').textContent).toBe('');
    });
  });

  describe('when the host lets runs be deleted', () => {
    it('asks for confirmation, then hands the run over', async () => {
      const onDeleteRun = vi.fn<(runId: string) => void>();
      renderInLink(<LoadedRuns runs={runsWithResource.runs} onDeleteRun={onDeleteRun} />);

      const row = (await findRun('run-tenant')).closest('li');
      fireEvent.click(within(row ?? document.body).getByRole('button', { name: 'delete run' }));

      expect(await screen.findByText('Are you absolutely sure?')).not.toBeNull();
      expect(onDeleteRun).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

      expect(onDeleteRun.mock.calls).toEqual([['run-tenant']]);
      await waitFor(() => expect(screen.queryByText('Are you absolutely sure?')).toBeNull());
    });

    it('keeps the run when the confirmation is cancelled', async () => {
      const onDeleteRun = vi.fn<(runId: string) => void>();
      renderInLink(<LoadedRuns runs={runsWithResource.runs} onDeleteRun={onDeleteRun} />);

      const row = (await findRun('run-tenant')).closest('li');
      fireEvent.click(within(row ?? document.body).getByRole('button', { name: 'delete run' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(screen.queryByText('Are you absolutely sure?')).toBeNull());
      expect(onDeleteRun).not.toHaveBeenCalled();
    });
  });

  describe('when the host does not let runs be deleted', () => {
    it('offers no delete', async () => {
      renderInLink(<LoadedRuns runs={runsWithResource.runs} />);

      await findRun('run-tenant');

      expect(screen.queryByRole('button', { name: 'delete run' })).toBeNull();
    });
  });

  describe('at the end of the list', () => {
    it('hands its end to the host, and shows when the next page is on its way', async () => {
      const endOfList = vi.fn<(element: HTMLDivElement | null) => void>();
      renderInLink(
        <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={1} hasMore />}>
          <WorkflowRecentRuns.List>
            <WorkflowRecentRuns.Run workflowId={WORKFLOW_ID} run={workflowRun('run-success-1', 'success')} />
            <WorkflowRecentRuns.EndOfList ref={endOfList} />
          </WorkflowRecentRuns.List>
          <LoadingMore loading label="Loading more runs" />
        </WorkflowRecentRuns>,
      );

      const runs = screen.getByRole('navigation', { name: 'Workflow runs' });
      const end = endOfList.mock.calls[0]?.[0];
      expect(end && runs.contains(end)).toBe(true);
      expect(screen.getByRole('status', { name: 'Loading more runs' }).textContent).toContain('Loading more…');
    });
  });

  it('renders every part from what it is given, without a request', async () => {
    const requests = recordRequests();
    renderInLink(<LoadedRuns runs={runsWithResource.runs} onDeleteRun={() => {}} />);

    await findRun('run-tenant');

    expect(requests).toEqual([]);
  });
});
