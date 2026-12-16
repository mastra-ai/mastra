import { Command as CommandPrimitive, useCommandState } from 'cmdk';
import * as React from 'react';

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/ds/components/Dialog';
import type { DialogSize } from '@/ds/components/Dialog';
import { Kbd } from '@/ds/components/Kbd';
import { KeyLabel } from '@/ds/components/Kbd/key-label';
import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';
import type { ScrollAreaMask } from '@/ds/components/ScrollArea';
import { Txt } from '@/ds/components/Txt';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { controlIconState } from '@/ds/primitives/control-icon';
import { passwordManagerOptOutProps } from '@/ds/primitives/password-manager-autofill';
import { heightTransition, transitions } from '@/ds/primitives/transitions';
import { mergeRefs } from '@/lib/merge-refs';
import { scoreSearch } from '@/lib/search/search-score';
import { cn } from '@/lib/utils';

type CommandState = Parameters<Parameters<typeof useCommandState>[0]>[0];

/** The search and the rows it shows, as one string: it changes exactly when the shown rows change. */
const shownRows = (state: CommandState) => {
  if (!state.search) return '';
  const shown: string[] = [];
  for (const [id, score] of state.filtered.items) if (score > 0) shown.push(id);
  return `${state.search}\n${shown.join(',')}`;
};

/** Whether cmdk filters and ranks this list, rather than its host. */
const CommandRankedContext = React.createContext(true);

/** The rows a user can select, in the order the list shows them. */
const SELECTABLE_ROWS = '[cmdk-list] [cmdk-item]:not([aria-disabled="true"]):not([aria-hidden="true"])';

/**
 * cmdk ranks rows by moving the ones on the page, in the same pass that decides which rows show. A row
 * coming back into view (typing `shipy`, then deleting the `y`) mounts after that pass, at its source
 * position, so it can sit above a better match. A hidden row remounts whenever the shown rows change;
 * registering a row makes cmdk rank again, now with every shown row on the page. Once it has, the best
 * match becomes the selected row, unless the search is unchanged and the user's row is still shown.
 */
const CommandRankSync = ({
  rowsRoot,
  onSelect,
}: {
  rowsRoot: React.RefObject<HTMLDivElement | null>;
  onSelect: (value: string) => void;
}) => {
  const search = useCommandState(state => state.search);
  const selected = useCommandState(state => state.value);
  const shown = useCommandState(shownRows);
  // The search the best match was last selected for: rows arriving later under it keep the user's row.
  const rankedSearch = React.useRef<string | undefined>(undefined);

  const selectBestMatch = React.useEffectEvent(() => {
    const previous = rankedSearch.current;
    rankedSearch.current = search;
    const rows = rowsRoot.current?.querySelectorAll<HTMLElement>(SELECTABLE_ROWS) ?? [];
    const values = Array.from(rows, row => row.getAttribute('data-value'));
    if (search === previous && values.includes(selected)) return;

    const best = values[0];
    if (best == null || best === selected) return;
    onSelect(best);
  });

  React.useLayoutEffect(() => {
    if (!shown) {
      rankedSearch.current = undefined;
      return;
    }
    // The hidden row's registration schedules cmdk's ranking in a layout pass React runs before it
    // returns to the browser. A microtask reads that order before any key press can move the selection.
    let active = true;
    queueMicrotask(() => {
      if (active) selectBestMatch();
    });
    return () => {
      active = false;
    };
  }, [shown]);

  if (!shown) return null;
  return <CommandPrimitive.Item key={shown} value="" disabled aria-hidden className="hidden" />;
};

