import { Skeleton } from '../../../ds/components/Skeleton';

import { BadgeWrapper } from './badge-wrapper';

export const LoadingBadge = () => {
  return (
    <BadgeWrapper
      icon={<Skeleton className="size-icon-sm rounded-full" />}
      title={<Skeleton className="ml-2 h-2 w-12" />}
      collapsible={false}
    />
  );
};
