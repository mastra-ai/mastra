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

export function ModelPackListSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className={PACK_LIST_CLASS}>
      <ListHeading label="Model packs" />
      <div aria-hidden className={PACK_CARD_CLASS}>
        <div className={PACK_HEADER_CLASS}>
          <SkeletonText line="text-caption px-3 py-1" className="w-14" />
        </div>
        <ModelRow />
        <div className={PACK_FALLBACK_CLASS}>
          <ModelRow />
        </div>
      </div>
    </div>
  );
}
