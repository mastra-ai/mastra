import { DrawerInteractive } from '@/ds/components/Drawer';
import { cn } from '@/lib/utils';

export type SideDialogContentProps = {
  children?: React.ReactNode;
  className?: string;
};

export function SideDialogContent({ children, className }: SideDialogContentProps) {
  return (
    <DrawerInteractive
      render={<div className={cn('grid content-start gap-4 overflow-y-auto p-4', className)}>{children}</div>}
    />
  );
}
