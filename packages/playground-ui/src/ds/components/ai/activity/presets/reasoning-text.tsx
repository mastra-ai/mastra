import type { ReasoningContent } from './reasoning-visibility';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { cn } from '@/lib/utils';

export interface ReasoningTextProps {
  content: ReasoningContent;
  className?: string;
  /** `caption` for a thought folded under its activity line, its paragraphs 2px apart. Defaults to `body`, read
   * like the answer around it. Either way the thought is in muted ink. */
  size?: 'body' | 'caption';
}

export function ReasoningText({
  content: { text, redacted, streaming },
  className,
  size = 'body',
}: ReasoningTextProps) {
  return (
    <MarkdownRenderer
      size={size}
      tone="muted"
      className={cn(size === 'caption' && '[&_p]:my-0.5', className)}
      streaming={streaming && !redacted}
    >
      {redacted ? 'Reasoning was redacted by the provider.' : text}
    </MarkdownRenderer>
  );
}
