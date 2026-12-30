import type { ReactNode } from 'react';
import { Drawer, DrawerContent } from '@/ds/components/Drawer';

export function SideDrawer({
  side,
  title,
  open,
  onOpenChange,
  children,
}: {
  side: 'left' | 'right';
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Drawer side={side} open={open} onOpenChange={onOpenChange}>
      <DrawerContent aria-label={title} showCloseButton={false}>
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      </DrawerContent>
    </Drawer>
  );
}
