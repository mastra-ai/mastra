import type { ReactNode } from 'react';
import { Avatar } from '@/ds/components/Avatar';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';

export const ThreadWelcome = ({
  agentName,
  avatarUrl,
  nameSlot,
}: {
  agentName?: string;
  avatarUrl?: string;
  nameSlot?: ReactNode;
}) => {
  return (
    <div data-testid="thread-welcome" className="flex w-full flex-col items-center gap-4">
      <div className="starter-heading">
        <Avatar src={avatarUrl} name={agentName || 'Agent'} size="lg" />
      </div>
      <Txt
        as="h1"
        variant="display"
        tone="muted"
        className="starter-heading mx-auto max-w-2xl text-center font-normal text-balance"
      >
        What can {nameSlot ?? <span className="font-medium text-foreground">{agentName || 'this agent'}</span>} do for
        you today?
      </Txt>
    </div>
  );
};

/** `ThreadWelcome` while the agent loads: the avatar and the greeting's line, in place. */
export const ThreadWelcomeSkeleton = () => (
  <div aria-hidden className="flex w-full flex-col items-center gap-4">
    <Skeleton className="size-avatar-lg rounded-full" />
    <SkeletonText line="text-display" className="h-6 w-2/3 max-w-md" />
  </div>
);
