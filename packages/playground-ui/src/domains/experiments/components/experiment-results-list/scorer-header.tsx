import { DataList } from '@/ds/components/DataList';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';
import { useLinkComponent } from '@/lib/framework';

/** A scorer column's header: links to the scorer page. */
export function ScorerHeader({ scorerId, scorerName }: { scorerId: string; scorerName: string }) {
  const { Link, paths } = useLinkComponent();
  return (
    <DataList.TopCell>
      <Link
        href={paths.scorerLink(scorerId)}
        className="flex min-w-0 items-center gap-1.5 hover:underline [&>svg]:size-icon-sm [&>svg]:shrink-0"
      >
        <ScorersIcon />
        <span className="min-w-0 truncate">{scorerName}</span>
      </Link>
    </DataList.TopCell>
  );
}
