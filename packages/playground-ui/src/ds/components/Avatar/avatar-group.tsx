import { Children } from 'react';
import type { ComponentProps } from 'react';

import { AvatarSizeContext } from './avatar-size';
import type { AvatarSize } from './avatar-size';
import { cn } from '@/lib/utils';

export type AvatarGroupProps = ComponentProps<'div'> & {
  size?: AvatarSize;
};

// Small avatars get a thinner gap around the avatar on top, so it doesn't
// swallow the avatar behind.
const groupSizeClasses: Record<AvatarSize, string> = {
  xs: '[--avatar-group-size:var(--spacing-avatar-xs)] [--avatar-group-gap:1px] [--avatar-group-edge:0.5px]',
  inline: '[--avatar-group-size:var(--spacing-avatar-inline)] [--avatar-group-gap:1px] [--avatar-group-edge:0.5px]',
  sm: '[--avatar-group-size:var(--spacing-avatar-sm)] [--avatar-group-gap:--spacing(0.5)] [--avatar-group-edge:1px]',
  md: '[--avatar-group-size:var(--spacing-avatar-md)] [--avatar-group-gap:--spacing(0.5)] [--avatar-group-edge:1px]',
  lg: '[--avatar-group-size:var(--spacing-avatar-lg)] [--avatar-group-gap:--spacing(0.5)] [--avatar-group-edge:1px]',
  xl: '[--avatar-group-size:--spacing(16)] [--avatar-group-gap:--spacing(0.5)] [--avatar-group-edge:1px]',
  control:
    '[--avatar-group-size:var(--spacing-control-md)] [--avatar-group-gap:--spacing(0.5)] [--avatar-group-edge:1px]',
};

// Each avatar after the first slides a quarter under the one before it, and the mask cuts that quarter plus the
// gap out of its left side. A photo loses a strip of background; initials or an icon would lose their left side, so a
// fallback centers them in the part that stays visible. An icon wider than that part shrinks to fit, in every avatar
// of the group so they stay the same size.
const overlapClasses = [
  '[--avatar-group-visible:calc(var(--avatar-group-size)*3/4-var(--avatar-group-gap)-var(--avatar-group-edge))]',
  '*:not-first:ml-[calc(var(--avatar-group-size)/-4)]',
  '*:not-first:[mask-image:radial-gradient(circle_at_calc(var(--avatar-group-size)*-0.25)_50%,transparent_calc(var(--avatar-group-size)/2+var(--avatar-group-gap)),black_calc(var(--avatar-group-size)/2+var(--avatar-group-gap)+var(--avatar-group-edge)))]',
  '*:not-first:**:data-[slot=avatar-fallback]:pl-[calc(var(--avatar-group-size)-var(--avatar-group-visible))]',
  '**:data-[slot=avatar-fallback]:[&>:is(svg,img)]:max-w-(--avatar-group-visible)',
  '**:data-[slot=avatar-fallback]:[&>:is(svg,img)]:max-h-(--avatar-group-visible)',
];

export function AvatarGroup({ size = 'sm', className, children, ...props }: AvatarGroupProps) {
  const items = Children.toArray(children);

  return (
    <AvatarSizeContext.Provider value={size}>
      <div
        {...props}
        data-slot="avatar-group"
        className={cn('flex items-center', groupSizeClasses[size], overlapClasses, className)}
      >
        {items.map((item, index) => (
          <div key={index} data-slot="avatar-group-item" className="flex" style={{ zIndex: items.length - index }}>
            {item}
          </div>
        ))}
      </div>
    </AvatarSizeContext.Provider>
  );
}
