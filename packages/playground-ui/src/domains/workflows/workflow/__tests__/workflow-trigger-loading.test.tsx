// @vitest-environment jsdom
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { useContext } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkflowRunContext } from '../../context/workflow-run-context';
import { WorkflowRunProvider } from '../../context/workflow-run-provider';
import { WorkflowTrigger } from '../workflow-trigger';

afterEach(cleanup);

function LoadingTrigger() {
  const context = useContext(WorkflowRunContext);
  return <WorkflowTrigger {...context} workflowId="wf" isLoading requestContext={{}} canExecute />;
}

describe('WorkflowTrigger while the workflow loads', () => {
  it('shows the run form in place, its controls disabled', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MastraReactProvider baseUrl="http://localhost:4111">
        <QueryClientProvider client={client}>
          <WorkflowRunProvider workflowId="wf">
            <LoadingTrigger />
          </WorkflowRunProvider>
        </QueryClientProvider>
      </MastraReactProvider>,
    );

    const status = screen.getByRole('status', { name: 'Loading workflow' });
    expect(status.textContent).toContain('Next run input');
    expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('switch').closest('[inert]')).not.toBeNull();
  });
});
