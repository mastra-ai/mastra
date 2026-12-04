'use client';

import { Radio as RadioPrimitive } from '@base-ui/react/radio';
import { Toolbar as ToolbarPrimitive } from '@base-ui/react/toolbar';
import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ICON_CATALOG } from './icon-catalog';
import { ICON_COLOR_STYLES } from './icon-color-styles';
import { IconTile } from './icon-tile';
import { cellForKey, diagonalFromTopLeft, isGridKey } from './lib/grid-navigation';
import { ICON_COLORS, ICON_NAMES } from './lib/icon-appearance';
import type { IconAppearance, IconColor, IconName } from './lib/icon-appearance';
import { searchIcons } from './lib/icon-search';
import { Button } from '@/ds/components/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { RadioGroup } from '@/ds/components/RadioGroup';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { SearchInput } from '@/ds/components/SearchInput';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { iconSizeClasses } from '@/ds/icons/icon-size-classes';
import type { IconSize } from '@/ds/icons/icon-size-classes';
import { focusRing, focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

const GRID_COLUMNS = 8;

// The search and the color swatch blur away as the colors take their row, as in ThreadRail's layer swap.
const SWAP_TRANSITION = 'transition-[opacity,filter,scale] duration-200 ease-out-custom motion-reduce:transition-none';
const SWAPPED_OUT = 'pointer-events-none scale-95 opacity-0 blur-xs';
const SWATCH_STAGGER_MS = 20;
// Closing plays the opening backwards: the swatches leave first, then the row folds and the search returns.
const SWATCHES_LEAVING_MS = (ICON_COLORS.length - 1) * SWATCH_STAGGER_MS;

/** How long a swapped part waits: none to leave, until the swatches are gone to come back. */
function swapDelay(colorsOpen: boolean) {
  return { transitionDelay: colorsOpen ? '0ms' : `${SWATCHES_LEAVING_MS}ms` };
}

const COLOR_WAVE_STEP_MS = 18;
const COLOR_WAVE_MS = 320;
const COLOR_WAVE_KEYFRAMES: Keyframe[] = [
  { filter: 'blur(0)', transform: 'scale(1)' },
  { filter: 'blur(2px)', transform: 'scale(0.85)', offset: 0.35 },
  { filter: 'blur(0)', transform: 'scale(1)' },
];
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

interface IconPickerContextValue {
  value: IconAppearance | undefined;
  fallback: ReactNode;
  /** The color the picker shows and the next pick uses: the value's, else the last one chosen. */
  color: IconColor;
  search: string;
  setSearch: (search: string) => void;
  /** The colors take the search row while open. */
  colorsOpen: boolean;
  setColorsOpen: (open: boolean) => void;
  pickIcon: (name: IconName) => void;
  pickColor: (color: IconColor) => void;
  clear: () => void;
}

const IconPickerContext = createContext<IconPickerContextValue | null>(null);

function useIconPicker() {
  const picker = useContext(IconPickerContext);
  if (!picker) throw new Error('IconPicker parts must be rendered inside <IconPicker>.');
  return picker;
}

export interface IconPickerProps {
  /** A value from `parseIconAppearance`. `undefined` means the entity uses the host's default. */
  value: IconAppearance | undefined;
  /** Called with the new appearance, or `undefined` when the user goes back to the default. */
  onValueChange: (next: IconAppearance | undefined) => void;
  /**
   * What the host draws when there is no icon. The trigger shows it, and the grid offers it first,
   * so a user can always go back to it.
   */
  fallback: ReactNode;
  /** The color the first pick uses while `value` is empty. */
  defaultColor?: IconColor;
  children: ReactNode;
}

/** Holds the value, the search text, and the open state. Controlled: the host owns the stored value. */
export function IconPicker({ value, onValueChange, fallback, defaultColor = 'neutral', children }: IconPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [colorsOpen, setColorsOpen] = useState(false);
  const [chosenColor, setChosenColor] = useState(defaultColor);
  const color = value?.color ?? chosenColor;

  const picker: IconPickerContextValue = {
    value,
    fallback,
    color,
    search,
    setSearch,
    colorsOpen,
    setColorsOpen,
    pickIcon: name => {
      onValueChange({ name, color });
      setOpen(false);
    },
    pickColor: next => {
      setChosenColor(next);
      if (value) onValueChange({ name: value.name, color: next });
    },
    clear: () => {
      // The next pick keeps the color the cleared icon had.
      setChosenColor(color);
      onValueChange(undefined);
      setOpen(false);
    },
  };

  return (
    <IconPickerContext value={picker}>
      <Popover
        open={open}
        onOpenChange={setOpen}
        // Reset once hidden, so the grid and the search row do not change while the picker fades out.
        onOpenChangeComplete={isOpen => {
          if (isOpen) return;
          setSearch('');
          setColorsOpen(false);
        }}
      >
        {children}
      </Popover>
    </IconPickerContext>
  );
}

export interface IconPickerTriggerProps {
  /** Names what the icon belongs to, e.g. "Board icon". The current icon and color are added to it. */
  label: string;
  size?: IconSize;
  className?: string;
}

/** The current icon on its tile, as the button that opens the picker. */
export function IconPickerTrigger({ label, size = 'lg', className }: IconPickerTriggerProps) {
  const { value, fallback } = useIconPicker();

  return (
    <PopoverTrigger
      aria-label={triggerLabel(label, value)}
      render={<button type="button" />}
      className={cn(
        // The tile's radius plus the 2px between them, so the hover ring stays concentric with the tile.
        'inline-flex shrink-0 cursor-pointer rounded-[calc(var(--radius-md)+--spacing(0.5))] p-0.5 hover:bg-fill-hover data-[popup-open]:bg-fill-hover',
        focusRing,
        className,
      )}
    >
      <IconTile appearance={value} fallback={fallback} size={size} />
    </PopoverTrigger>
  );
}

function triggerLabel(label: string, value: IconAppearance | undefined) {
  if (!value) return label;
  return `${label}: ${ICON_CATALOG[value.name].label}, ${ICON_COLOR_STYLES[value.color].label}`;
}

export interface IconPickerContentProps {
  /** Names the picker's dialog for screen readers. */
  label?: string;
  children: ReactNode;
  className?: string;
}

/** The popover holding the picker's parts, in the order the host places them. */
export function IconPickerContent({ label = 'Choose an icon', children, className }: IconPickerContentProps) {
  return (
    // `--radius-card` is the capsule search's radius plus `p-2`, and so is the cells' `rounded-xl` plus `p-2`.
    // Written as a variable because `card` is not in the radius tokens tailwind-merge reads, so `rounded-card` would lose to the default `rounded-xl`.
    // Flush, so the scroll area reaches the corners and its padding scrolls with the icons.
    <PopoverContent
      align="start"
      aria-label={label}
      className={cn('scrollbar-inset-[var(--radius-card)] rounded-(--radius-card) p-0', className)}
    >
      {/* No top fade: the sticky header draws its own, and the area's would fade the header too.
          Clipped 1px inside the popover's rim, so the header's background cannot paint over it. */}
      <ScrollArea
        maxHeight="min(20.5rem, var(--available-height))"
        mask={{ top: false }}
        className="m-px rounded-[calc(var(--radius-card)-1px)]"
      >
        <div className="flex flex-col gap-2 px-2 pb-2">{children}</div>
      </ScrollArea>
    </PopoverContent>
  );
}

export interface IconPickerHeaderProps {
  children: ReactNode;
  className?: string;
}

/**
 * Puts the search and the color button on one row, which stays at the top while the icons scroll under it.
 * The colors open across the whole row.
 */
export function IconPickerHeader({ children, className }: IconPickerHeaderProps) {
  return (
    <div
      className={cn(
        'sticky top-0 z-10 bg-card pt-2 pb-1',
        // Fades the icons out as they scroll under the row. At rest it lies over the gap above the grid.
        'after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-2 after:bg-linear-to-b after:from-card after:to-transparent',
        className,
      )}
    >
      <div className="relative grid grid-cols-[1fr_auto] items-center gap-x-2">{children}</div>
    </div>
  );
}

export interface IconPickerSearchProps {
  label?: string;
  className?: string;
}

/** Filters the grid by icon name and keywords. Enter picks the first match of a typed search. */
export function IconPickerSearch({ label = 'Search icons', className }: IconPickerSearchProps) {
  const { search, setSearch, pickIcon, colorsOpen } = useIconPicker();

  return (
    // Blurs away while the colors take the row, and leaves the tab order until they fold back.
    <div
      inert={colorsOpen}
      style={swapDelay(colorsOpen)}
      className={cn('min-w-0', SWAP_TRANSITION, colorsOpen && SWAPPED_OUT, className)}
    >
      <SearchInput
        label={label}
        placeholder={label}
        size="sm"
        autoComplete="off"
        spellCheck={false}
        value={search}
        onValueChange={setSearch}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || !search.trim()) return;
          const [first] = searchIcons(ICON_NAMES, ICON_CATALOG, search);
          if (!first) return;
          event.preventDefault();
          pickIcon(first);
        }}
      />
    </div>
  );
}

