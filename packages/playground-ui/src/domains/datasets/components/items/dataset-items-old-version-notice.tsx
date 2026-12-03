import { Txt } from '@/ds/components/Txt';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';

export interface DatasetItemsOldVersionNoticeProps {
  /** The older version the items belong to. */
  version: number;
  onReturnToLatest: () => void;
}

/** Says the items belong to an older version, with a way back to the latest. */
export function DatasetItemsOldVersionNotice({ version, onReturnToLatest }: DatasetItemsOldVersionNoticeProps) {
  return (
    <div className="flex min-w-0 items-center gap-3 text-warning-foreground">
      <Txt as="span" variant="caption" className="truncate">
        You are seeing v{version}, which is an older version of the dataset
      </Txt>
      <button
        type="button"
        onClick={onReturnToLatest}
        className={cn(quietTextHover, controlStateColorTransition, 'shrink-0 underline underline-offset-2')}
      >
        <Txt as="span" variant="caption" className="block">
          Return to latest
        </Txt>
      </button>
    </div>
  );
}
