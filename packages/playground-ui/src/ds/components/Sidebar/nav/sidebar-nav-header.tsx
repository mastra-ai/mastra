import type { ComponentPropsWithoutRef } from 'react';
import type { SidebarState } from '../root/sidebar-context';
import { useMaybeSidebarState } from '../root/sidebar-context';
import { foldChevronMotion } from './sidebar-nav-fold';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { focusRing } from '@/ds/primitives/transitions';
import { VisuallyHidden } from '@/ds/primitives/visually-hidden';
import type { LinkComponent } from '@/ds/types/link-component';
import { cn } from '@/lib/utils';

export type SidebarNavHeaderProps = Omit<ComponentPropsWithoutRef<'header'>, 'children'> & {
  children?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  state?: SidebarState;
  href?: string;
  isActive?: boolean;
  LinkComponent?: LinkComponent;
  /**
   * Makes the title a toggle that opens and closes the section's rows, with a chevron after it. Pair with `open` and
   * `controls`, and put the rows in a `Sidebar.NavFold`; the chevron turns with it. A closed section hides its `action`, keeping its room.
   */
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
  /** The id of the `Sidebar.NavFold` the toggle opens and closes. */
  controls?: string;
};

export function SidebarNavHeader({
  children,
  icon,
  action,
  className,
  state: stateProp,
  href,
  isActive,
  LinkComponent: LinkProp,
  onOpenChange,
  open = true,
  controls,
  ...props
}: SidebarNavHeaderProps) {
  const context = useMaybeSidebarState();
  const state = stateProp ?? context?.state ?? 'default';
  const showTitle = state === 'default';
  const Link = LinkProp ?? context?.LinkComponent ?? 'a';

  const toneClassName = isActive ? 'text-foreground' : 'text-muted-foreground';

  return (
    // Collapsed, the title keeps its expanded height, so nothing moves vertically between the two states.
    <div
      className={cn(
        'flex min-w-0 items-center',
        showTitle ? 'mt-3 min-h-7' : 'relative h-4.5',
        // An action's button ends 5px before the rows' text does.
        showTitle && action && 'pr-[calc(var(--sidebar-inside)-5px)]',
        className,
      )}
    >
      {showTitle ? (
        <>
          {icon ? (
            <span
              aria-hidden="true"
              className={cn('flex shrink-0 pl-(--sidebar-inside) [&_svg]:size-icon-md', toneClassName)}
            >
              {icon}
            </span>
          ) : null}
          <header
            {...props}
            className={cn(
              'max-w-full min-w-0 flex-1 truncate text-column',
              icon ? 'pl-2' : 'pl-(--sidebar-inside)',
              toneClassName,
            )}
          >
            {onOpenChange ? (
              <button
                type="button"
                aria-expanded={open}
                aria-controls={controls}
                onClick={() => onOpenChange(!open)}
                className={cn(
                  // The button's padding hangs into the inset, so its title starts where a plain title does.
                  '-ml-1 inline-flex max-w-full items-center gap-1 rounded-md px-1 hover:text-foreground',
                  focusRing,
                )}
              >
                <span className="truncate">{children}</span>
                <DisclosureChevron direction="right" className={cn('size-3.5 text-hint-icon', foldChevronMotion)} />
              </button>
            ) : href ? (
              <Link
                href={href}
                className={cn('block min-w-0 truncate', {
                  'hover:text-foreground': !isActive,
                  'text-foreground': isActive,
                })}
              >
                {children}
              </Link>
            ) : (
              children
            )}
          </header>
          {/* One wrapper either way, so the action keeps its state as the section folds. Closed, the section keeps
              its action's room, so the title doesn't move, but out of sight and reach. */}
          {action ? (
            <span inert={!open} className={cn('contents', !open && 'invisible')}>
              {action}
            </span>
          ) : null}
        </>
      ) : (
        <>
          <VisuallyHidden asChild>
            <header {...props}>{children}</header>
          </VisuallyHidden>
          {/* Centred in the whole space between the two groups: 14px above the title, its 18px, 4px below. */}
          <div
            aria-hidden="true"
            className="absolute inset-x-3 top-[3.5px] h-px bg-border motion-safe:animate-[sidebar-rail-in_calc(var(--resize-dur)*0.6)_ease-out_both]"
          />
          {action && open ? <VisuallyHidden>{action}</VisuallyHidden> : null}
        </>
      )}
    </div>
  );
}
