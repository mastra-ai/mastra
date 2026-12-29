'use client';

import { Radio as RadioPrimitive } from '@base-ui/react/radio';
import { Toolbar as ToolbarPrimitive } from '@base-ui/react/toolbar';
import { ICON_HUES, ICON_NAMES } from '@internal/icons';
import type { IconAppearance, IconName } from '@internal/icons';
import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ICON_CATALOG } from './icon-catalog';
import { iconHueLabel, iconPaint } from './icon-paint';
import { IconTile } from './icon-tile';
import { cellForKey, diagonalFromTopLeft, isGridKey } from './lib/grid-navigation';
import { searchIcons } from './lib/icon-search';
import { Button } from '@/ds/components/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { RadioGroup } from '@/ds/components/RadioGroup';
import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';
import { SearchInput } from '@/ds/components/SearchInput';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { iconSizeClasses } from '@/ds/icons/icon-size-classes';
import type { IconSize } from '@/ds/icons/icon-size-classes';
import { iconTones } from '@/ds/icons/icon-tones';
import { focusRing, focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

const GRID_COLUMNS = 8;

/** The colors the row offers: neutral, then the preset hues. A radio's value is the swatch's key. */
const SWATCHES = [{ key: 'neutral', hue: undefined }, ...Object.entries(ICON_HUES).map(([key, hue]) => ({ key, hue }))];

// The search and the color swatch blur away as the colors take their row, as in ThreadRail's layer swap.
const SWAP_TRANSITION = 'transition-[opacity,filter,scale] duration-200 ease-out-custom motion-reduce:transition-none';
const SWAPPED_OUT = 'pointer-events-none scale-95 opacity-0 blur-xs';
const SWATCH_STAGGER_MS = 20;
// Closing plays the opening backwards: the swatches leave first, then the row folds and the search returns.
const SWATCHES_LEAVING_MS = (SWATCHES.length - 1) * SWATCH_STAGGER_MS;

/** How long a swapped part waits: none to leave, until the swatches are gone to come back. */
function swapDelay(colorsOpen: boolean) {
  return { transitionDelay: colorsOpen ? '0ms' : `${SWATCHES_LEAVING_MS}ms` };
}

// A new color ripples out from the top-left icon: each cell's color transition waits by its distance from it.
const COLOR_WAVE_STEP_MS = 18;
// Each glyph charges up, then squeezes down as its new color lands, then settles.
const COLOR_PULSE_MS = 360;
const COLOR_PULSE_CHARGED = 0.3;
const COLOR_PULSE_KEYFRAMES: Keyframe[] = [
  { transform: 'scale(1)', easing: 'cubic-bezier(0.2, 0, 0, 1)' },
  { transform: 'scale(1.12)', offset: COLOR_PULSE_CHARGED, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' },
  { transform: 'scale(0.92)', offset: 0.65, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
  { transform: 'scale(1)' },
];
/** The color starts turning at the top of the charge, so it lands during the squeeze. */
const COLOR_TURN_MS = COLOR_PULSE_MS * COLOR_PULSE_CHARGED;

/** How long a cell waits before its pulse, by its distance from the top-left icon. */
function waveDelay(index: number) {
  return diagonalFromTopLeft(index, GRID_COLUMNS) * COLOR_WAVE_STEP_MS;
}

interface IconPickerContextValue {
  value: IconAppearance | undefined;
  fallback: ReactNode;
  /** The hue the picker shows and the next pick uses: the value's, else the last one chosen. Undefined is neutral. */
  hue: number | undefined;
  search: string;
  setSearch: (search: string) => void;
  /** The colors take the search row while open. */
  colorsOpen: boolean;
  setColorsOpen: (open: boolean) => void;
  pickIcon: (name: IconName) => void;
  pickHue: (hue: number | undefined) => void;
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
  /** The hue the first pick uses while `value` is empty. Omitted, it is neutral. */
  defaultHue?: number;
  children: ReactNode;
}

/** Holds the value, the search text, and the open state. Controlled: the host owns the stored value. */
export function IconPicker({ value, onValueChange, fallback, defaultHue, children }: IconPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [colorsOpen, setColorsOpen] = useState(false);
  // Boxed, so choosing neutral (no hue) still overrides `defaultHue`, which follows the host until then.
  const [chosen, setChosen] = useState<{ hue: number | undefined }>();
  // A value without a hue is neutral, not the last hue chosen.
  const hue = value ? value.hue : chosen ? chosen.hue : defaultHue;

  const picker: IconPickerContextValue = {
    value,
    fallback,
    hue,
    search,
    setSearch,
    colorsOpen,
    setColorsOpen,
    pickIcon: name => {
      onValueChange({ name, hue });
      setOpen(false);
    },
    pickHue: next => {
      setChosen({ hue: next });
      if (value) onValueChange({ name: value.name, hue: next });
    },
    clear: () => {
      // The next pick keeps the hue the cleared icon had.
      setChosen({ hue });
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
  /** `plain` draws the icon alone, for one that sits in a line of text; a fill shows it can be clicked on hover. */
  variant?: 'tile' | 'plain';
  className?: string;
}

/** The current icon on its tile, as the button that opens the picker. */
export function IconPickerTrigger({ label, size = 'lg', variant = 'tile', className }: IconPickerTriggerProps) {
  const { value, fallback } = useIconPicker();
  const plain = variant === 'plain';

  return (
    <PopoverTrigger
      aria-label={triggerLabel(label, value)}
      render={<button type="button" />}
      className={cn(
        'inline-flex shrink-0 cursor-pointer hover:bg-fill-hover data-[popup-open]:bg-fill-hover',
        // The tile's radius plus the 2px between them, so the hover ring stays concentric with the tile.
        plain ? 'rounded-md p-1' : 'rounded-[calc(var(--icon-tile-radius,var(--radius-md))+--spacing(0.5))] p-0.5',
        focusRing,
        className,
      )}
    >
      <IconTile
        appearance={value}
        fallback={fallback}
        size={size}
        className={plain ? 'bg-transparent p-0' : undefined}
      />
    </PopoverTrigger>
  );
}

function triggerLabel(label: string, value: IconAppearance | undefined) {
  if (!value) return label;
  return `${label}: ${ICON_CATALOG[value.name].label}, ${iconHueLabel(value.hue)}`;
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
    // Flush, so the grid's scroll area fills it and the padding scrolls with the icons. The header floats on top.
    <PopoverContent
      align="start"
      aria-label={label}
      className={cn('scrollbar-inset-[var(--radius-card)] relative rounded-(--radius-card) p-0', className)}
    >
      {children}
    </PopoverContent>
  );
}

export interface IconPickerHeaderProps {
  children: ReactNode;
  className?: string;
}

/** Puts the search and the color button on one row, floating over the top of the icons. The colors open across the whole row. */
export function IconPickerHeader({ children, className }: IconPickerHeaderProps) {
  return (
    <div data-slot="icon-picker-header" className={cn('absolute inset-x-0 top-0 z-10 px-2 pt-2', className)}>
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
 * A swatch of the current color. It opens neutral and the preset hues across the search row, growing out of the swatch
 * while the search blurs away. With an icon set, a color applies at once; without one, the next pick uses it.
 * Clicking a color folds the row back; arrow keys move through it; Escape folds it before closing the picker.
 */
export function IconPickerColors({ label = 'Color', className }: IconPickerColorsProps) {
  const { hue, pickHue, colorsOpen, setColorsOpen } = useIconPicker();
  const paint = iconPaint(hue);
  const current = SWATCHES.find(swatch => swatch.hue === hue);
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
        aria-label={`${label}: ${iconHueLabel(hue)}`}
        aria-expanded={colorsOpen}
        aria-controls={rowId}
        inert={colorsOpen}
        onClick={open}
        style={swapDelay(colorsOpen)}
        // Above the row, so the row grows from under it and shrinks back under it.
        className={cn('relative z-10', SWAP_TRANSITION, colorsOpen && SWAPPED_OUT, className)}
      >
        <span aria-hidden className={cn('block size-3.5 rounded-full', paint.swatch)} style={paint.style} />
      </Button>
      {/* Always mounted so it can grow out of the swatch and back. `aria-hidden` mirrors `inert` for tests that cannot see it. */}
      <RadioGroup
        id={rowId}
        aria-label={label}
        aria-hidden={!colorsOpen}
        inert={!colorsOpen}
        // A custom hue matches no swatch, so none is checked.
        value={current?.key ?? null}
        onValueChange={(next: unknown) => {
          const picked = SWATCHES.find(swatch => swatch.key === next);
          if (picked) pickHue(picked.hue);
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
          'absolute inset-0 flex justify-between gap-0 rounded-full bg-fill-subtle duration-200 ease-out-custom motion-reduce:transition-none',
          // Closed, the row is clipped to the button's circle under it, so it grows out of the button and shrinks back into it.
          // It stays solid: fading it would show the search and the button through it and pop their edges in at the end.
          // `invisible` flips once the shrink is done. Only the closed state transitions it: opening shows the row at once,
          // so the checked swatch can take focus in the same frame.
          colorsOpen
            ? 'transition-[clip-path] [clip-path:inset(0_round_9999px)]'
            : 'pointer-events-none invisible transition-[clip-path,visibility] [clip-path:inset(0_0_0_calc(100%-var(--spacing-control-sm))_round_9999px)]',
        )}
      >
        {/* Base UI radios, not RadioGroupItem: that item draws a check control, these draw the color. */}
        {SWATCHES.map((swatch, index) => (
          <RadioPrimitive.Root
            key={swatch.key}
            // With a custom hue, focus lands on the first swatch.
            ref={swatch === (current ?? SWATCHES[0]) ? checked : undefined}
            value={swatch.key}
            aria-label={iconHueLabel(swatch.hue)}
            // A click (or Space) is a choice; arrow keys only move, so the row stays open for them.
            onClick={close}
            // Swatches arrive one by one from the swatch outward, and leave from the far end back into it.
            style={{
              transitionDelay: `${(colorsOpen ? SWATCHES.length - 1 - index : index) * SWATCH_STAGGER_MS}ms`,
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
                iconPaint(swatch.hue).swatch,
              )}
              style={iconPaint(swatch.hue).style}
            />
          </RadioPrimitive.Root>
        ))}
      </RadioGroup>
    </>
  );
}

/** Whether glyphs can pulse: the reader allows motion and the browser has Web Animations (jsdom has none). */
function canPulse() {
  return (
    typeof Element.prototype.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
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
  const { value, fallback, hue, search, pickIcon, clear } = useIconPicker();
  const paint = iconPaint(hue);
  const neutral = iconPaint(undefined);
  const names = searchIcons(ICON_NAMES, ICON_CATALOG, search);
  // The default is not an icon to search for, so it only leads the full grid.
  const withDefault = !search.trim();
  const count = names.length + (withDefault ? 1 : 0);
  const cells = useRef<Array<HTMLButtonElement | null>>([]);
  const shownHue = useRef(hue);
  const pulses = useRef<Animation[]>([]);

  // A new color also pulses each glyph, on the same wave. Switching again mid-wave restarts it instead of stacking.
  useEffect(() => {
    if (shownHue.current === hue) return;
    shownHue.current = hue;
    for (const pulse of pulses.current) pulse.cancel();
    pulses.current = [];
    if (!canPulse()) return;
    // The default cell keeps its neutral color, so it stays still.
    for (let index = withDefault ? 1 : 0; index < count; index += 1) {
      // The glyph, not the cell, so the selected tile and the focus ring hold still.
      const glyph = cells.current[index]?.firstElementChild;
      const pulse = glyph?.animate(COLOR_PULSE_KEYFRAMES, { duration: COLOR_PULSE_MS, delay: waveDelay(index) });
      if (pulse) pulses.current.push(pulse);
    }
  }, [hue, count, withDefault]);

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
    // Fills the popover, so its padding scrolls with the icons. The header floats over the top 2.25rem:
    // the content starts below it, and the mask hides icons under it and fades them over the 0.75rem gap.
    <ScrollArea maxHeight="min(20.5rem, var(--available-height))" mask={{ top: false }} className={className}>
      <ScrollAreaViewport
        className="mask-t-from-[calc(100%-3rem)] mask-t-to-[calc(100%-2.25rem)]"
        contentClassName="px-2 pt-12 pb-2"
      >
        {/* Always mounted, so a screen reader hears the message when the last match goes, not a region that arrived full. */}
        <Txt
          variant="body-sm"
          tone="muted"
          role="status"
          className={cn(names.length > 0 ? 'sr-only' : 'py-6 text-center')}
        >
          {names.length > 0 ? null : (empty ?? `No icons match “${search.trim()}”`)}
        </Txt>
        {names.length > 0 ? (
          <TooltipProvider delay={400}>
            <ToolbarPrimitive.Root
              aria-label={label}
              loopFocus={false}
              onKeyDownCapture={moveFocus}
              className="grid gap-0.5"
              // The cells read the hue from here.
              style={{ ...paint.style, gridTemplateColumns: `repeat(${GRID_COLUMNS}, minmax(0, 1fr))` }}
            >
              {withDefault ? (
                <GridCell
                  ref={cellRef(0)}
                  label={defaultLabel}
                  pressed={!value}
                  onPick={clear}
                  // Dashed, so the default reads as "no icon chosen" even when it draws the same glyph as a catalog icon.
                  className={cn('border border-dashed border-border', iconTones[neutral.tone], !value && neutral.tile)}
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
                    colorDelay={waveDelay(cell) + COLOR_TURN_MS}
                    label={iconLabel}
                    pressed={pressed}
                    onPick={() => pickIcon(name)}
                    className={cn(iconTones[paint.tone], pressed && paint.tile)}
                  >
                    <Glyph />
                  </GridCell>
                );
              })}
            </ToolbarPrimitive.Root>
          </TooltipProvider>
        ) : null}
      </ScrollAreaViewport>
    </ScrollArea>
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

function GridCell({ ref, colorDelay, label, pressed, onPick, className, children }: GridCellProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ToolbarPrimitive.Button
            ref={ref}
            aria-label={label}
            aria-pressed={pressed}
            onClick={onPick}
            style={colorDelay === undefined ? undefined : { transitionDelay: `${colorDelay}ms` }}
            className={cn(
              // Only `color` transitions, so the hover background stays instant despite the delay.
              // Scroll margins keep a focused cell clear of the floating header and of the bottom padding.
              'flex aspect-square cursor-pointer scroll-mt-12 scroll-mb-2 items-center justify-center rounded-xl transition-[color] duration-200 ease-out-custom aria-[pressed=false]:hover:bg-fill-hover motion-reduce:transition-none',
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