const Command = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive>
>(
  (
    {
      className,
      children,
      value,
      defaultValue,
      onValueChange,
      onKeyDown,
      onPointerMove,
      onPointerDownCapture,
      ...props
    },
    ref,
  ) => {
    // A list its host filters (`shouldFilter={false}`) keeps the host's order; cmdk moves nothing.
    const ranked = props.shouldFilter !== false;
    const rootRef = React.useRef<HTMLDivElement>(null);
    // The selected row, held here unless the host holds it, so a re-rank can select the best match.
    const [ownValue, setOwnValue] = React.useState(defaultValue ?? '');
    const selected = value ?? ownValue;
    const select = (next: string) => {
      setOwnValue(next);
      onValueChange?.(next);
    };

    // cmdk scrolls its selected row into view before a held value comes back to it, so it scrolls the row a key
    // moved away from. Once the value is back, the row the key moved to is scrolled in here, the way cmdk would.
    // Only for keys: a row the pointer hovers or clicks is already under it, so any pointer use drops a pending reveal.
    const revealOnSelect = React.useRef(false);
    React.useLayoutEffect(() => {
      if (!revealOnSelect.current) return;
      revealOnSelect.current = false;
      const row = rootRef.current?.querySelector(`[cmdk-item][data-value="${CSS.escape(selected)}"]`);
      if (!row) return;
      // The first row of a group brings its heading along.
      if (row.parentElement?.firstElementChild === row) {
        row.closest('[cmdk-group]')?.querySelector('[cmdk-group-heading]')?.scrollIntoView({ block: 'nearest' });
      }
      row.scrollIntoView({ block: 'nearest' });
    }, [selected]);

    return (
      <CommandPrimitive
        ref={mergeRefs(ref, rootRef)}
        className={cn(
          'flex size-full flex-col overflow-hidden rounded-xl bg-card text-muted-foreground in-data-[slot=dialog-content]:bg-transparent',
          className,
        )}
        filter={scoreSearch}
        value={selected}
        onValueChange={select}
        onKeyDown={(event: React.KeyboardEvent<HTMLDivElement>) => {
          revealOnSelect.current = true;
          onKeyDown?.(event);
        }}
        onPointerMove={(event: React.PointerEvent<HTMLDivElement>) => {
          revealOnSelect.current = false;
          onPointerMove?.(event);
        }}
        onPointerDownCapture={(event: React.PointerEvent<HTMLDivElement>) => {
          revealOnSelect.current = false;
          onPointerDownCapture?.(event);
        }}
        {...props}
      >
        <CommandRankedContext.Provider value={ranked}>{children}</CommandRankedContext.Provider>
        {ranked && <CommandRankSync rowsRoot={rootRef} onSelect={select} />}
      </CommandPrimitive>
    );
  },
);
Command.displayName = CommandPrimitive.displayName;

type CommandDialogVariant = 'default' | 'inset';

const commandDialogContentClasses: Record<CommandDialogVariant, string> = {
  default: 'overflow-hidden py-0',
  inset: 'overflow-hidden sm:top-1/4 sm:translate-y-0 rounded-[calc(var(--radius-xl)+--spacing(1))] p-1',
};

const commandDialogCommandClasses: Record<CommandDialogVariant, string> = {
  default: cn(
    '[&_[data-slot=command-input-wrapper]_svg]:size-icon-lg',
    '**:[[cmdk-input]]:h-12',
    '[&_[cmdk-item]_svg]:size-icon-lg',
  ),
  inset: cn(
    'gap-1',
    '[&_[data-slot=command-input-wrapper]_svg]:size-icon-md',
    '**:[[cmdk-input]]:h-11 **:[[cmdk-input]]:text-label',
    '[&_[cmdk-item]_svg]:size-icon-sm',
    '**:[[cmdk-empty]]:px-4 **:[[cmdk-empty]]:pt-3 **:[[cmdk-empty]]:pb-1 **:[[cmdk-empty]]:text-left **:[[cmdk-empty]]:text-caption',
  ),
};

const commandDialogHeadingCase: Record<CommandDialogVariant, 'upper' | 'sentence'> = {
  default: 'upper',
  inset: 'sentence',
};

const CommandDialogVariantContext = React.createContext<CommandDialogVariant>('default');

const CommandDialogBody = ({
  variant,
  footer,
  children,
}: {
  variant: CommandDialogVariant;
  footer?: React.ReactNode;
  children?: React.ReactNode;
}) => {
  if (variant === 'default') return children;

  return (
    <>
      <div data-slot="command-dialog-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl">
        {children}
      </div>
      {footer && (
        <div data-slot="command-dialog-footer" className="flex items-center justify-between gap-3 pr-1">
          {footer}
        </div>
      )}
    </>
  );
};

type CommandDialogBaseProps = Omit<React.ComponentPropsWithoutRef<typeof Dialog>, 'children'> & {
  children?: React.ReactNode;
  title?: string;
  description?: string;
  size?: DialogSize;
  contentClassName?: string;
  commandClassName?: string;
  commandLabel?: string;
  showOverlay?: boolean;
  overlayClassName?: string;
};

type CommandDialogProps = CommandDialogBaseProps &
  ({ variant?: 'default'; footer?: never } | { variant: 'inset'; footer?: React.ReactNode });

