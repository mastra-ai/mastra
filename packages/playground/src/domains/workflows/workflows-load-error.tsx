import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { PermissionDenied } from '@mastra/playground-ui/domains/auth/components/permission-denied';
import { is401UnauthorizedError, is403ForbiddenError } from '@mastra/playground-ui/utils/errors';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';

/** Why the workflows couldn't be listed: the session ended, the person may not see them, or the request failed. */
export function WorkflowsLoadError({ error }: { error: Error }) {
  if (is401UnauthorizedError(error)) return <StudioSessionExpired variant="fill" />;
  if (is403ForbiddenError(error)) return <PermissionDenied variant="fill" resource="workflows" />;
  return (
    <EmptyState tone="error" variant="fill" titleSlot="Failed to load workflows" descriptionSlot={error.message} />
  );
}
