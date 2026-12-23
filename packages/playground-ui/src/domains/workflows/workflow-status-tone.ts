import type { IconTone } from '@/ds/icons/icon-tones';

export type WorkflowStatusTone = 'success' | 'destructive' | 'info' | 'warning' | 'neutral';

const toneByStatus: Record<string, WorkflowStatusTone> = {
  success: 'success',
  failed: 'destructive',
  running: 'info',
  suspended: 'warning',
  waiting: 'warning',
  paused: 'warning',
};

export function workflowStatusTone(status: string | undefined): WorkflowStatusTone {
  const tone = status && Object.hasOwn(toneByStatus, status) ? toneByStatus[status] : undefined;
  return tone ?? 'neutral';
}

export const workflowStatusToneText = {
  success: 'text-success-indicator',
  destructive: 'text-destructive-foreground',
  info: 'text-info-indicator',
  warning: 'text-warning-foreground',
  neutral: 'text-muted-foreground',
} satisfies Record<WorkflowStatusTone, string>;

/** The same inks as an icon `tone`, for the status glyphs. */
export const workflowStatusIconTone = {
  success: 'success',
  destructive: 'destructive',
  info: 'info',
  warning: 'warning',
  neutral: 'muted',
} satisfies Record<WorkflowStatusTone, IconTone>;

export const workflowStatusToneBar = {
  success: 'bg-success-indicator',
  destructive: 'bg-destructive-indicator',
  info: 'bg-info-indicator',
  warning: 'bg-warning-indicator',
  neutral: 'bg-muted-foreground/40',
} satisfies Record<WorkflowStatusTone, string>;
