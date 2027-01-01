import type { WorkspaceChange } from '@mastra/client-js';

import { DiffStat } from '@/ds/components/DiffStat';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

type Counts = Pick<WorkspaceChange, 'additions' | 'deletions' | 'binary'>;

export function ChangeCounts({ additions, deletions, binary }: Counts) {
  if (binary) {
    return (
      <Txt as="span" variant="meta" tone="muted" className="shrink-0">
        Binary
      </Txt>
    );
  }
  if (additions === undefined || deletions === undefined) return null;

  return (
    <Txt as="span" variant="meta" font="mono" className="shrink-0">
      <DiffStat additions={additions} deletions={deletions} />
    </Txt>
  );
}

/** The lines a change adds and removes, leaving out the side with none: "+34". */
export function LineCounts({ additions = 0, deletions = 0 }: Omit<Counts, 'binary'>) {
  const sides = [
    ...(additions > 0
      ? [{ text: `+${additions}`, name: pluralize(additions, 'addition'), tone: 'success' as const }]
      : []),
    ...(deletions > 0
      ? [{ text: `−${deletions}`, name: pluralize(deletions, 'deletion'), tone: 'destructive' as const }]
      : []),
  ];
  if (sides.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {sides.map(({ text, tone }) => (
        <Txt key={text} as="span" variant="caption" tone={tone} numeric aria-hidden>
          {text}
        </Txt>
      ))}
      <span className="sr-only">{sides.map(side => side.name).join(' and ')}</span>
    </span>
  );
}
