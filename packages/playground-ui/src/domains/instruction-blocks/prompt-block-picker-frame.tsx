import type { ReactNode } from 'react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';

export interface PromptBlockPickerFrameProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Under the title, e.g. the search. */
  headerSlot?: ReactNode;
  children: ReactNode;
}

/** The prompt block picker's dialog, shared by the picker and its loading and error states. */
export function PromptBlockPickerFrame({ open, onOpenChange, headerSlot, children }: PromptBlockPickerFrameProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Select a prompt block</DialogTitle>
          <DialogDescription>Choose a saved prompt block to reference</DialogDescription>
          {headerSlot}
        </DialogHeader>
        <DialogBody>{children}</DialogBody>
      </DialogContent>
    </Dialog>
  );
}
