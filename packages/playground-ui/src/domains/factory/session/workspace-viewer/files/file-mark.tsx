import type { WorkspaceChangeStatus } from '@mastra/client-js';

import { CHANGE_STATUSES } from '../changes/change-statuses';
import { fileIcon } from './file-icons';
import { agentGlyph } from '@/ds/components/AgentIndicator';

const AgentGlyph = agentGlyph('idle');

/** A file's icon: the agent while it edits the file, blue once the branch changes it. */
export function FileMark({ path, status, edited }: { path: string; status?: WorkspaceChangeStatus; edited?: boolean }) {
  if (edited) return <AgentGlyph role="img" aria-label="The agent is editing it" className="text-foreground" />;
  const Icon = fileIcon(path);
  if (!status) return <Icon aria-hidden className="text-muted-foreground" />;
  const { label } = CHANGE_STATUSES[status];
  return <Icon role="img" aria-label={`${label} on this branch`} className="text-badge-blue-indicator" />;
}
