'use client';

import { useLinkComponent } from '@/lib/framework';

/** Scorer key: links out to the scorer page. */
export function ScorerLabel({ scorerId }: { scorerId: string }) {
  const { Link, paths } = useLinkComponent();
  return (
    <Link
      href={paths.scorerLink(scorerId)}
      aria-label={`Open ${scorerId}`}
      className="min-w-0 truncate hover:text-foreground hover:underline"
    >
      {scorerId}
    </Link>
  );
}
