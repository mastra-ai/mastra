// Composable Combobox parts: shadcn's structure and names (https://ui.shadcn.com/docs/components/combobox),
// built on Base UI like theirs, styled with our design system. The root is `ComboboxRoot` because
// `Combobox` is the options-driven component in combobox.tsx.
import { Combobox as BaseCombobox } from '@base-ui/react/combobox';
import { useDirection } from '@base-ui/react/direction-provider';
import * as React from 'react';
import { comboboxItemClass, comboboxStyles, comboboxTriggerClass } from './combobox-styles';
import type { ComboboxVariant } from './combobox-styles';
import { ButtonChevron, ButtonIcon, isIconButtonSize } from '@/ds/components/Button/Button';
import type { ButtonSize, TextButtonSize } from '@/ds/components/Button/Button';
import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { FLOATING_POSITION_METHOD } from '@/ds/primitives/floating';
import { menuLabelClass, menuSeparatorClass } from '@/ds/primitives/menu-item';
import { passwordManagerOptOutProps } from '@/ds/primitives/password-manager-autofill';
import { usePopupAnchor } from '@/ds/primitives/popup-anchor';
import { usePortalContainer } from '@/ds/primitives/portal-container';
import type { PortalContainer } from '@/ds/primitives/portal-container';
import { scoreSearch } from '@/lib/search';
import { cn } from '@/lib/utils';

/**
 * Root. Same props as Base UI's `Combobox.Root` (`items`, `value`, `onValueChange`, `multiple`,
 * `autoHighlight`, `filter`, ...). Pick one of three shapes:
 * - Search in the field: `ComboboxInput` + `ComboboxContent`.
 * - Multiple, chips in the field: `ComboboxChips` (chips + `ComboboxChipsInput`) + `ComboboxContent`.
 * - Compact trigger, search in the popup: `ComboboxTrigger` + `ComboboxContent` starting with
 *   `ComboboxSearch`. For small triggers (an icon, a ghost button in a toolbar).
 */
function ComboboxRoot<Value, Multiple extends boolean | undefined = false>(
  props: BaseCombobox.Root.Props<Value, Multiple>,
) {
  return <BaseCombobox.Root {...props} filter={props.filter === undefined ? matchesSearch : props.filter} />;
}

/** The default filter: every typed word must appear in the item's label, in any order (`goog ana` finds Google Analytics). */
function matchesSearch<Item>(item: Item, query: string, itemToString?: (item: Item) => string) {
  return scoreSearch(itemToString ? itemToString(item) : itemLabel(item), query) > 0;
}

/** An item's label as Base UI reads it when no `itemToStringLabel` is given. */
function itemLabel(item: unknown): string {
  if (item && typeof item === 'object') {
    if ('label' in item && item.label != null) return String(item.label);
    if ('value' in item) return String(item.value);
  }
  return String(item ?? '');
}

/**
 * The field surface: today's trigger look, focus shown while the input inside has focus. The
 * chevron ends every field, at the same padding as today's Combobox trigger.
 */
const fieldClass = (size: TextButtonSize = 'md') =>
  cn(
    comboboxTriggerClass({ variant: 'default', size }),
    'w-full max-w-none cursor-text gap-2 focus-within:[--surface-rim:var(--field-rim-focus)]',
    // Disabled like other form elements (muted text, not-allowed cursor), keyed off the input.
    'has-[input:disabled]:cursor-not-allowed has-[input:disabled]:bg-field-disabled has-[input:disabled]:[&_*]:cursor-not-allowed has-[input:disabled]:[&_*]:text-muted-foreground',
    // The input inside carries `aria-invalid`; the field shows it like other invalid fields.
    'has-[[aria-invalid=true]]:[--field-rim-focus:var(--destructive-indicator)] has-[[aria-invalid=true]]:[--field-rim:var(--destructive-indicator)]',
  );

/**
 * Text starts 0.9em in (the Button recipe's padding, shared with Select and today's Combobox).
 * The chevron is a 22px circle; its arrow's ink sits 6.33px inside the circle's edge (3px circle
 * inset + 3.33px icon inset), so the end padding puts that ink 0.9em from the end, like the text.
 */
