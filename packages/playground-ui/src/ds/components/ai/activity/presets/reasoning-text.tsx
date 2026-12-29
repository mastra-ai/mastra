import type { ReasoningContent } from './reasoning-visibility';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';

export interface ReasoningTextProps {
  content: ReasoningContent;
  /** `caption` for a thought folded under its activity line, its paragraphs 2px apart. Defaults to `body`, read
   * like the answer around it. Either way the thought is in muted ink. */
  size?: 'body' | 'caption';
}

export function ReasoningText({ content: { text, redacted, streaming }, size = 'body' }: ReasoningTextProps) {
  const thought = (
    <MarkdownRenderer size={size} tone="muted" streaming={streaming && !redacted}>
      {redacted ? 'Reasoning was redacted by the provider.' : text}
    </MarkdownRenderer>
  );
  return size === 'caption' ? <div className="[&_p]:my-0.5">{thought}</div> : thought;
}
