// @vitest-environment jsdom
import type { GetWorkflowResponse } from '@mastra/client-js';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowCombobox } from '../workflow-combobox';
import { WorkflowComboboxError } from '../workflow-combobox-error';
import { WorkflowComboboxSkeleton } from '../workflow-combobox-skeleton';
import { Toaster, toast } from '@/lib/toast';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';

const workflow = (name: string): GetWorkflowResponse => ({
  name,
  description: '',
  stepGraph: [],
  inputSchema: '{}',
  outputSchema: '{}',
  stateSchema: '{}',
  steps: {},
  allSteps: {},
});

/** The workflows as `GET /api/workflows` lists them, by registry key. A workflow may come without a name. */
const workflows: Record<string, GetWorkflowResponse> = {
  weatherWorkflow: workflow('Weather report'),
  trafficWorkflow: workflow('Traffic report'),
  unnamedWorkflow: workflow(''),
};

const picker = () => screen.getByRole<HTMLButtonElement>('combobox', { name: 'Switch workflow' });

/** Opens the picker and picks the workflow, as a user does. */
const pick = async (name: string) => {
  const user = userEvent.setup();
  await user.click(picker());
  await user.click(await screen.findByRole('option', { name }));
};

afterEach(() => {
  toast.dismiss();
});

describe('WorkflowCombobox', () => {
  describe('when the host has the workflows', () => {
    it('offers them by name, or by key when they have none, without a request of its own', async () => {
      const requests = recordRequests();
      render(
        <TestLinkProvider>
          <WorkflowCombobox workflows={workflows} value="weatherWorkflow" aria-label="Switch workflow" />
        </TestLinkProvider>,
      );

      await userEvent.click(picker());

      expect(await screen.findByRole('option', { name: 'Traffic report' })).not.toBeNull();
      expect(screen.getByRole('option', { name: 'unnamedWorkflow' })).not.toBeNull();
      expect(requests).toEqual([]);
    });
  });

  describe('when a workflow is picked without a change handler', () => {
    it('navigates to that workflow', async () => {
      const navigate = vi.fn<(path: string) => void>();
      render(
        <TestLinkProvider navigate={navigate}>
          <WorkflowCombobox workflows={workflows} value="weatherWorkflow" aria-label="Switch workflow" />
        </TestLinkProvider>,
      );

      await pick('Traffic report');

      expect(navigate).toHaveBeenCalledWith('/workflows/trafficWorkflow');
    });
  });

  describe('when a workflow is picked with a change handler', () => {
    it('hands the workflow key to the host instead of navigating', async () => {
      const navigate = vi.fn<(path: string) => void>();
      const onValueChange = vi.fn<(value: string) => void>();
      render(
        <TestLinkProvider navigate={navigate}>
          <WorkflowCombobox
            workflows={workflows}
            value="weatherWorkflow"
            onValueChange={onValueChange}
            aria-label="Switch workflow"
          />
        </TestLinkProvider>,
      );

      await pick('Traffic report');

      expect(onValueChange).toHaveBeenCalledWith('trafficWorkflow');
      expect(navigate).not.toHaveBeenCalled();
    });
  });
});

describe('WorkflowComboboxSkeleton', () => {
  it('cannot be opened while the host loads the workflows', () => {
    render(<WorkflowComboboxSkeleton aria-label="Switch workflow" />);

    expect(picker().disabled).toBe(true);
  });
});

describe('WorkflowComboboxError', () => {
  it('cannot be opened and says why the workflows are missing', async () => {
    // The host's toaster is up before the picker reports anything.
    render(
      <>
        <Toaster />
        <WorkflowComboboxError error={new Error('Workflows are unavailable')} aria-label="Switch workflow" />
      </>,
    );

    expect(picker().disabled).toBe(true);
    expect(await screen.findByText('Error loading workflows: Workflows are unavailable')).not.toBeNull();
  });
});