const fieldPx = '0.9em';

/** Inline so it wins over the Button recipe's `px` (same layer, later in the sheet). */
const fieldStyle: React.CSSProperties = {
  paddingInlineStart: fieldPx,
  paddingInlineEnd: `calc(${fieldPx} - 6.33px)`,
};

/**
 * Chips sit `--chips-inset` (4px) from the field's edge on top, bottom and left: 3px visible inside the 1px rim,
 * the same 3px as the gap between chips, which reads the same property. A chip is the field height minus that
 * padding (22px).
 */
const chipsFieldStyle = {
  '--chips-inset': '4px',
  // Longhands only: a `padding` shorthand here would also reset the chevron's end padding.
  paddingBlock: 'var(--chips-inset)',
  paddingInlineStart: 'var(--chips-inset)',
  paddingInlineEnd: fieldStyle.paddingInlineEnd,
} as React.CSSProperties;

// `w-0` + `flex-1`: an input's default width (about 20 characters) would otherwise set the field's
// minimum width, so it couldn't shrink into a narrow column.
const inputClass =
  'h-full w-0 min-w-0 flex-1 bg-transparent text-foreground outline-none zoom-safe-text placeholder:text-muted-foreground';

/** Caret at the end of the value instead of selecting it, the way a text field behaves. */
function moveCaretToEnd(event: React.FocusEvent<HTMLInputElement>) {
  const input = event.currentTarget;
  // Deferred one frame so it runs after the click places the caret; clicking the label lands here too.
  requestAnimationFrame(() => input.setSelectionRange(input.value.length, input.value.length));
}

/**
 * The selected value, for a compact `ComboboxTrigger` or a custom display. `children` can be a
 * function of the value; `placeholder` shows while nothing is selected.
 */
function ComboboxValue(props: BaseCombobox.Value.Props) {
  return <BaseCombobox.Value data-slot="combobox-value" {...props} />;
}

/** The round chevron button that ends ComboboxInput and ComboboxChips. */
function ComboboxFieldTrigger() {
  return (
    <BaseCombobox.Trigger
      data-slot="combobox-field-trigger"
      aria-label="Show options"
      // A round button target: the circle fills on hover, the chevron keeps its color.
      className="flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground not-data-disabled:hover:bg-fill"
    >
      {/* Sized like Select's chevron: outside the icon rung, so it keeps Lucide's default stroke
          (1.33px at 16px) instead of the rung's 1px. */}
      <IconChevronDownMedium className="size-icon-md" />
    </BaseCombobox.Trigger>
  );
}

type ComboboxTriggerProps = Omit<BaseCombobox.Trigger.Props, 'className'> & {
  className?: string;
  /** The Button-recipe look, like Select: `default` (field surface), `outline` or `ghost`. */
  variant?: ComboboxVariant;
  /** Icon sizes (`icon-*`) show only `icon` (or the chevron); `children` stay as accessible text. */
  size?: ButtonSize;
  /** Shown before the value, or alone at icon sizes (e.g. a filter icon), replacing the chevron there. */
  icon?: React.ReactNode;
  showChevron?: boolean;
};

/**
 * A compact trigger that opens the list, with the search inside the popup (`ComboboxSearch`). For
 * small triggers such as an icon or a ghost button; a form field uses ComboboxInput instead.
 * `children` is what the trigger shows, usually `<ComboboxValue placeholder="…" />`.
 */
function ComboboxTrigger({
  className,
  children,
  variant = 'default',
  size = 'md',
  icon,
  showChevron = !(icon && isIconButtonSize(size)),
  ...props
}: ComboboxTriggerProps) {
  const iconOnly = isIconButtonSize(size);
  return (
    <BaseCombobox.Trigger
      data-slot="combobox-trigger"
      data-shape={iconOnly ? 'icon' : undefined}
      className={comboboxTriggerClass({ variant, size, className })}
      {...props}
    >
      {isIconButtonSize(size) ? (
        <>
          {icon}
          <span className="sr-only">{children}</span>
        </>
      ) : (
        <>
          {icon && <ButtonIcon size={size}>{icon}</ButtonIcon>}
          <span className="min-w-0 flex-1 truncate text-left">{children}</span>
        </>
      )}
      {showChevron && <ButtonChevron size={size} />}
    </BaseCombobox.Trigger>
  );
}

