import { Textarea } from '@mastra/playground-ui/components/Textarea';
import type { TextareaProps } from '@mastra/playground-ui/components/Textarea';
import { cn } from '@mastra/playground-ui/utils/cn';
import { forwardRef } from 'react';

export type ChatTextareaProps = Omit<TextareaProps, 'size' | 'variant' | 'rows'>;

export const ChatTextarea = forwardRef<HTMLTextAreaElement, ChatTextareaProps>(({ className, ...props }, ref) => {
  return (
    <Textarea ref={ref} size="md" variant="prompt" rows={1} className={cn('min-h-[44px]', className)} {...props} />
  );
});

ChatTextarea.displayName = 'ChatTextarea';
