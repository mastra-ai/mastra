import { EditDatasetForm } from '@mastra/playground-ui/domains/datasets';
import { useScorers } from '@mastra/playground-ui/domains/scores';
import { useMastraClient } from '@mastra/react';
import { useWorkflows } from '@mastra/react/hooks/workflows';

/** The default scorers field: it loads the scorers and picks the field's state. */
export function EditDatasetScorersField() {
  const { data: scorers, isLoading, refetch } = useScorers();
  if (isLoading) return <EditDatasetForm.ScorersSkeleton />;
  if (!scorers) return <EditDatasetForm.ScorersError onRetry={() => void refetch()} />;
  return <EditDatasetForm.Scorers scorers={scorers} />;
}

/** The schemas field: it loads the workflows to import from, and a workflow's schemas once picked. */
export function EditDatasetSchemasField() {
  const client = useMastraClient();
  const { data: workflows, isLoading, refetch } = useWorkflows();
  if (isLoading) return <EditDatasetForm.SchemasSkeleton />;
  if (!workflows) return <EditDatasetForm.SchemasError onRetry={() => void refetch()} />;
  return (
    <EditDatasetForm.Schemas
      workflows={workflows}
      onLoadWorkflowSchema={workflowId => client.getWorkflow(workflowId).getSchema()}
    />
  );
}