/** An × that clears the value. ComboboxInput renders it with `showClear`. */
function ComboboxClear({ className, ...props }: BaseCombobox.Clear.Props) {
  return (
    <BaseCombobox.Clear
      data-slot="combobox-clear"
      aria-label="Clear"
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground',
        className,
      )}
      {...props}
    >
      <IconCrossMedium className="size-icon-sm" />
    </BaseCombobox.Clear>
  );
}

type ComboboxInputProps = Omit<BaseCombobox.Input.Props, 'size'> & {
  /** The field height, from the control sizes. `md` by default. */
  size?: TextButtonSize;
  /** Shown before the text, e.g. the selected item's icon. */
  start?: React.ReactNode;
  /** The chevron button at the end. On by default. */
  showTrigger?: boolean;
  /** An × before the chevron that clears the value. */
  showClear?: boolean;
};

/**
 * The field you type in to filter, showing the selected value while it's closed. `children` render
 * inside the field before the chevron (e.g. a muted "4 items" detail). The list opens at the
 * field's width. Inside a `Field`, the label and errors link to it.
 */
function ComboboxInput({
  className,
  children,
  showTrigger = true,
  showClear = false,
  size,
  start,
  onFocus,
  ...props
}: ComboboxInputProps) {
  return (
    <BaseCombobox.InputGroup data-slot="combobox-input" className={cn(fieldClass(size), className)} style={fieldStyle}>
      {start ? <span className="flex shrink-0 items-center">{start}</span> : null}
      <BaseCombobox.Input
        onFocus={event => {
          moveCaretToEnd(event);
          onFocus?.(event);
        }}
        className={inputClass}
        {...passwordManagerOptOutProps}
        {...props}
      />
      {children ? <span className="flex shrink-0 items-center gap-2 text-muted-foreground">{children}</span> : null}
      {showClear ? <ComboboxClear /> : null}
      {showTrigger ? <ComboboxFieldTrigger /> : null}
    </BaseCombobox.InputGroup>
  );
}

/**
 * The search row at the top of the popup, for a compact `ComboboxTrigger`, or above an inline list. The same row as
 * today's Combobox: a search icon, a borderless input and a hairline under it. `children` end the row, e.g. an action
 * button.
 */
function ComboboxSearch({ className, children, ...props }: BaseCombobox.Input.Props) {
  return (
    <div data-slot="combobox-search" className={comboboxStyles.searchContainer}>
      <IconMagnifyingGlass className={comboboxStyles.searchIcon} />
      <BaseCombobox.Input
        className={cn(comboboxStyles.searchInput, className)}
        {...passwordManagerOptOutProps}
        {...props}
      />
      {children}
    </div>
  );
}

type ComboboxContentProps = BaseCombobox.Popup.Props &
  Pick<BaseCombobox.Positioner.Props, 'side' | 'align' | 'sideOffset' | 'alignOffset' | 'anchor'> & {
    /** Where the popup portals to. Defaults to the nearest dialog or drawer, so it stays interactive there. */
    container?: PortalContainer;
  };

/**
 * The popup. Under a field (ComboboxInput or ComboboxChips) it opens at the field's width; under a
 * compact ComboboxTrigger it takes the trigger's width, at least 11rem. Either way the width never
 * follows the filtered items, so it holds still while you type. (`Combobox`'s `popupWidth` picks a
 * fixed, wider width for long options instead.)
 */
