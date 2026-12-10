import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ds/components/HoverCard';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { IconCircleInfo } from '@/ds/icons/central/IconCircleInfo';

export interface ScoreReasonHoverCardProps {
  scorerId: string;
  /** Names the scorer in the button's label. Defaults to the id. */
  scorerName?: string;
  reason: string;
  /**
   * Render the trigger as a hover-only icon instead of a button, for use inside
   * another interactive element (e.g. a list row button) where a nested button
   * would be invalid.
   */
  nested?: boolean;
}

export function ScoreReasonHoverCard({
  scorerId,
  scorerName = scorerId,
  reason,
  nested = false,
}: ScoreReasonHoverCardProps) {
  const iconClassName = 'text-muted-foreground hover:text-foreground [&>svg]:size-icon-sm';

  return (
    <HoverCard>
      <HoverCardTrigger
        delay={0}
        closeDelay={100}
        render={
          nested ? (
            <span aria-hidden data-testid={`score-reason-${scorerId}`} className={`flex ${iconClassName}`} />
          ) : (
            <button
              type="button"
              aria-label={`Show ${scorerName} reason`}
              className={`cursor-pointer ${iconClassName}`}
            />
          )
        }
      >
        <IconCircleInfo />
      </HoverCardTrigger>
      {/* The card is portaled but still bubbles React events to the trigger's ancestors (e.g. a row button). */}
      <HoverCardContent side="left" align="start" onClick={event => event.stopPropagation()}>
        <div className="max-h-74 overflow-y-auto">
          <MarkdownRenderer>{reason}</MarkdownRenderer>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
