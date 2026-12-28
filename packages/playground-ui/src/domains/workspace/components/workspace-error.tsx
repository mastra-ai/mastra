import { describeWorkspaceError } from './workspace-error-message';
import { Notice } from '@/ds/components/Notice';

export interface WorkspaceErrorProps {
  error?: Error;
  /** Shown when the error is none the browser explains on its own. */
  fallback: string;
  className?: string;
}

export function WorkspaceError({ error, fallback, className }: WorkspaceErrorProps) {
  return (
    <Notice variant="destructive" className={className}>
      <Notice.Message>{describeWorkspaceError(error, fallback)}</Notice.Message>
    </Notice>
  );
}
