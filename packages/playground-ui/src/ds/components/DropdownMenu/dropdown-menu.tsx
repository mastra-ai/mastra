import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import type { MenuPopupProps, MenuPositionerProps } from '@base-ui/react/menu';
import * as React from 'react';
import { KeyLabel } from '@/ds/components/Kbd/key-label';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { FLOATING_POSITION_METHOD } from '@/ds/primitives/floating';
import {
  MENU_SIDE_OFFSET,
  menuEmptyClass,
  menuItemCheckClass,
  menuItemClass,
  menuItemDestructiveClass,
  menuItemHintClass,
  menuItemInsetClass,
  menuItemTrailingIconClass,
  menuLabelClass,
  menuLabelInsetClass,
  menuPopupClass,
  menuPositionerClass,
  menuSearchClasses,
  menuSeparatorClass,
  menuShortcutClass,
} from '@/ds/primitives/menu-item';
import { menuScrollPopupClass, MenuScrollArea } from '@/ds/primitives/menu-scroll-area';
import { passwordManagerOptOutProps } from '@/ds/primitives/password-manager-autofill';
import { usePortalContainer } from '@/ds/primitives/portal-container';
import { resolveTriggerRender } from '@/ds/primitives/trigger-button';
import type { TriggerButtonProps } from '@/ds/primitives/trigger-button';
import { cn } from '@/lib/utils';

const DropdownMenuRoot = MenuPrimitive.Root;

const DropdownMenuGroup = MenuPrimitive.Group;

const DropdownMenuPortal = MenuPrimitive.Portal;

const DropdownMenuSub = MenuPrimitive.SubmenuRoot;

const DropdownMenuRadioGroup = MenuPrimitive.RadioGroup;

export type DropdownMenuTriggerProps = Omit<MenuPrimitive.Trigger.Props, 'className'> & TriggerButtonProps;

/**
 * The button that opens the menu. Renders a design-system `<Button>` by
 * default, so it takes Button's `variant` / `size` / `tooltip`. Pass `render`
 * to project the behavior onto your own element (then the look is yours).
 */
const DropdownMenuTrigger = React.forwardRef<HTMLButtonElement, DropdownMenuTriggerProps>(
  ({ className, asChild, render, children, variant, size, tooltip, grip, ...props }, ref) => {
    const resolved = resolveTriggerRender({ render, asChild, children, variant, size, tooltip, grip, className });

    return (
      <MenuPrimitive.Trigger ref={ref} className={resolved.className} render={resolved.render} {...props}>
        {resolved.children}
      </MenuPrimitive.Trigger>
    );
  },
);
DropdownMenuTrigger.displayName = 'DropdownMenuTrigger';

type DropdownMenuSubTriggerProps = MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean;
  hint?: React.ReactNode;
  /** Takes the chevron's place, for a submenu that isn't a row's next step, such as the actions of the row beside it. */
  indicator?: React.ReactNode;
};

const DropdownMenuSubTrigger = React.forwardRef<HTMLDivElement, DropdownMenuSubTriggerProps>(
  ({ className, inset, hint, indicator, children, ...props }, ref) => (
    <MenuPrimitive.SubmenuTrigger
      ref={ref}
      className={cn(menuItemClass, inset && menuItemInsetClass, className)}
      {...props}
    >
      {children}
      {hint != null && (
        <span data-slot="dropdown-menu-sub-trigger-hint" className={menuItemHintClass}>
          {hint}
        </span>
      )}
      <span className={cn(menuItemTrailingIconClass, hint != null && 'ml-0')}>
        {indicator ?? <IconChevronDownMedium className="-rotate-90" />}
      </span>
    </MenuPrimitive.SubmenuTrigger>
  ),
);
DropdownMenuSubTrigger.displayName = 'DropdownMenuSubTrigger';

type DropdownMenuContentPositionerProps = Omit<MenuPositionerProps, keyof MenuPopupProps>;

type DropdownMenuSubContentProps = MenuPopupProps &
  DropdownMenuContentPositionerProps & {
    /** Fixed content above the scrolling options, such as a search field. */
    header?: React.ReactNode;
  };

