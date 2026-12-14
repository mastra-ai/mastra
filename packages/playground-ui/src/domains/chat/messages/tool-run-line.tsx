import { useState } from 'react';
import type { ReactNode } from 'react';

import { ActivityFold } from '@/domains/chat/activity/components/activity-fold';
import type { ActivityCallState } from '@/domains/chat/activity/model/activity-members';
import type { ToolSource } from '@/domains/chat/activity/model/activity-words';
import { ActivityContent } from '@/ds/components/ai/activity';
import type { ActivityAppearance } from '@/ds/components/ai/activity';

export interface ToolRunLineProps {
  calls: readonly ActivityCallState[];
  /** A call is still running: the line says what it is doing now, and its words roll as the next one starts. */
  live: boolean;
  source?: ToolSource;
  /** The chat's `activityAppearance`: `row` on a hover surface, `inline` as text beside the reply. */
  appearance: ActivityAppearance;
  /** The group's rows, listed in full under the line when it opens. */
  children: ReactNode;
}

/** A run of steps as Factory draws it, one calm line that says what the calls do, opening onto its rows in place. */
export function ToolRunLine({ calls, live, source, appearance, children }: ToolRunLineProps) {
  const [open, setOpen] = useState(false);
  return (
    <ActivityFold
      calls={calls}
      live={live}
      open={open}
      onOpenChange={setOpen}
      foldable
      calm
      source={source}
      appearance={appearance}
    >
      <ActivityContent rows>{children}</ActivityContent>
    </ActivityFold>
  );
}
