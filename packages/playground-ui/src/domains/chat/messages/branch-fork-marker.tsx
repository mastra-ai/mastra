import type { BranchForkMarkerData } from './build-branch-fork-markers';

import { Txt } from '@/ds/components/Txt';
import { IconFork } from '@/ds/icons/central/IconFork';
import { textStyle } from '@/ds/primitives/text';
import { useLinkComponent } from '@/lib/framework';
import { cn } from '@/lib/utils';

export const BranchForkMarker = ({ marker, agentId }: { marker: BranchForkMarkerData; agentId: string }) => {
  const { Link, paths } = useLinkComponent();
  const targetTitle = marker.targetTitle ?? marker.targetThreadId;
  const label = marker.kind === 'origin' ? `Branched from ${targetTitle}` : `Branch ${targetTitle} forked here`;
  const linkLabel = marker.kind === 'origin' ? 'View parent' : 'View branch';

  return (
    <div className="flex items-center gap-2 py-1" data-testid={`branch-marker-${marker.kind}`}>
      <div className="h-px flex-1 bg-border" aria-hidden />
      <IconFork aria-hidden tone="muted" className="size-icon-xs shrink-0" />
      <Txt as="span" variant="meta" tone="muted" truncate className="max-w-96 min-w-0" title={label}>
        {label}
      </Txt>
      <Link
        href={paths.agentThreadLink(agentId, marker.targetThreadId)}
        className={cn(textStyle({ variant: 'meta', quiet: 'self' }), 'shrink-0 underline')}
      >
        {linkLabel}
      </Link>
      <div className="h-px flex-1 bg-border" aria-hidden />
    </div>
  );
};