const DropdownMenuSubContent = React.forwardRef<HTMLDivElement, DropdownMenuSubContentProps>(
  (
    {
      className,
      align = 'start',
      alignOffset = -4,
      side = 'right',
      sideOffset = MENU_SIDE_OFFSET,
      anchor,
      positionMethod = FLOATING_POSITION_METHOD,
      collisionBoundary,
      collisionPadding,
      sticky,
      arrowPadding,
      disableAnchorTracking,
      collisionAvoidance,
      header,
      children,
      ...props
    },
    ref,
  ) => {
    // Default to the nearest SideDialog/Drawer popup so the submenu stays
    // interactive inside a modal drawer.
    const resolvedContainer = usePortalContainer();
    const positionerProps: DropdownMenuContentPositionerProps = {
      align,
      alignOffset,
      side,
      sideOffset,
      anchor,
      positionMethod,
      collisionBoundary,
      collisionPadding,
      sticky,
      arrowPadding,
      disableAnchorTracking,
      collisionAvoidance,
    };

    return (
      <MenuPrimitive.Portal container={resolvedContainer}>
        <MenuPrimitive.Positioner className={menuPositionerClass} {...positionerProps}>
          <MenuPrimitive.Popup
            ref={ref}
            data-slot="dropdown-menu-sub-content"
            className={cn(menuPopupClass, menuScrollPopupClass, className)}
            {...props}
          >
            {header && <div className="shrink-0">{header}</div>}
            <MenuScrollArea>{children}</MenuScrollArea>
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    );
  },
);
DropdownMenuSubContent.displayName = 'DropdownMenuSubContent';

type DropdownMenuContentProps = MenuPopupProps &
  DropdownMenuContentPositionerProps & {
    container?: HTMLElement;
    size?: 'default' | 'sm';
    /** Fixed content above the scrolling options, such as a search field. */
    header?: React.ReactNode;
  };

const DropdownMenuContent = React.forwardRef<HTMLDivElement, DropdownMenuContentProps>(
  (
    {
      className,
      container,
      size = 'default',
      align = 'start',
      alignOffset = 0,
      side = 'bottom',
      sideOffset = MENU_SIDE_OFFSET,
      anchor,
      positionMethod = FLOATING_POSITION_METHOD,
      collisionBoundary,
      collisionPadding,
      sticky,
      arrowPadding,
      disableAnchorTracking,
      collisionAvoidance,
      header,
      children,
      ...props
    },
    ref,
  ) => {
    // Default to the nearest SideDialog/Drawer popup so the menu stays
    // interactive inside a modal drawer; an explicit `container` still wins.
    const resolvedContainer = usePortalContainer(container);
    const positionerProps: DropdownMenuContentPositionerProps = {
      align,
      alignOffset,
      side,
      sideOffset,
      anchor,
      positionMethod,
      collisionBoundary,
      collisionPadding,
      sticky,
      arrowPadding,
      disableAnchorTracking,
      collisionAvoidance,
    };

    return (
      <MenuPrimitive.Portal container={resolvedContainer}>
        <MenuPrimitive.Positioner className={menuPositionerClass} {...positionerProps}>
          <MenuPrimitive.Popup
            ref={ref}
            data-slot="dropdown-menu-content"
            className={cn(
              menuPopupClass,
              menuScrollPopupClass,
              size === 'sm' && 'rounded-md scrollbar-inset-md',
              className,
            )}
            {...props}
          >
            {header && <div className="shrink-0">{header}</div>}
            <MenuScrollArea size={size}>{children}</MenuScrollArea>
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    );
  },
);
DropdownMenuContent.displayName = 'DropdownMenuContent';

type DropdownMenuMultilineProps = {
  /**
   * The item carries a second line (a name over its description). Its leading icon and check sit on the
   * first line instead of centring on the whole block.
   */
  multiline?: boolean;
};

// The first line is 4px taller than an icon: half of that centres the icon and the check on it.
const menuItemMultilineClass = 'items-start [&>:is(svg,[data-slot=menu-item-check])]:mt-0.5';

type DropdownMenuItemProps = MenuPrimitive.Item.Props &
  DropdownMenuMultilineProps & {
    inset?: boolean;
    variant?: 'default' | 'destructive';
    size?: 'default' | 'sm';
    /** Alias for `onClick`, kept for compatibility with the previous Radix API. */
    onSelect?: MenuPrimitive.Item.Props['onClick'];
  };

