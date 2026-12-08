// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowInformation } from '../workflow-information';
import { TestLinkProvider, stubLinkPaths } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';

const WORKFLOW_ID = 'demo-workflow';

const renderInLink = (ui: ReactNode) => render(<TestLinkProvider>{ui}</TestLinkProvider>);

const runPanelToggle = () => screen.getByRole('button', { name: /Workflow run/ });

/** Stands in for the run form a host puts in the panel. */
const RunForm = () => (
  <label>
    Title
    <input />
  </label>
);

describe('WorkflowInformation', () => {
  describe('when the host gives a run panel and recent runs', () => {
    it('stacks the run panel over the recent runs', () => {
      renderInLink(
        <WorkflowInformation
          runPanel={
            <WorkflowInformation.RunPanel>
              <RunForm />
            </WorkflowInformation.RunPanel>
          }
          recentRuns={<p>Recent runs go here</p>}
        />,
      );

      const panel = screen.getByTestId('workflow-information-panel');
      const form = screen.getByRole('textbox', { name: 'Title' });
      const recentRuns = screen.getByText('Recent runs go here');

      expect(panel.contains(form) && panel.contains(recentRuns)).toBe(true);
      expect(form.compareDocumentPosition(recentRuns) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });

  describe('when the run panel is collapsed', () => {
    it('keeps the form mounted and gives back its draft', async () => {
      renderInLink(
        <WorkflowInformation.RunPanel>
          <RunForm />
        </WorkflowInformation.RunPanel>,
      );
      const input = screen.getByRole('textbox', { name: 'Title' });
      fireEvent.change(input, { target: { value: 'My draft' } });

      fireEvent.click(runPanelToggle());

      await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Title' })).toBeNull());
      expect(runPanelToggle().getAttribute('aria-expanded')).toBe('false');
      expect(input.isConnected).toBe(true);

      fireEvent.click(runPanelToggle());

      expect(await screen.findByRole('textbox', { name: 'Title' })).toBe(input);
      expect(screen.getByDisplayValue('My draft')).toBe(input);
    });

    it('shows the status of the run it holds', async () => {
      renderInLink(
        <WorkflowInformation.RunPanel status="success">
          <RunForm />
        </WorkflowInformation.RunPanel>,
      );
      expect(runPanelToggle().textContent).toBe('Workflow run');

      fireEvent.click(runPanelToggle());

      await waitFor(() => expect(runPanelToggle().textContent).toContain('Success'));
    });
  });

  describe('when a run is open', () => {
    const renderWithNewRun = (onClick = vi.fn<() => void>()) =>
      renderInLink(
        <WorkflowInformation.RunPanel
          status="success"
          actions={<WorkflowInformation.NewRunButton workflowId={WORKFLOW_ID} onClick={onClick} />}
        >
          <RunForm />
        </WorkflowInformation.RunPanel>,
      );

    it('links back to a new run of the workflow', () => {
      renderWithNewRun();

      expect(screen.getByRole('link', { name: 'New workflow run' }).getAttribute('href')).toBe(
        `${stubLinkPaths.workflowLink(WORKFLOW_ID)}/graph`,
      );
    });

    it('lets the host reset the run when a new run starts', () => {
      const onClick = vi.fn<() => void>();
      renderWithNewRun(onClick);

      fireEvent.click(screen.getByRole('link', { name: 'New workflow run' }));

      expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('opens the run panel for the new run', async () => {
      renderWithNewRun();
      fireEvent.click(runPanelToggle());
      await waitFor(() => expect(runPanelToggle().getAttribute('aria-expanded')).toBe('false'));

      fireEvent.click(screen.getByRole('link', { name: 'New workflow run' }));

      expect(runPanelToggle().getAttribute('aria-expanded')).toBe('true');
    });
  });

  it('renders from what it is given, without a request', () => {
    const requests = recordRequests();
    renderInLink(
      <WorkflowInformation
        runPanel={
          <WorkflowInformation.RunPanel
            status="running"
            actions={<WorkflowInformation.NewRunButton workflowId={WORKFLOW_ID} onClick={() => {}} />}
          >
            <RunForm />
          </WorkflowInformation.RunPanel>
        }
        recentRuns={<p>Recent runs go here</p>}
      />,
    );

    expect(requests).toEqual([]);
  });
});