function ComboboxContent({
  className,
  side = 'bottom',
  sideOffset = 4,
  align = 'start',
  alignOffset = 0,
  anchor,
  container,
  ...props
}: ComboboxContentProps) {
  const popupAnchor = usePopupAnchor();
  const resolvedContainer = usePortalContainer(container);
  return (
    <BaseCombobox.Portal container={resolvedContainer}>
      <BaseCombobox.Positioner
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        // Base UI anchors to the field (the InputGroup of ComboboxInput or ComboboxChips), or to the
        // trigger when the input is in the popup; a crumb switcher anchors to the whole crumb.
        anchor={anchor ?? popupAnchor}
        positionMethod={FLOATING_POSITION_METHOD}
        className={comboboxStyles.positioner}
      >
        <BaseCombobox.Popup
          data-slot="combobox-content"
          // With the popup's `min-w-[max(11rem,var(--anchor-width))]`: the anchor's width, at least 11rem.
          className={cn(comboboxStyles.popup, 'w-(--anchor-width)', className)}
          {...props}
        />
      </BaseCombobox.Positioner>
    </BaseCombobox.Portal>
  );
}

type ComboboxListProps = BaseCombobox.List.Props & {
  /** A menu's height by default. An inline list in a sized container passes `none` and fills it. */
  maxHeight?: string;
};

/**
 * The scrolling list. Children: a render function per item (or per group), like Base UI's List. Inline (a root with
 * `inline open`, no ComboboxContent), it takes the room left in a flex column and shrinks before its siblings do.
 */
function ComboboxList({ className, maxHeight = 'var(--spacing-dropdown)', ...props }: ComboboxListProps) {
  return (
    <ScrollArea maxHeight={maxHeight} className="flex min-h-0 flex-1 flex-col">
      <ScrollAreaViewport className="min-h-0 scroll-py-8">
        <BaseCombobox.List data-slot="combobox-list" className={cn(comboboxStyles.list, className)} {...props} />
      </ScrollAreaViewport>
    </ScrollArea>
  );
}

/** One option. A check shows on the right while it's selected. */
function ComboboxItem({ className, children, ref, ...props }: BaseCombobox.Item.Props) {
  return (
    <BaseCombobox.Item ref={ref} data-slot="combobox-item" className={cn(comboboxItemClass({}), className)} {...props}>
      <span className={comboboxStyles.itemContent}>{children}</span>
      <span className={comboboxStyles.checkContainer}>
        <BaseCombobox.ItemIndicator>
          <IconCheckmark2Medium className={comboboxStyles.checkIcon} />
        </BaseCombobox.ItemIndicator>
      </span>
    </BaseCombobox.Item>
  );
}

/** Title over a description inside an item (shadcn's Item / ItemTitle / ItemDescription). */
function ComboboxItemContent({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span data-slot="combobox-item-content" className={cn('flex min-w-0 flex-col gap-0.5', className)} {...props} />
  );
}

function ComboboxItemTitle({ className, ...props }: React.ComponentProps<'span'>) {
  return <span data-slot="combobox-item-title" className={cn('truncate', className)} {...props} />;
}

/** Muted, up to two lines. */
function ComboboxItemDescription({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="combobox-item-description"
      // `whitespace-normal`: the item recipe's `[&>span]:truncate` makes its content `nowrap`, which
      // would cut the description off mid-word on one line instead of clamping it at two.
      className={cn('line-clamp-2 text-caption whitespace-normal text-muted-foreground', className)}
      {...props}
    />
  );
}

/** Muted text at the end of an item, e.g. its kind ("Agent"). */
function ComboboxItemEnd({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="combobox-item-end"
      className={cn('ml-auto shrink-0 text-caption text-muted-foreground', className)}
      {...props}
    />
  );
}

/** A section of items. Pass the section's `items`; render them with ComboboxCollection. */
function ComboboxGroup(props: BaseCombobox.Group.Props) {
  return <BaseCombobox.Group data-slot="combobox-group" {...props} />;
}

/** A group's heading, styled like menu section labels. */
function ComboboxLabel({ className, ...props }: BaseCombobox.GroupLabel.Props) {
  return <BaseCombobox.GroupLabel data-slot="combobox-label" className={cn(menuLabelClass, className)} {...props} />;
}

