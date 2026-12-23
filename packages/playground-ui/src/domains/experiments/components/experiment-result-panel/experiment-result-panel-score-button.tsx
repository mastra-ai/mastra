'use client';

import { cn } from '@/utils/cn';

/** Scorer key that opens the score in the sibling drawer instead of linking to the scorer page. */
export function ExperimentResultPanelScoreButton({
  scorerName,
  featured,
  onClick,
}: {
  scorerName: string;
  featured: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={featured}
      onClick={onClick}
      className={cn(
        'min-w-0 cursor-pointer truncate hover:text-foreground hover:underline',
        featured && 'text-foreground',
      )}
    >
      {scorerName}
    </button>
  );
}
