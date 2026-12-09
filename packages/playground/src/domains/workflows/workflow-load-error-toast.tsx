import { toast } from '@mastra/playground-ui/utils/toast';
import { useEffect } from 'react';

/** Says the workflow failed to load when the page shows without it. Renders nothing. */
export function WorkflowLoadErrorToast({ error }: { error: Error }) {
  useEffect(() => {
    toast.error(`Error loading workflow: ${error.message}`);
  }, [error]);

  return null;
}