export interface IconPickerColorsProps {
  label?: string;
  className?: string;
}

/**
 * A swatch of the current color. It opens the 9 colors across the search row, growing out of the swatch
 * while the search blurs away. With an icon set, a color applies at once; without one, the next pick uses it.
 * Clicking a color folds the row back; arrow keys move through it; Escape folds it before closing the picker.
 */
export function IconPickerColors({ label = 'Color', className }: IconPickerColorsProps) {
  const { color, pickColor, colorsOpen, setColorsOpen } = useIconPicker();
  const toggle = useRef<HTMLElement>(null);
  const checked = useRef<HTMLButtonElement>(null);
  const rowId = useId();

  // Flushed first: focus can only land on an element once `inert` is off it.
  const open = () => {
    flushSync(() => setColorsOpen(true));
    checked.current?.focus();
  };
  const close = () => {
    flushSync(() => setColorsOpen(false));
    toggle.current?.focus();
  };

  return (
    <>
      <Button
        ref={toggle}
        variant="default"
        size="icon-sm"
        aria-label={`${label}: ${ICON_COLOR_STYLES[color].label}`}
        aria-expanded={colorsOpen}
        aria-controls={rowId}
        inert={colorsOpen}
        onClick={open}
        style={swapDelay(colorsOpen)}
        className={cn(SWAP_TRANSITION, colorsOpen && SWAPPED_OUT, className)}
      >
        <span aria-hidden className={cn('block size-3.5 rounded-full', ICON_COLOR_STYLES[color].swatch)} />
      </Button>
      {/* Always mounted so it can grow out of the swatch and back. `aria-hidden` mirrors `inert` for tests that cannot see it. */}
      <RadioGroup
        id={rowId}
        aria-label={label}
        aria-hidden={!colorsOpen}
        inert={!colorsOpen}
        value={color}
        onValueChange={(next: unknown) => {
          const picked = ICON_COLORS.find(known => known === next);
          if (picked) pickColor(picked);
        }}
        onKeyDown={event => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          close();
        }}
        // Tabbing on to the icons folds the colors, so Escape there closes the picker as anywhere else.
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setColorsOpen(false);
        }}
        style={swapDelay(colorsOpen)}
        className={cn(
          'absolute inset-0 flex justify-between gap-0 rounded-full bg-fill-subtle transition-[clip-path,opacity] duration-200 ease-out-custom motion-reduce:transition-none',
          // Closed, the row is clipped to the swatch at its right end, so opening grows it out of the swatch.
          colorsOpen
            ? '[clip-path:inset(0_round_9999px)]'
            : 'pointer-events-none opacity-0 [clip-path:inset(0_0_0_calc(100%-var(--spacing-control-sm))_round_9999px)]',
        )}
      >
        {/* Base UI radios, not RadioGroupItem: that item draws a check control, these draw the color. */}
        {ICON_COLORS.map((swatch, index) => (
          <RadioPrimitive.Root
            key={swatch}
            ref={swatch === color ? checked : undefined}
            value={swatch}
            aria-label={ICON_COLOR_STYLES[swatch].label}
            // A click (or Space) is a choice; arrow keys only move, so the row stays open for them.
            onClick={close}
            // Swatches arrive one by one from the swatch outward, and leave from the far end back into it.
            style={{
              transitionDelay: `${(colorsOpen ? ICON_COLORS.length - 1 - index : index) * SWATCH_STAGGER_MS}ms`,
            }}
            className={cn(
              'group flex size-7 cursor-pointer items-center justify-center rounded-full hover:bg-fill-hover',
              SWAP_TRANSITION,
              !colorsOpen && SWAPPED_OUT,
              focusRing,
            )}
          >
            <span
              aria-hidden
              className={cn(
                'size-4 rounded-full outline-offset-2 group-data-[checked]:outline-2 group-data-[checked]:outline-foreground',
                ICON_COLOR_STYLES[swatch].swatch,
              )}
            />
          </RadioPrimitive.Root>
        ))}
      </RadioGroup>
    </>
  );
}

