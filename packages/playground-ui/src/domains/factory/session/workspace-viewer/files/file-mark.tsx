import type { WorkspaceChangeStatus } from '@mastra/client-js';

import { CHANGE_STATUSES } from '../changes/change-statuses';
import { fileIcon } from './file-icons';

/** A file's icon, blue once the branch changes it. */
export function FileMark({ path, status }: { path: string; status?: WorkspaceChangeStatus }) {
  const Icon = fileIcon(path);
  if (!status) return <Icon aria-hidden className="text-muted-foreground" />;
  const { label } = CHANGE_STATUSES[status];
  return <Icon role="img" aria-label={`${label} on this branch`} className="text-badge-blue-indicator" />;
}