const CommandDialog = ({
  children,
  variant = 'default',
  footer,
  title = 'Command Palette',
  description = 'Search for commands and actions',
  size,
  contentClassName,
  commandClassName,
  commandLabel,
  showOverlay = false,
  overlayClassName,
  ...props
}: CommandDialogProps) => {
  const handleKeyDown = React.useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') return;

    e.stopPropagation();
  }, []);

  return (
    <Dialog {...props}>
      <DialogContent
        size={size}
        showOverlay={showOverlay}
        showCloseButton={variant !== 'inset'}
        overlayClassName={overlayClassName}
        className={cn(commandDialogContentClasses[variant], contentClassName)}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{description}</DialogDescription>
        <Command
          label={commandLabel}
          loop
          onKeyDown={handleKeyDown}
          data-heading-case={commandDialogHeadingCase[variant]}
          className={cn(
            '**:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:text-column **:[[cmdk-group-heading]]:text-muted-foreground',
            '[&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 **:[[cmdk-group]]:px-2',
            '**:[[cmdk-item]]:p-2',
            commandDialogCommandClasses[variant],
            commandClassName,
          )}
        >
          <CommandDialogVariantContext.Provider value={variant}>
            <CommandDialogBody variant={variant} footer={footer}>
              {children}
            </CommandDialogBody>
          </CommandDialogVariantContext.Provider>
        </Command>
      </DialogContent>
    </Dialog>
  );
};

type CommandInputProps = React.ComponentPropsWithoutRef<typeof CommandPrimitive.Input> & {
  rightSlot?: React.ReactNode;
  wrapperClassName?: string;
};

const CommandInput = React.forwardRef<React.ElementRef<typeof CommandPrimitive.Input>, CommandInputProps>(
  ({ className, rightSlot, wrapperClassName, ...props }, ref) => {
    return (
      <div
        data-slot="command-input-wrapper"
        className={cn('flex items-center border-b border-border px-3', transitions.colors, wrapperClassName)}
      >
        <IconMagnifyingGlass className={cn('mr-2 size-icon-md shrink-0 text-muted-foreground', transitions.colors)} />
        {/* cmdk renders autocomplete="off" itself; a command search is never a credential field. */}
        <CommandPrimitive.Input
          ref={ref}
          className={cn(
            'flex h-8 min-w-0 flex-1 rounded-md bg-transparent py-2 text-body-sm zoom-safe-text text-foreground',
            'placeholder:text-placeholder disabled:cursor-not-allowed disabled:opacity-50',
            'outline-none focus:outline-none focus-visible:outline-none',
            transitions.colors,
            className,
          )}
          {...props}
          {...passwordManagerOptOutProps}
        />
        {rightSlot && (
          <div data-slot="command-input-right-slot" className="ml-2 flex shrink-0 items-center text-muted-foreground">
            {rightSlot}
          </div>
        )}
      </div>
    );
  },
);
CommandInput.displayName = CommandPrimitive.Input.displayName;

/** A counter of the times a search went from some text to none, fed each search cmdk's store reports. */
function createSearchClearCounter() {
  let clears = 0;
  let searching = false;
  return (search: string) => {
    if (searching && search === '') clears += 1;
    searching = search !== '';
    return clears;
  };
}

/**
 * How many times the search has been cleared, typed away or reset by a host that controls the input.
 * cmdk does not rank an empty search, so rows a search moved would keep their ranked places; the list
 * keys its rows by this count to remount them, in source order, on each clear. Rows never remount when
 * a search starts: cmdk would sort them before their groups re-register. A list its host filters keeps
 * the host's order, so it never remounts.
 */
function useSearchClears(): number {
  const ranked = React.useContext(CommandRankedContext);
  const [countClears] = React.useState(createSearchClearCounter);
  const clears = useCommandState(state => countClears(state.search));
  return ranked ? clears : 0;
}

type CommandListProps = React.ComponentPropsWithoutRef<typeof CommandPrimitive.List> & {
  /**
   * Pads the rows in from the list's edges, for a list that sits straight on a card or a dialog rather than
   * in a menu that brings its own inset.
   */
  inset?: boolean;
  scrollArea?: boolean;
  scrollAreaClassName?: string;
  scrollAreaViewportClassName?: string;
  /** Popup lists don't fade their edges; a list that sits on a page or in a dialog can ask for it. */
  scrollAreaMask?: ScrollAreaMask;
};

