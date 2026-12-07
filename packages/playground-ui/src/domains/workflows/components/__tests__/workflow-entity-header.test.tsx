// @vitest-environment jsdom
import type { GetWorkflowResponse } from '@mastra/client-js';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { WorkflowEntityHeader } from '../workflow-entity-header';
import { recordRequests } from '@/test/record-requests';

const WORKFLOW_ID = 'demo-workflow';

const step = { id: 'step', description: '' };

const baseWorkflow: GetWorkflowResponse = {
  name: 'Demo workflow',
  description: '',
  steps: {},
  allSteps: {},
  stepGraph: [],
  inputSchema: '',
  outputSchema: '',
  stateSchema: '',
};

const twoStepWorkflow: GetWorkflowResponse = {
  ...baseWorkflow,
  steps: { first: { ...step, id: 'first' }, second: { ...step, id: 'second' } },
};

describe('WorkflowEntityHeader', () => {
  describe('when the workflow is loaded', () => {
    it('titles it by name, with its id and step count', () => {
      render(<WorkflowEntityHeader workflowId={WORKFLOW_ID} workflow={twoStepWorkflow} />);

      expect(screen.getByRole('heading', { name: 'Demo workflow' })).not.toBeNull();
      expect(screen.getByRole('button', { name: WORKFLOW_ID })).not.toBeNull();
      expect(screen.getByText('2 steps')).not.toBeNull();
    });

    it('counts a single step in the singular', () => {
      render(<WorkflowEntityHeader workflowId={WORKFLOW_ID} workflow={{ ...baseWorkflow, steps: { only: step } }} />);

      expect(screen.getByText('1 step')).not.toBeNull();
    });

    it('falls back to the id when the workflow has no name', () => {
      render(<WorkflowEntityHeader workflowId={WORKFLOW_ID} workflow={{ ...baseWorkflow, name: '' }} />);

      expect(screen.getByRole('heading', { name: WORKFLOW_ID })).not.toBeNull();
    });

    it('marks a processor workflow', () => {
      render(
        <WorkflowEntityHeader workflowId={WORKFLOW_ID} workflow={{ ...baseWorkflow, isProcessorWorkflow: true }} />,
      );

      expect(screen.getByText('Processor')).not.toBeNull();
    });

    it('marks a workflow registered through the dynamic-workflows API', () => {
      render(<WorkflowEntityHeader workflowId={WORKFLOW_ID} workflow={{ ...baseWorkflow, origin: 'dynamic' }} />);

      expect(screen.getByRole('note', { name: 'Dynamic workflow' })).not.toBeNull();
    });

    it('does not mark a workflow defined in code as dynamic', () => {
      render(<WorkflowEntityHeader workflowId={WORKFLOW_ID} workflow={{ ...baseWorkflow, origin: 'code' }} />);

      expect(screen.queryByRole('note', { name: 'Dynamic workflow' })).toBeNull();
      expect(screen.queryByText('Dynamic')).toBeNull();
    });
  });

  describe('while the workflow loads', () => {
    it('holds the title with a placeholder and already offers the id', () => {
      render(<WorkflowEntityHeader.Skeleton workflowId={WORKFLOW_ID} />);

      expect(screen.queryByRole('heading')).toBeNull();
      expect(screen.getByRole('button', { name: WORKFLOW_ID })).not.toBeNull();
      expect(screen.queryByText(/steps?$/)).toBeNull();
    });
  });

  it('renders from what it is given, without a request', () => {
    const requests = recordRequests();

    render(<WorkflowEntityHeader workflowId={WORKFLOW_ID} workflow={twoStepWorkflow} />);

    expect(requests).toEqual([]);
  });
});
