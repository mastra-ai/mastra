import { EditDatasetForm } from '@mastra/playground-ui/domains/datasets';
import { useScorers } from '@mastra/playground-ui/domains/scores';
import { useMastraClient } from '@mastra/react';
import { useWorkflows } from '@mastra/react/hooks/workflows';

/** The default scorers field: it loads the scorers and picks the field's state. */
export function EditDatasetScorersField() {
  const { data: scorers, isLoading } = useScorers();
  if (isLoading || !scorers) return <EditDatasetForm.ScorersSkeleton />;
  return <EditDatasetForm.Scorers scorers={scorers} />;
}

/** The schemas field: it loads the workflows to import from, and a workflow's schemas once picked. */
export function EditDatasetSchemasField() {
  const client = useMastraClient();
  const { data: workflows, isLoading } = useWorkflows();
  if (isLoading || !workflows) return <EditDatasetForm.SchemasSkeleton />;
  return (
    <EditDatasetForm.Schemas
      workflows={workflows}
      onLoadWorkflowSchema={workflowId => client.getWorkflow(workflowId).getSchema()}
    />
  );
}
