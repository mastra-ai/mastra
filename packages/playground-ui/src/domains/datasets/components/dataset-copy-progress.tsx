import type { DatasetCopyProgress as Progress } from '../utils/dataset-item-copy';
import { Txt } from '@/ds/components/Txt';

function progressText({ phase, current, total }: Progress) {
  if (phase === 'listing') return `Fetching items: ${current}${total > 0 ? ` / ${total}` : ''}`;
  if (phase === 'creating') return 'Creating dataset...';
  return `Copying items: ${current} / ${total}`;
}

/** Where a copy stands, as the host reports it: a bar and what it is doing. */
export function DatasetCopyProgress({ progress }: { progress: Progress }) {
  const percent = progress.total > 0 ? (progress.current / progress.total) * 100 : 0;
  return (
    <div className="space-y-2">
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
        <div className="h-full bg-success-indicator transition-all duration-200" style={{ width: `${percent}%` }} />
      </div>
      <Txt tone="muted">{progressText(progress)}</Txt>
    </div>
  );
}
