import type { ReactNode } from 'react';

import type { ActivityStatus } from '@/ds/components/Activity';

/** One session row as a host presents it; hosts map their own session records into this. */
export interface SessionNavItem {
  id: string;
  name: string;
  url: string;
  /** ISO timestamp of the last change, shown as "updated ago". */
  updatedAt: string;
  /** Shown as an activity belt; omitted when the session is idle. */
  status?: ActivityStatus;
  pinned: boolean;
  /** Leading icon, e.g. the owning agent's avatar. */
  icon?: ReactNode;
  description?: ReactNode;
}

export type SessionGroupIcon = 'board' | 'review' | 'user' | 'slack' | 'discord' | 'status' | 'owner' | 'agent' | 'all';

export interface SessionGroupHeading {
  key: string;
  label: string;
  icon: SessionGroupIcon;
}

export interface SessionGroup<Row> extends SessionGroupHeading {
  /** Rows in the group, including those folded below the window. */
  total: number;
  /** Index of the open session in the full group, when it is in this group. */
  openIndex?: number;
  rows: readonly Row[];
}

/** Rows shown per group before "Show more". */
export const SESSION_ROW_WINDOW = 5;

/** Rows each "Show more" adds. */
export const SESSION_GROUP_INCREMENT = 20;

export const ALL_SESSIONS_GROUP: SessionGroupHeading = { key: 'all', label: 'All', icon: 'all' };
