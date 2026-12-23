import type { ReactNode } from 'react';
import { ChatLayoutSide } from './chat-layout-side';
import { SideDrawer } from './side-drawer';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

export function ChatLayoutThreads({
  mobile,
  open,
  onOpenChange,
  children,
}: {
  mobile: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  if (mobile) {
    return (
      <SideDrawer side="left" title="Threads" open={open} onOpenChange={onOpenChange}>
        {children}
      </SideDrawer>
    );
  }
  return (
    <ChatLayoutSide side="start" open={open}>
      <div className={cn('flex w-65 flex-col overflow-hidden rounded-card', raisedSurfaceStyle)}>{children}</div>
    </ChatLayoutSide>
  );
}
