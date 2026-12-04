import { ListHeading } from './list-heading';
import {
  PACK_CARD_CLASS,
  PACK_FALLBACK_CLASS,
  PACK_HEADER_CLASS,
  PACK_LIST_CLASS,
  PACK_MODEL_ROW_CLASS,
} from './pack-layout';

import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';

function ModelRow() {
  return (
    <div className={PACK_MODEL_ROW_CLASS}>
      <Skeleton className="size-icon-md shrink-0 rounded-sm" />
      <SkeletonText line="text-label" className="w-36" />
    </div>
  );
}

export interface ModelPackListSkeletonProps {
  label: string;
  /**
   * How many packs the list held last time (`useLastKnown`). With none, the list stands in for its empty state: the
   * note, and the picker that starts the first pack unless `readOnly`. Defaults to none, as a new Factory has.
   */
  packs?: number;
  /** The viewer can't change the packs: an empty list is the note alone. */
  readOnly?: boolean;
}

/** The pack list while its data loads, in the shape it had last time: the default pack's card, or the empty note. */
export function ModelPackListSkeleton({ label, packs = 0, readOnly = false }: ModelPackListSkeletonProps) {
  return (
    <div role="status" aria-label={label} className={PACK_LIST_CLASS}>
      <ListHeading label="Model packs" />
      {packs === 0 ? (
        <div aria-hidden className="contents">
          <SkeletonText line="text-caption" className="h-3 w-80 max-w-full" />
          {!readOnly && (
            <div className="flex h-control-sm items-center gap-1.5 px-2">
              <Skeleton className="size-icon-md shrink-0 rounded-sm" />
              <SkeletonText line="text-label" className="w-28" />
            </div>
          )}
        </div>
      ) : (
        <div aria-hidden className={PACK_CARD_CLASS}>
          <div className={PACK_HEADER_CLASS}>
            <SkeletonText line="text-caption px-3 py-1" className="w-14" />
          </div>
          <ModelRow />
          <div className={PACK_FALLBACK_CLASS}>
            <ModelRow />
          </div>
        </div>
      )}
    </div>
  );
}
