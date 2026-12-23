import type { ComponentProps } from 'react';
import { ComposerAttachments } from '@/ds/components/Composer';
import { ScrollArea } from '@/ds/components/ScrollArea';

export function ComposerAttachmentList({ className, ...props }: ComponentProps<typeof ComposerAttachments>) {
  return (
    <ScrollArea orientation="horizontal" mask={false} data-slot="composer-attachment-scroll-area">
      <ComposerAttachments aria-label="Draft attachments" className={className} {...props} />
    </ScrollArea>
  );
}
