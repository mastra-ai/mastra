import type { WorkspaceChangeStatus } from '@mastra/client-js';
import type { LucideIcon } from 'lucide-react';

import { IconArrowRightSquare } from '@/ds/icons/central/IconArrowRightSquare';
import { IconChanges } from '@/ds/icons/central/IconChanges';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { IconSquareMinus } from '@/ds/icons/central/IconSquareMinus';
import { IconSquarePlus } from '@/ds/icons/central/IconSquarePlus';

export const CHANGE_STATUSES: Record<WorkspaceChangeStatus, { Icon: LucideIcon; label: string; className: string }> = {
  modified: { Icon: IconChanges, label: 'Modified', className: 'text-warning-indicator' },
  added: { Icon: IconSquarePlus, label: 'Added', className: 'text-success-indicator' },
  untracked: { Icon: IconSquarePlus, label: 'Untracked', className: 'text-success-indicator' },
  copied: { Icon: IconSquarePlus, label: 'Copied', className: 'text-success-indicator' },
  deleted: { Icon: IconSquareMinus, label: 'Deleted', className: 'text-destructive-indicator' },
  renamed: { Icon: IconArrowRightSquare, label: 'Renamed', className: 'text-info-indicator' },
  conflicted: {
    Icon: IconExclamationTriangle,
    label: 'Conflict',
    className: 'text-destructive-indicator',
  },
};
