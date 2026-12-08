import type { ComponentProps, ReactNode } from 'react';
import { itemLinesGap, listItemsGap } from '@/ds/primitives/stack';
import { cn } from '@/lib/utils';

export type ItemProps = Omit<ComponentProps<'div'>, 'title'> & {
  /** An `ItemIcon`, an `Avatar size="md"` or a small illustration. */
  media?: ReactNode;
  title: ReactNode;
  /** One line under the title: an email, what a run did, when a plan renews. */
  description?: ReactNode;
  /** On the right: the item's status, a time, or its own actions. */
  children?: ReactNode;
};

/**
 * One thing in a card or a list (a member, a run, a plan): a name over its note, with media on the left and the
 * item's status or actions on the right. The name and its note sit 2px apart, as the lines of one item do
 * everywhere. In a settings card, use `SettingsItem`.
 *
 * @example
 * <Item media={<Avatar size="md">…</Avatar>} title="Ada Park" description="ada@acme.dev">
 *   <Button size="sm" variant="ghost">Remove</Button>
 * </Item>
 */
export function Item({ media, title, description, children, className, ...props }: ItemProps) {
  return (
    <div data-slot="item" className={cn('flex min-w-0 items-center gap-3', className)} {...props}>
      {media}
      <div className={cn('flex min-w-0 flex-1 flex-col', itemLinesGap)}>
        {/* A string title truncates, so it also goes in the hover title to stay readable in full. */}
        <div className="truncate text-label text-foreground" title={typeof title === 'string' ? title : undefined}>
          {title}
        </div>
        {description != null && <div className="truncate text-caption text-muted-foreground">{description}</div>}
      </div>
      {children != null && <div className="flex shrink-0 items-center gap-2 text-caption">{children}</div>}
    </div>
  );
}

/** The square on the left of an `Item` holding an icon. As large as an `Avatar size="md"`, so text lines up. */
export function ItemIcon({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="item-icon"
      className={cn(
        'flex size-avatar-md shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&>svg]:size-icon-md',
        className,
      )}
      {...props}
    />
  );
}

/** Items one under the other, 12px apart like the rows of any list. */
export function ItemGroup({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="item-group" className={cn('flex min-w-0 flex-col', listItemsGap, className)} {...props} />;
}
