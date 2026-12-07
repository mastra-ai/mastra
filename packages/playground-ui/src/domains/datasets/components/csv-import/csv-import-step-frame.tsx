import type { ReactNode } from 'react';
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ds/components/Dialog';

export interface CsvImportStepFrameProps {
  title: string;
  /** The step's actions (Back, Next, Import…); none while the import runs. */
  footer?: ReactNode;
  children: ReactNode;
}

/** The frame every step of the CSV import shares: its title, its body, then its actions. */
export function CsvImportStepFrame({ title, footer, children }: CsvImportStepFrameProps) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>Import dataset items from a CSV file.</DialogDescription>
      </DialogHeader>
      <DialogBody>{children}</DialogBody>
      {footer && <DialogFooter>{footer}</DialogFooter>}
    </>
  );
}
