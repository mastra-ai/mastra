import { rangeFromSource } from '@/ds/components/ai/annotations/annotatable-selection';
import { visibleComment } from '@/ds/components/ai/annotations/chat-annotations';
import type { ChatAnnotation } from '@/ds/components/ai/annotations/chat-annotations';
import { Button } from '@/ds/components/Button';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconOpenQuote1 } from '@/ds/icons/central/IconOpenQuote1';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

export interface ComposerQuoteListProps {
  quotes: readonly ChatAnnotation[];
  onRemove: (id: string) => void;
}

function revealSource({ source }: ChatAnnotation) {
  rangeFromSource(source)?.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

/** The quotes waiting in the composer, one line each: the quoted text, then the comment on it. */
export function ComposerQuoteList({ quotes, onRemove }: ComposerQuoteListProps) {
  return (
    <ol aria-label="Quotes" data-slot="composer-quotes" className="flex max-h-28 flex-col overflow-y-auto px-2 pt-2">
      {quotes.map((quote, index) => {
        const comment = visibleComment(quote);
        return (
          <li key={quote.id} className="group/quote flex min-w-0 items-center gap-2 rounded-md ps-1">
            <span className="flex shrink-0 text-info-indicator">
              <IconOpenQuote1 aria-hidden className="size-icon-sm" />
            </span>
            <button
              type="button"
              title="Show in chat"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-baseline gap-1.5 rounded-xs text-left',
                focusRing,
              )}
              onClick={() => revealSource(quote)}
            >
              <span className="min-w-0 truncate text-body-sm text-info-indicator">
                “{quote.text.replace(/\s+/g, ' ')}”
              </span>
              {comment && <span className="max-w-1/2 shrink-0 truncate text-body-sm text-foreground">{comment}</span>}
            </button>
            <span className="flex opacity-0 group-focus-within/quote:opacity-100 group-hover/quote:opacity-100 pointer-coarse:opacity-100">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                tooltip={`Remove quote ${index + 1}`}
                onClick={() => onRemove(quote.id)}
              >
                <IconCrossMedium />
              </Button>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
