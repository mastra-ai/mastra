import type React from 'react';

import { cn } from '@/lib/utils';

// No gap: each field keeps 16px below it (`FieldWrapper`), here as in the nested groups that have no gap of their
// own, so a gap would double the space between fields and above the submit row.
export function Form({ className, ...props }: React.ComponentProps<'form'>) {
  return <form data-slot="form" className={cn('flex flex-col', className)} {...props} />;
}
