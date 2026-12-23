import type { ReactNode } from 'react';

import {
  Dialog,
  DialogAction,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';

export function DeleteSessionDialog({
  name,
  title = 'Delete session?',
  ariaLabel = 'Delete session',
  description,
  pending,
  onCancel,
  onConfirm,
}: {
  name: string;
  title?: string;
  ariaLabel?: string;
  /** What deleting removes; defaults to the session and its conversation. */
  description?: ReactNode;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open onOpenChange={open => !open && onCancel()} intent="destructive" pending={pending}>
      <DialogContent size="sm" aria-label={ariaLabel}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {description ?? (
              <>
                This deletes the <span className="text-foreground">{name}</span> session and its conversation. This
                can’t be undone.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogCancel>Cancel</DialogCancel>
          <DialogAction onConfirm={onConfirm}>Delete</DialogAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
