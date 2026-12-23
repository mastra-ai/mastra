import { EditDatasetForm } from '@mastra/playground-ui/domains/datasets';
import { useMastraClient } from '@mastra/react';
import { useWorkflows } from '@mastra/react/hooks/workflows';
import { useScorers } from '@/domains/scores/hooks/use-scorers';

/** The default scorers field: it loads the scorers and picks the field's state. */
export function EditDatasetScorersField() {
  const { data: scorers, isPending, error, refetch } = useScorers();
  if (isPending) return <EditDatasetForm.ScorersSkeleton />;
  if (error && !scorers) return <EditDatasetForm.ScorersError onRetry={() => void refetch()} />;
  if (!scorers) return null;
  return <EditDatasetForm.Scorers scorers={scorers} />;
}

/** The schemas field: it loads the workflows to import from, and a workflow's schemas once picked. */
export function EditDatasetSchemasField() {
  const client = useMastraClient();
  const { data: workflows, isPending, error, refetch } = useWorkflows();
  if (isPending) return <EditDatasetForm.SchemasSkeleton />;
  if (error && !workflows) return <EditDatasetForm.SchemasError onRetry={() => void refetch()} />;
  if (!workflows) return null;
  return (
    <EditDatasetForm.Schemas
      workflows={workflows}
      onLoadWorkflowSchema={workflowId => client.getWorkflow(workflowId).getSchema()}
    />
  );
}
