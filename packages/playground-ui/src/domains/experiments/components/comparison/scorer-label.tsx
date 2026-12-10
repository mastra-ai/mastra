'use client';

import { useLinkComponent } from '@/lib/framework';

/** Scorer key: links out to the scorer page. Shows the id when the name isn't known. */
export function ScorerLabel({ scorerId, scorerName = scorerId }: { scorerId: string; scorerName?: string }) {
  const { Link, paths } = useLinkComponent();
  return (
    <Link
      href={paths.scorerLink(scorerId)}
      aria-label={`Open ${scorerName}`}
      className="min-w-0 truncate hover:text-foreground hover:underline"
    >
      {scorerName}
    </Link>
  );
}
