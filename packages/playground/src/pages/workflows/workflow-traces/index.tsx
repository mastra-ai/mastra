import { EntityType } from '@mastra/core/observability';
import { useEntityRequestContext } from '@mastra/playground-ui/domains/request-context/hooks/use-entity-request-context';
import { useWorkflow } from '@mastra/react/hooks/workflows';
import { useParams } from 'react-router';
import TracesPage from '@/pages/traces';

function WorkflowTraces() {
  const { workflowId } = useParams();
  // The route param is the key the workflow is registered under in the Mastra config,
  // but traces store the workflow's own id, which `name` carries. They can differ.
  const { data: workflow, isPending } = useWorkflow({
    workflowId,
    requestContext: useEntityRequestContext('workflow', workflowId ?? '')[0],
    queryOptions: { enabled: Boolean(workflowId) },
  });
  if (!workflowId || isPending) return null;
  return <TracesPage scopedEntityId={workflow?.name ?? workflowId} scopedEntityType={EntityType.WORKFLOW_RUN} />;
}

export default WorkflowTraces;
