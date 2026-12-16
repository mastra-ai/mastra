import { useId } from 'react';
import type { ComponentType } from 'react';

import { StarterBugArt } from './art/starter-bug-art';
import { StarterDecideArt } from './art/starter-decide-art';
import { StarterFeedbackArt } from './art/starter-feedback-art';
import { StarterReviewArt } from './art/starter-review-art';
import { StarterStaleArt } from './art/starter-stale-art';
import { StarterSweepArt } from './art/starter-sweep-art';
import { StarterTriageArt } from './art/starter-triage-art';
import { StarterUnblockArt } from './art/starter-unblock-art';
import type { StarterKind } from './starter-prompts';
import './starter-card.css';

const ART: Record<StarterKind, ComponentType<{ id: string }>> = {
  bug: StarterBugArt,
  decide: StarterDecideArt,
  feedback: StarterFeedbackArt,
  review: StarterReviewArt,
  stale: StarterStaleArt,
  sweep: StarterSweepArt,
  triage: StarterTriageArt,
  unblock: StarterUnblockArt,
};

export function StarterArt({ kind }: { kind: StarterKind }) {
  const id = useId();
  const Art = ART[kind];
  return (
    <svg
      viewBox="0 0 120 120"
      fill="none"
      aria-hidden
      className="starter-art pointer-events-none absolute top-1.5 right-1.5 line-art size-20 text-muted-foreground opacity-60 [--color-background:var(--color-card)] max-sm:hidden dark:[--color-background:var(--color-muted)]"
    >
      <Art id={id} />
    </svg>
  );
}
