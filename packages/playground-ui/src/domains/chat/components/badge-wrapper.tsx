import { useState } from 'react';

import { useChatRunning } from '../context/chat-context';
import {
  Activity,
  ActivityContent,
  ActivityHeadline,
  ActivityTrailing,
  ActivityTrigger,
} from '@/ds/components/ai/activity';
import type { ActivityStatus } from '@/ds/components/ai/activity';
import { cn } from '@/lib/utils';

export interface BadgeWrapperProps {
  children?: React.ReactNode;
  title?: React.ReactNode;
  initialCollapsed?: boolean;
  icon?: React.ReactNode;
  collapsible?: boolean;
  /** Salient argument shown next to the title: path, command, pattern… */
  detail?: string;
  /** Model-written intent; replaces title and detail in the line when present. */
  description?: string;
  /** Interactive trailing extras (dialog triggers), kept outside the collapse trigger. */
  extraInfo?: React.ReactNode;
  /** Replaces the assembled icon/title/detail line. */
  header?: React.ReactNode;
  badges?: React.ReactNode;
  status?: ActivityStatus;
  'data-testid'?: string;
}

export const BadgeWrapper = ({
  children,
  initialCollapsed = true,
  icon,
  title,
  detail,
  description,
  collapsible = true,
  extraInfo,
  header: headerOverride,
  badges,
  status = 'idle',
  'data-testid': dataTestId,
}: BadgeWrapperProps) => {
  const [open, setOpen] = useState(!initialCollapsed);
  const { isRunning } = useChatRunning();
  // A badge already on screen when the thread loaded was not just called.
  const [arrivedLive] = useState(() => isRunning);

  // Follow a change of `initialCollapsed` while rendering, not in an effect: a mount effect would
  // run after a click that landed right after the badge appeared, and close it again.
  const [appliedInitialCollapsed, setAppliedInitialCollapsed] = useState(initialCollapsed);
  if (appliedInitialCollapsed !== initialCollapsed) {
    setAppliedInitialCollapsed(initialCollapsed);
    setOpen(!initialCollapsed);
  }

  const header = headerOverride ?? (
    <ActivityHeadline icon={icon} label={title} detail={detail} description={description} badges={badges} />
  );

  const hasBody = Boolean(children);
  const bodyOpen = !collapsible || open;

  return (
    <Activity
      open={bodyOpen}
      foldable={collapsible && hasBody}
      onOpenChange={setOpen}
      status={status}
      appear={arrivedLive}
      data-testid={dataTestId}
    >
      {/* The extras sit beside the trigger, outside its header's inset, so the row keeps a little room of its own. */}
      <div className={cn('flex w-full min-w-0 items-center', extraInfo && 'pr-1')}>
        <ActivityTrigger className="min-w-0 flex-1">{header}</ActivityTrigger>
        {extraInfo && <ActivityTrailing>{extraInfo}</ActivityTrailing>}
      </div>
      {hasBody && <ActivityContent>{children}</ActivityContent>}
    </Activity>
  );
};