const CommandList = React.forwardRef<React.ElementRef<typeof CommandPrimitive.List>, CommandListProps>(
  (
    {
      className,
      children,
      inset = false,
      scrollArea = false,
      scrollAreaClassName,
      scrollAreaViewportClassName,
      scrollAreaMask = false,
      ...props
    },
    ref,
  ) => {
    const animateHeight = React.useContext(CommandDialogVariantContext) === 'inset';
    const clears = useSearchClears();
    const list = (
      <CommandPrimitive.List
        className={cn(
          'outline-none focus:outline-none focus-visible:outline-none',
          scrollArea ? 'overflow-visible' : 'max-h-dropdown overflow-x-hidden overflow-y-auto',
          inset && 'p-2',
          animateHeight && cn('h-(--cmdk-list-height)', heightTransition),
          className,
        )}
        {...props}
        ref={ref}
      >
        <React.Fragment key={clears}>{children}</React.Fragment>
      </CommandPrimitive.List>
    );

    if (!scrollArea) return list;

    // The list fills Command's `rounded-xl` box, so its scrollbar takes that radius's inset.
    return (
      <ScrollArea className={cn('min-h-0 scrollbar-inset-xl', scrollAreaClassName)} mask={scrollAreaMask}>
        <ScrollAreaViewport className={scrollAreaViewportClassName}>{list}</ScrollAreaViewport>
      </ScrollArea>
    );
  },
);
CommandList.displayName = CommandPrimitive.List.displayName;

const CommandEmpty = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Empty>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Empty>
>((props, ref) => (
  <CommandPrimitive.Empty ref={ref} className="py-6 text-center text-body-sm text-muted-foreground" {...props} />
));
CommandEmpty.displayName = CommandPrimitive.Empty.displayName;

const CommandGroup = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Group>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Group>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.Group
    ref={ref}
    className={cn(
      'overflow-hidden p-1 text-muted-foreground',
      '**:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:pt-1.5 **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:text-muted-foreground',
      '[&_[cmdk-group-heading]]:text-meta [&_[cmdk-group-heading]]:uppercase',
      'in-data-[heading-case=sentence]:**:[[cmdk-group-heading]]:tracking-normal in-data-[heading-case=sentence]:**:[[cmdk-group-heading]]:normal-case',
      className,
    )}
    {...props}
  />
));
CommandGroup.displayName = CommandPrimitive.Group.displayName;

const CommandSeparator = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.Separator ref={ref} className={cn('mx-2 h-px bg-separator', className)} {...props} />
));
CommandSeparator.displayName = CommandPrimitive.Separator.displayName;

const CommandItem = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Item>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.Item
    ref={ref}
    className={cn(
      'relative flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-body-sm text-foreground select-none',
      'outline-none focus:outline-none focus-visible:outline-none',
      // cmdk's selection follows both the pointer and the arrow keys; the row paints it instantly.
      'data-[selected=true]:bg-fill',
      'data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50',
      '[&_svg]:pointer-events-none [&>svg]:size-icon-md [&>svg]:shrink-0',
      controlIconState,
      '[--control-icon-rest:var(--icon)]',
      className,
    )}
    {...props}
  />
));
CommandItem.displayName = CommandPrimitive.Item.displayName;

/** A row's title with a quieter line under it, for rows that need context to tell apart. */
const CommandItemText = ({ title, description }: { title: React.ReactNode; description?: React.ReactNode }) => (
  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
    <span className="truncate">{title}</span>
    {description && (
      <Txt as="span" variant="meta" tone="muted" className="flex min-w-0 items-center truncate">
        {description}
      </Txt>
    )}
  </span>
);
CommandItemText.displayName = 'CommandItemText';

/** The keys that drive a command list, for a `CommandDialog` footer. */
const CommandKeyHints = ({ className }: { className?: string }) => (
  <span className={cn('ml-auto flex items-center gap-1.5', className)}>
    <Kbd size="sm">↑</Kbd>
    <Kbd size="sm">↓</Kbd>
    <Kbd size="sm">↵</Kbd>
    <Kbd size="sm">Esc</Kbd>
  </span>
);
CommandKeyHints.displayName = 'CommandKeyHints';

const CommandShortcut = ({ className, children, ...props }: React.HTMLAttributes<HTMLSpanElement>) => {
  return (
    <Txt
      as="span"
      variant="meta"
      tone="muted"
      className={cn('ml-auto tracking-wider tabular-nums', className)}
      {...props}
    >
      <KeyLabel>{children}</KeyLabel>
    </Txt>
  );
};
CommandShortcut.displayName = 'CommandShortcut';

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandItemText,
  CommandKeyHints,
  CommandSeparator,
  CommandShortcut,
};
