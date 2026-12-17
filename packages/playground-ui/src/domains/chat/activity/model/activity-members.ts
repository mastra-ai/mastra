import type { ReactNode } from 'react';

import type { ReasoningContent } from '@/ds/components/ai/activity';

export type ActivityCallStatus = 'running' | 'done' | 'error';

/** A tool call in a stretch. The app draws its row and body; the stretch words and folds them. */
export interface ActivityCall {
  kind: 'call';
  key: string;
  toolName: string;
  args: unknown;
  status: ActivityCallStatus;
  row: ReactNode;
  /** What opening the call alone shows; absent when it has nothing to show. */
  body?: ReactNode;
}

export type ActivityCallState = Pick<ActivityCall, 'toolName' | 'args' | 'status'>;

export interface ActivityThought {
  kind: 'thought';
  key: string;
  content: ReasoningContent;
}

/** A context signal carried before the run. Its row is the app's own signal row. */
export interface ActivitySignal {
  kind: 'signal';
  key: string;
  row: ReactNode;
}

/** One uninterrupted run of tool calls and thoughts, read as a single activity line. */
export type ActivityMember = ActivityCall | ActivityThought | ActivitySignal;