/** Renders a group's filtered items, one render function call per item. */
function ComboboxCollection(props: BaseCombobox.Collection.Props) {
  return <BaseCombobox.Collection data-slot="combobox-collection" {...props} />;
}

/** Shows its children only when the filter matches nothing. */
function ComboboxEmpty({ className, ...props }: BaseCombobox.Empty.Props) {
  return <BaseCombobox.Empty data-slot="combobox-empty" className={cn(comboboxStyles.empty, className)} {...props} />;
}

function ComboboxSeparator({ className, ...props }: BaseCombobox.Separator.Props) {
  return (
    <BaseCombobox.Separator data-slot="combobox-separator" className={cn(menuSeparatorClass, className)} {...props} />
  );
}

/** A chip's look: 22px tall, 8px from the left edge to the text. Text in the controls' role (`text-label`). */
const chipClass = 'flex h-5.5 items-center rounded-full bg-fill pl-2 text-label text-foreground';

type ComboboxChipsProps = BaseCombobox.InputGroup.Props & {
  /**
   * At most this many lines of chips, 3 by default. The chips past them fold into a "+N more" chip at the end of
   * the last line, which opens the list; the input stays after it. `Infinity` shows every chip.
   */
  maxLines?: number;
};

/**
 * Folds the chips in `chipsRef` past `maxLines` lines: marks them `data-overflow` and inert, and counts them. Measured
 * when the area or a chip resizes and when chips come and go, not on every render. The chips are whatever the caller
 * renders, so they're read from the DOM by their slot. `moreSizerRef` is a copy of "+N more" at its widest.
 */