const DropdownMenuItem = React.forwardRef<HTMLDivElement, DropdownMenuItemProps>(
  ({ className, inset, multiline, variant = 'default', size = 'default', onSelect, onClick, ...props }, ref) => (
    <MenuPrimitive.Item
      ref={ref}
      data-inset={inset ? '' : undefined}
      data-variant={variant}
      onClick={event => {
        onClick?.(event);
        onSelect?.(event);
      }}
      className={cn(
        variant === 'destructive' ? menuItemDestructiveClass : menuItemClass,
        size === 'sm' && 'h-control-sm gap-2 rounded-sm py-1 text-caption leading-none',
        inset && menuItemInsetClass,
        multiline && menuItemMultilineClass,
        className,
      )}
      {...props}
    />
  ),
);
DropdownMenuItem.displayName = 'DropdownMenuItem';

/** A menu row that navigates. Pass `render` to route it through your framework's link. */
const DropdownMenuLinkItem = React.forwardRef<HTMLAnchorElement, MenuPrimitive.LinkItem.Props>(
  ({ className, ...props }, ref) => (
    <MenuPrimitive.LinkItem ref={ref} className={cn(menuItemClass, className)} {...props} />
  ),
);
DropdownMenuLinkItem.displayName = 'DropdownMenuLinkItem';

const DropdownMenuCheckboxItem = React.forwardRef<
  HTMLDivElement,
  MenuPrimitive.CheckboxItem.Props & DropdownMenuMultilineProps
>(({ className, children, checked, multiline, ...props }, ref) => (
  <MenuPrimitive.CheckboxItem
    ref={ref}
    className={cn(menuItemClass, multiline && menuItemMultilineClass, className)}
    checked={checked}
    {...props}
  >
    {children}
    <MenuPrimitive.CheckboxItemIndicator data-slot="menu-item-check" className={menuItemCheckClass}>
      <IconCheckmark2Medium />
    </MenuPrimitive.CheckboxItemIndicator>
  </MenuPrimitive.CheckboxItem>
));
DropdownMenuCheckboxItem.displayName = 'DropdownMenuCheckboxItem';

const DropdownMenuRadioItem = React.forwardRef<
  HTMLDivElement,
  MenuPrimitive.RadioItem.Props & DropdownMenuMultilineProps
>(({ className, children, multiline, ...props }, ref) => (
  <MenuPrimitive.RadioItem
    ref={ref}
    className={cn(menuItemClass, multiline && menuItemMultilineClass, className)}
    {...props}
  >
    {children}
    <MenuPrimitive.RadioItemIndicator data-slot="menu-item-check" className={menuItemCheckClass}>
      <IconCheckmark2Medium />
    </MenuPrimitive.RadioItemIndicator>
  </MenuPrimitive.RadioItem>
));
DropdownMenuRadioItem.displayName = 'DropdownMenuRadioItem';

type DropdownMenuLabelProps = React.HTMLAttributes<HTMLDivElement> & {
  inset?: boolean;
};

const DropdownMenuLabel = React.forwardRef<HTMLDivElement, DropdownMenuLabelProps>(
  ({ className, inset, ...props }, ref) => (
    <div ref={ref} className={cn(menuLabelClass, inset && menuLabelInsetClass, className)} {...props} />
  ),
);
DropdownMenuLabel.displayName = 'DropdownMenuLabel';

const DropdownMenuSeparator = React.forwardRef<HTMLDivElement, MenuPrimitive.Separator.Props>(
  ({ className, ...props }, ref) => (
    <MenuPrimitive.Separator ref={ref} className={cn(menuSeparatorClass, className)} {...props} />
  ),
);
DropdownMenuSeparator.displayName = 'DropdownMenuSeparator';

const DropdownMenuShortcut = ({ className, children, ...props }: React.HTMLAttributes<HTMLSpanElement>) => {
  return (
    <span className={cn(menuShortcutClass, className)} {...props}>
      <KeyLabel>{children}</KeyLabel>
    </span>
  );
};
DropdownMenuShortcut.displayName = 'DropdownMenuShortcut';

export type DropdownMenuRadioOption<V extends string> = { value: V; label: string; icon?: React.ReactNode };

type DropdownMenuRadioOptionsProps<V extends string> = {
  options: readonly DropdownMenuRadioOption<V>[];
  value: V;
  onValueChange: (value: V) => void;
  /** Closes the menu once an option is picked, for a menu that holds only this choice. Default `false`. */
  closeOnSelect?: boolean;
};