export interface IconPickerGridProps {
  label?: string;
  /** Names the first cell, the host's `fallback`, which removes the icon. */
  defaultLabel?: string;
  /** Shown when the search matches nothing. */
  empty?: ReactNode;
  className?: string;
}

/**
 * The host's default first, then the icons matching the search, drawn in the current color.
 * Arrow keys move by one and by a row, Home/End to the ends.
 */
export function IconPickerGrid({
  label = 'Icons',
  defaultLabel = 'Default icon',
  empty,
  className,
}: IconPickerGridProps) {
  const { value, fallback, color, search, pickIcon, clear } = useIconPicker();
  const names = searchIcons(ICON_NAMES, ICON_CATALOG, search);
  // The default is not an icon to search for, so it only leads the full grid.
  const withDefault = !search.trim();
  const count = names.length + (withDefault ? 1 : 0);
  const cells = useRef<Array<HTMLButtonElement | null>>([]);
  const shownColor = useRef(color);

  // A new color ripples out from the top-left icon: each icon dips into a blur as its color changes.
  // The colors themselves change through each cell's delayed `color` transition.
  useEffect(() => {
    if (shownColor.current === color) return;
    shownColor.current = color;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // The default cell keeps its neutral color, so it stays still.
    for (let index = withDefault ? 1 : 0; index < count; index += 1) {
      cells.current[index]?.animate(COLOR_WAVE_KEYFRAMES, {
        duration: COLOR_WAVE_MS,
        delay: diagonalFromTopLeft(index, GRID_COLUMNS) * COLOR_WAVE_STEP_MS,
        easing: EASE_OUT,
      });
    }
  }, [color, count, withDefault]);

  const cellRef = (index: number) => (cell: HTMLButtonElement | null) => {
    cells.current[index] = cell;
  };

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isGridKey(event.key)) return;
    const index = cells.current.slice(0, count).findIndex(cell => cell === event.target);
    if (index < 0) return;
    event.preventDefault();
    const target = cellForKey({ index, key: event.key, count, columns: GRID_COLUMNS });
    if (target !== undefined) cells.current[target]?.focus();
  };

  return (
    <>
      {/* Always mounted, so a screen reader hears the message when the last match goes, not a region that arrived full. */}
      <Txt
        variant="body-sm"
        tone="muted"
        role="status"
        className={cn(names.length > 0 ? 'sr-only' : ['py-6 text-center', className])}
      >
        {names.length > 0 ? null : (empty ?? `No icons match “${search.trim()}”`)}
      </Txt>
      {names.length > 0 ? (
        <TooltipProvider delay={400}>
          <ToolbarPrimitive.Root
            aria-label={label}
            loopFocus={false}
            onKeyDownCapture={moveFocus}
            className={cn('grid gap-0.5', className)}
            style={{ gridTemplateColumns: `repeat(${GRID_COLUMNS}, minmax(0, 1fr))` }}
          >
            {withDefault ? (
              <GridCell
                ref={cellRef(0)}
                label={defaultLabel}
                pressed={!value}
                onPick={clear}
                // Dashed, so the default reads as "no icon chosen" even when it draws the same glyph as a catalog icon.
                className={cn(
                  'border border-dashed border-border',
                  ICON_COLOR_STYLES.neutral.glyph,
                  !value && ICON_COLOR_STYLES.neutral.tile,
                )}
              >
                {fallback}
              </GridCell>
            ) : null}
            {names.map((name, index) => {
              const { label: iconLabel, Glyph } = ICON_CATALOG[name];
              const pressed = value?.name === name;
              const cell = index + (withDefault ? 1 : 0);
              return (
                <GridCell
                  key={name}
                  ref={cellRef(cell)}
                  colorDelay={diagonalFromTopLeft(cell, GRID_COLUMNS) * COLOR_WAVE_STEP_MS}
                  label={iconLabel}
                  pressed={pressed}
                  onPick={() => pickIcon(name)}
                  className={cn(ICON_COLOR_STYLES[color].glyph, pressed && ICON_COLOR_STYLES[color].tile)}
                >
                  <Glyph />
                </GridCell>
              );
            })}
          </ToolbarPrimitive.Root>
        </TooltipProvider>
      ) : null}
    </>
  );
}

interface GridCellProps {
  ref: (cell: HTMLButtonElement | null) => void;
  /** How long this cell waits before taking a new color, so a color change ripples across the grid. */
  colorDelay?: number;
  label: string;
  pressed: boolean;
  onPick: () => void;
  className: string;
  children: ReactNode;
}

function GridCell({ ref, colorDelay = 0, label, pressed, onPick, className, children }: GridCellProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ToolbarPrimitive.Button
            ref={ref}
            aria-label={label}
            aria-pressed={pressed}
            onClick={onPick}
            style={{ transitionDelay: `${colorDelay}ms` }}
            className={cn(
              // Only `color` transitions, so the hover background stays instant despite the delay.
              // Scroll margins keep a focused cell clear of the sticky header and of the bottom padding.
              'flex aspect-square cursor-pointer scroll-mt-11 scroll-mb-2 items-center justify-center rounded-xl transition-[color] duration-200 ease-out-custom aria-[pressed=false]:hover:bg-fill-hover motion-reduce:transition-none',
              iconSizeClasses.md,
              className,
              focusRingInset,
            )}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