function useChipOverflow(
  chipsRef: React.RefObject<HTMLDivElement | null>,
  moreSizerRef: React.RefObject<HTMLSpanElement | null>,
  maxLines: number,
) {
  const [chipCount, setChipCount] = React.useState(0);
  const [hiddenCount, setHiddenCount] = React.useState(0);
  const [compact, setCompact] = React.useState(false);

  React.useLayoutEffect(() => {
    const area = chipsRef.current;
    if (!area) return;
    const slotted = (slot: string) =>
      Array.from(area.children).filter(
        (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.slot === slot,
      );
    // The input's own minimum width, read while the field isn't compact (compact, it drops to 0).
    let inputMinWidth = 0;
    let compactNow = false;
    const measure = () => {
      const chips = slotted('combobox-chip');
      const [input] = slotted('combobox-chip-input');
      if (input && !compactNow) inputMinWidth = parseFloat(getComputedStyle(input).minWidth) || 0;
      // Unrounded widths throughout: `clientWidth` rounds, and could keep a chip the browser wraps.
      const { visible, cramped } = visibleChipCount({
        widths: chips.map(chip => chip.getBoundingClientRect().width),
        lineWidth: area.getBoundingClientRect().width,
        gap: parseFloat(getComputedStyle(area).columnGap) || 0,
        maxLines,
        moreWidth: moreSizerRef.current?.getBoundingClientRect().width ?? 0,
        inputWidth: inputMinWidth,
      });
      // Too narrow for "+N more" and the input's minimum even with every chip folded: "+N more" says "+N" and the
      // input shrinks to the rest of the line.
      compactNow = cramped;
      setCompact(cramped);
      // A resize can fold the focused chip; inert, it would drop focus to the page. Move it to the last chip shown
      // (or the input) first.
      const focused = chips.findIndex(chip => chip.contains(document.activeElement));
      if (focused >= visible) (chips[visible - 1] ?? input)?.focus();
      chips.forEach((chip, index) => {
        const hidden = index >= visible;
        chip.toggleAttribute('data-overflow', hidden);
        // Out of reach too: no pointer, no focus, not read out.
        chip.inert = hidden;
      });
      setChipCount(chips.length);
      setHiddenCount(chips.length - visible);
    };
    // No observer (e.g. jsdom in tests): every chip shows.
    if (typeof ResizeObserver === 'undefined') return;
    // Observing reports each element's size right away, so this also measures the first time.
    const resizeObserver = new ResizeObserver(measure);
    const observe = () => {
      resizeObserver.disconnect();
      resizeObserver.observe(area);
      if (moreSizerRef.current) resizeObserver.observe(moreSizerRef.current);
      slotted('combobox-chip').forEach(chip => resizeObserver.observe(chip));
    };
    const mutationObserver = new MutationObserver(() => {
      observe();
      measure();
    });
    mutationObserver.observe(area, { childList: true });
    observe();
    return () => {
      mutationObserver.disconnect();
      resizeObserver.disconnect();
    };
  }, [chipsRef, moreSizerRef, maxLines]);

  return { chipCount, hiddenCount, compact };
}

const shownChipSelector = ':scope > [data-slot=combobox-chip]:not([data-overflow])';

function shownChips(area: HTMLElement) {
  return Array.from(area.querySelectorAll(shownChipSelector)).filter(
    (chip): chip is HTMLElement => chip instanceof HTMLElement,
  );
}

function chipsInputOf(area: HTMLElement) {
  const input = area.querySelector(':scope > [data-slot=combobox-chip-input]');
  return input instanceof HTMLInputElement ? input : null;
}

/** Takes the key from Base UI, which would focus a folded chip and leave focus where it was. */
function moveFocus(event: React.KeyboardEvent, element: HTMLElement | null | undefined) {
  event.preventDefault();
  event.stopPropagation();
  element?.focus();
}

/**
 * Removing a chip focuses the one that takes its place, which stays folded until the chips are measured again, so
 * focus would drop to the page. Then it goes to the chip now at `index` (or the last one shown, or the input). A task,
 * not a microtask: Base UI's handler runs in React's bubble listener, after a microtask queued here would.
 */
function refocusAfterRemoval(area: HTMLElement, index: number) {
  setTimeout(() => {
    if (area.contains(document.activeElement)) return;
    const shown = shownChips(area);
    (shown[Math.min(index, shown.length - 1)] ?? chipsInputOf(area))?.focus();
  });
}

/** Base UI moves between chips by index, folded ones included; focus skips them instead. */
function skipHiddenChips(event: React.KeyboardEvent<HTMLDivElement>, previousKey: string, nextKey: string) {
  const area = event.currentTarget;
  const input = chipsInputOf(area);
  const shown = shownChips(area);
  const lastShown = shown[shown.length - 1];
  const { key, target } = event;
  if (target === input && key === previousKey && input.selectionStart === 0) {
    // A modified arrow (Shift to select, Alt or ⌘ to jump) stays with the text; Base UI would take it to a chip.
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return event.stopPropagation();
    return moveFocus(event, lastShown);
  }
  if (target === lastShown && key === nextKey) return moveFocus(event, input);
  if (target instanceof HTMLElement && shown.includes(target) && (key === 'Backspace' || key === 'Delete'))
    refocusAfterRemoval(area, shown.indexOf(target));
}

/**
 * Multi-select field: chips for the picked items, then ComboboxChipsInput. The chips and input wrap
 * inside their own area so the chevron keeps its place on the first row. While the field is one
 * line it keeps the pill shape of every other field; once chips wrap it takes the Textarea corner.
 * Past `maxLines` lines, the rest of the chips fold into "+N more".
 */
function ComboboxChips({ className, children, 'aria-label': ariaLabel, maxLines = 3, ...props }: ComboboxChipsProps) {
  // On the inner chips area, so a caller's `ref` reaches the field without merging refs.
  const chipsRef = React.useRef<HTMLDivElement>(null);
  const moreSizerRef = React.useRef<HTMLSpanElement>(null);
  const [multiline, setMultiline] = React.useState(false);
  const { chipCount, hiddenCount, compact } = useChipOverflow(chipsRef, moreSizerRef, maxLines);
  const moreLabelId = React.useId();
  const [previousKey, nextKey] = useDirection() === 'rtl' ? ['ArrowRight', 'ArrowLeft'] : ['ArrowLeft', 'ArrowRight'];

  React.useLayoutEffect(() => {
    const field = chipsRef.current?.parentElement;
    // No observer (e.g. jsdom in tests): the field keeps its one-row shape.
    if (!field || typeof ResizeObserver === 'undefined') return;
    // One row is the control height (the field's `min-height`); anything taller means the chips wrapped.
    // The 1px slack absorbs subpixel rounding.
    const rowHeight = parseFloat(getComputedStyle(field).minHeight) || 0;
    const observer = new ResizeObserver(() => setMultiline(field.offsetHeight > rowHeight + 1));
    observer.observe(field);
    return () => observer.disconnect();
  }, []);

  // Chips inside an InputGroup, like Base UI's multi-select example: the popup anchors to the group.
  return (
    <BaseCombobox.InputGroup
      data-slot="combobox-chips"
      data-multiline={multiline ? '' : undefined}
      style={chipsFieldStyle}
      className={cn(
        fieldClass(),
        'h-auto min-h-control-md items-start data-multiline:rounded-xl',
        // 100px at least: room for a compact "+N" and a few characters of search on one row. A narrower column
        // overflows instead of squeezing the field.
        'min-w-25',
        // The chips field keeps its resting look: no open tint, no placeholder color. InputGroup sets those
        // attributes, which the trigger recipe styles.
        'data-[placeholder]:text-foreground [&[data-popup-open]:where(:not([aria-expanded=false]))]:[--surface-tint:transparent]',
        className,
      )}
      {...props}
    >
      {/* The label names the chips toolbar, as it did when Chips was the outer element. */}
      <BaseCombobox.Chips
        ref={chipsRef}
        aria-label={ariaLabel}
        onKeyDownCapture={hiddenCount > 0 ? event => skipHiddenChips(event, previousKey, nextKey) : undefined}
        className={cn(
          // The field's inset less its 1px rim: chips sit as far apart as they sit from the edge.
          'relative flex min-w-0 flex-1 flex-wrap gap-[calc(var(--chips-inset)-1px)]',
          // Folded chips leave the flow but keep their size for measuring; the input goes after "+N more".
          '[&>[data-overflow]]:invisible [&>[data-overflow]]:absolute [&>[data-slot=combobox-chip-input]]:order-1',
          compact && '[&>[data-slot=combobox-chip-input]]:min-w-0',
        )}
      >
        {children}
        {/* Stays mounted (hidden at 0) so it never unregisters the field's chevron as Base UI's trigger. */}
        <BaseCombobox.Trigger
          data-slot="combobox-chips-more"
          hidden={hiddenCount === 0}
          // Its own name: otherwise Base UI names it after the field's label.
          aria-labelledby={moreLabelId}
          className={cn(chipClass, 'cursor-pointer pr-2 text-muted-foreground not-data-disabled:hover:text-foreground')}
        >
          {compact ? `+${hiddenCount}` : `+${hiddenCount} more`}
          <span id={moreLabelId} className="sr-only">
            Show {hiddenCount} more
          </span>
        </BaseCombobox.Trigger>
        {/* Sized for the most "+N more" can say, so the fold leaves it room before it shows. */}
        <span ref={moreSizerRef} aria-hidden className={cn(chipClass, 'invisible absolute pr-2')}>
          +{chipCount} more
        </span>
      </BaseCombobox.Chips>
      {/* Same height as a chip, so the chevron centers on the first row. */}
      <span className="flex h-5.5 shrink-0 items-center">
        <ComboboxFieldTrigger />
      </span>
    </BaseCombobox.InputGroup>
  );
}

/**
 * How many chips fit in `maxLines` lines with "+N more" (when some are left out) and the input's minimum width
 * after them, laid out as flex-wrap does: each goes on the current line if it fits, else starts the next. `cramped`
 * when even none fit that way.
 */
function visibleChipCount({
  widths,
  lineWidth,
  gap,
  maxLines,
  moreWidth,
  inputWidth,
}: {
  widths: number[];
  lineWidth: number;
  gap: number;
  maxLines: number;
  moreWidth: number;
  inputWidth: number;
}) {
  // Not laid out (a hidden tab, jsdom): show every chip.
  if (lineWidth <= 0) return { visible: widths.length, cramped: false };
  const fits = (count: number) => {
    let line = 1;
    let x = 0;
    const place = (width: number) => {
      if (x === 0) x = width;
      else if (x + gap + width <= lineWidth) x += gap + width;
      else {
        line += 1;
        x = width;
      }
    };
    widths.slice(0, count).forEach(place);
    if (count < widths.length) place(moreWidth);
    place(inputWidth);
    return line <= maxLines;
  };
  let count = widths.length;
  while (count > 0 && !fits(count)) count -= 1;
  return { visible: count, cramped: !fits(count) };
}

type ComboboxChipProps = BaseCombobox.Chip.Props & {
  showRemove?: boolean;
  /** Before the label, e.g. a logo or avatar: a 14px slot, 4px from the chip's round end and from the label. */
  icon?: React.ReactNode;
};

/** One picked item inside ComboboxChips. The × (or Backspace in the input) removes it. */
function ComboboxChip({ className, children, showRemove = true, icon, ...props }: ComboboxChipProps) {
  return (
    <BaseCombobox.Chip
      data-slot="combobox-chip"
      className={cn(
        // 8px from the left edge to the text, 6px from the text to the ×'s ink, 8px from the ink to
        // the right edge.
        chipClass,
        !showRemove && 'pr-2',
        className,
      )}
      {...props}
    >
      {/* The chip keeps its own padding; the slot pulls itself 4px toward the round end. */}
      {icon ? (
        <span
          data-slot="combobox-chip-icon"
          aria-hidden
          className="mr-1 -ml-1 flex size-icon-xs shrink-0 items-center justify-center [&>svg]:size-full"
        >
          {icon}
        </span>
      ) : null}
      {children}
      {showRemove ? (
        <BaseCombobox.ChipRemove
          data-slot="combobox-chip-remove"
          aria-label={typeof children === 'string' ? `Remove ${children}` : 'Remove'}
          // The whole right end is the hit area: full height, from the gap to the chip's edge. The ×'s
          // ink sits about 2.5px inside its icon, so 4px / 6px padding put it about 6.5px / 8.5px out, the end
          // mirroring the label's 8px start.
          className="flex h-full cursor-pointer items-center rounded-r-full pr-1.5 pl-1 text-muted-foreground not-data-disabled:hover:text-foreground"
        >
          {/* Inline so the button's color wins over the field's `[&_svg]` icon colors. */}
          <IconCrossMedium className="size-icon-xs" style={{ color: 'inherit' }} />
        </BaseCombobox.ChipRemove>
      ) : null}
    </BaseCombobox.Chip>
  );
}

/** The text input after the chips in ComboboxChips. */
function ComboboxChipsInput({ className, onFocus, ...props }: BaseCombobox.Input.Props) {
  return (
    <BaseCombobox.Input
      data-slot="combobox-chip-input"
      onFocus={event => {
        moveCaretToEnd(event);
        onFocus?.(event);
      }}
      className={cn(
        inputClass,
        // Text lines up with other fields' text when there are no chips; 4px after a chip otherwise.
        // Not `first:`: Base UI inserts a hidden Dismiss element before the input while open.
        'h-5.5 w-0 min-w-12 flex-1 pl-[calc(0.9em_-_4px)] [[data-slot=combobox-chip]~&]:pl-1',
        className,
      )}
      {...passwordManagerOptOutProps}
      {...props}
    />
  );
}

export type {
  ComboboxTriggerProps,
  ComboboxInputProps,
  ComboboxContentProps,
  ComboboxListProps,
  ComboboxChipsProps,
  ComboboxChipProps,
};

export {
  ComboboxRoot,
  ComboboxInput,
  ComboboxTrigger,
  ComboboxSearch,
  ComboboxValue,
  ComboboxClear,
  ComboboxContent,
  ComboboxList,
  ComboboxItem,
  ComboboxItemContent,
  ComboboxItemTitle,
  ComboboxItemDescription,
  ComboboxItemEnd,
  ComboboxGroup,
  ComboboxLabel,
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxSeparator,
  ComboboxChips,
  ComboboxChip,
  ComboboxChipsInput,
};