function DropdownMenuRadioOptions<V extends string>({
  options,
  value,
  onValueChange,
  closeOnSelect = false,
}: DropdownMenuRadioOptionsProps<V>) {
  return (
    <DropdownMenuRadioGroup
      value={value}
      onValueChange={(next: unknown) => {
        const picked = options.find(option => option.value === next);
        if (picked) onValueChange(picked.value);
      }}
    >
      {options.map(option => (
        <DropdownMenuRadioItem key={option.value} value={option.value} closeOnClick={closeOnSelect}>
          {option.icon}
          <span>{option.label}</span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}

export type DropdownMenuRadioSubProps<V extends string> = DropdownMenuRadioOptionsProps<V> & {
  label: string;
  icon?: React.ReactNode;
};

function DropdownMenuRadioSub<V extends string>({
  label,
  icon,
  options,
  value,
  onValueChange,
  closeOnSelect,
}: DropdownMenuRadioSubProps<V>) {
  const selected = options.find(option => option.value === value);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger hint={selected?.label}>
        {icon}
        <span>{label}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuRadioOptions
          options={options}
          value={value}
          onValueChange={onValueChange}
          closeOnSelect={closeOnSelect}
        />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

type DropdownMenuSearchProps = Omit<React.ComponentPropsWithoutRef<'input'>, 'type' | 'className'>;

/**
 * A search field for a menu's `header`: a magnifier and the input, on the options' grid, above a divider. Name it
 * with `aria-label` ("Search labels"). What's typed stays in the field, ArrowDown moves to the first option, and
 * Escape and Tab still close or leave the menu. Password managers leave it alone.
 */
const DropdownMenuSearch = React.forwardRef<HTMLInputElement, DropdownMenuSearchProps>(
  ({ onKeyDown, ...props }, ref) => (
    <div className={menuSearchClasses.header}>
      <IconMagnifyingGlass className={menuSearchClasses.icon} aria-hidden />
      <input
        ref={ref}
        type="text"
        className={menuSearchClasses.input}
        {...passwordManagerOptOutProps}
        {...props}
        onKeyDown={event => {
          onKeyDown?.(event);
          if (event.defaultPrevented || event.key === 'Escape' || event.key === 'Tab') return;
          // The menu would read the letters as typeahead and the arrows as moves between its options.
          event.stopPropagation();
          if (event.key !== 'ArrowDown') return;
          event.preventDefault();
          event.currentTarget.closest('[role=menu]')?.querySelector<HTMLElement>('[role^=menuitem]')?.focus();
        }}
      />
    </div>
  ),
);
DropdownMenuSearch.displayName = 'DropdownMenuSearch';

/** What a menu shows in place of its options when none match ("No matches"). */
function DropdownMenuEmpty({ children }: { children: React.ReactNode }) {
  return <div className={menuEmptyClass}>{children}</div>;
}

function DropdownMenu({
  open,
  defaultOpen,
  onOpenChange,
  onOpenChangeComplete,
  children,
  modal,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: MenuPrimitive.Root.Props['onOpenChange'];
  /** After the menu has opened or closed, its animation done. */
  onOpenChangeComplete?: MenuPrimitive.Root.Props['onOpenChangeComplete'];
  children: React.ReactNode;
  modal?: boolean;
}) {
  return (
    <DropdownMenuRoot
      modal={modal}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      {children}
    </DropdownMenuRoot>
  );
}

DropdownMenu.Trigger = DropdownMenuTrigger;
DropdownMenu.Content = DropdownMenuContent;
DropdownMenu.Group = DropdownMenuGroup;
DropdownMenu.Portal = DropdownMenuPortal;
DropdownMenu.Item = DropdownMenuItem;
DropdownMenu.LinkItem = DropdownMenuLinkItem;
DropdownMenu.CheckboxItem = DropdownMenuCheckboxItem;
DropdownMenu.RadioItem = DropdownMenuRadioItem;
DropdownMenu.Label = DropdownMenuLabel;
DropdownMenu.Separator = DropdownMenuSeparator;
DropdownMenu.Shortcut = DropdownMenuShortcut;
DropdownMenu.Sub = DropdownMenuSub;
DropdownMenu.SubContent = DropdownMenuSubContent;
DropdownMenu.SubTrigger = DropdownMenuSubTrigger;
DropdownMenu.RadioGroup = DropdownMenuRadioGroup;
DropdownMenu.RadioOptions = DropdownMenuRadioOptions;
DropdownMenu.RadioSub = DropdownMenuRadioSub;
DropdownMenu.Search = DropdownMenuSearch;
DropdownMenu.Empty = DropdownMenuEmpty;

export { DropdownMenu };
