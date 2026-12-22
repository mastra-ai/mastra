import { useWorkspaceContext } from './use-workspace-context';
import { Txt } from '@/ds/components/Txt';

/** The open file's path; nothing while no file is open. */
export function WorkspaceFilePath() {
  const { activeFilePath } = useWorkspaceContext();
  if (!activeFilePath) return null;

  return (
    <Txt as="span" variant="body-sm" font="mono" tone="muted" truncate data-testid="workspace-file-path">
      {activeFilePath}
    </Txt>
  );
}
