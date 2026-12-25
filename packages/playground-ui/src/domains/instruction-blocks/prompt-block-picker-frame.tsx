import type { ReactNode } from 'react';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogSection,
  DialogTitle,
} from '@/ds/components/Dialog';

export interface PromptBlockPickerFrameProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Between the header and the list, e.g. the search. */
  searchSlot?: ReactNode;
  children: ReactNode;
}

/** The prompt block picker's dialog, shared by the picker and its loading and error states. */
export function PromptBlockPickerFrame({ open, onOpenChange, searchSlot, children }: PromptBlockPickerFrameProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Select a shared block</DialogTitle>
          <DialogDescription>Choose a shared block to reference</DialogDescription>
        </DialogHeader>
        {searchSlot ? <DialogSection>{searchSlot}</DialogSection> : null}
        <DialogBody>{children}</DialogBody>
      </DialogContent>
    </Dialog>
  );
}
