import { Radio as RadioPrimitive } from '@base-ui/react/radio';
import { Toolbar as ToolbarPrimitive } from '@base-ui/react/toolbar';
import { createContext, useContext, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { ICON_CATALOG } from './icon-catalog';
import { ICON_COLOR_STYLES } from './icon-color-styles';
import { IconTile } from './icon-tile';
import { cellForKey, isGridKey } from './lib/grid-navigation';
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

interface IconPickerContextValue {
  value: IconAppearance | undefined;
  /** The color the picker shows and the next pick uses: the value's, else the last one chosen. */
  color: IconColor;
  search: string;
  setSearch: (search: string) => void;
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
  /** Called with the new appearance, or `undefined` from `IconPickerClear`. */
  onValueChange: (next: IconAppearance | undefined) => void;
  /** The color the first pick uses while `value` is empty. */
  defaultColor?: IconColor;
  children: ReactNode;
}

/** Holds the value, the search text, and the open state. Controlled: the host owns the stored value. */
export function IconPicker({ value, onValueChange, defaultColor = 'neutral', children }: IconPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [chosenColor, setChosenColor] = useState(defaultColor);
  const color = value?.color ?? chosenColor;

  const picker: IconPickerContextValue = {
    value,
    color,
    search,
    setSearch,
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
        // Cleared once hidden, so the grid does not jump back to every icon while it fades out.
        onOpenChangeComplete={isOpen => {
          if (!isOpen) setSearch('');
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
  /** What the host draws when there is no icon. */
  fallback: ReactNode;
  size?: IconSize;
  className?: string;
}

/** The current icon on its tile, as the button that opens the picker. */
export function IconPickerTrigger({ label, fallback, size = 'lg', className }: IconPickerTriggerProps) {
  const { value } = useIconPicker();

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
    <PopoverContent
      align="start"
      aria-label={label}
      className={cn('flex flex-col gap-3 rounded-(--radius-card) p-2', className)}
    >
      {children}
    </PopoverContent>
  );
}

export interface IconPickerHeaderProps {
  children: ReactNode;
  className?: string;
}

/** Puts the search and the color button on one row. */
export function IconPickerHeader({ children, className }: IconPickerHeaderProps) {
  return <div className={cn('flex items-center gap-2', className)}>{children}</div>;
}

export interface IconPickerSearchProps {
  label?: string;
  className?: string;
}

/** Filters the grid by icon name and keywords. Enter picks the first match of a typed search. */
export function IconPickerSearch({ label = 'Search icons', className }: IconPickerSearchProps) {
  const { search, setSearch, pickIcon } = useIconPicker();

  return (
    <SearchInput
      label={label}
      placeholder={label}
      size="sm"
      autoComplete="off"
      spellCheck={false}
      // InputGroup's `flex-1` has a zero basis, which squashes the capsule below `h-control-sm` in a column.
      // An auto basis keeps its height there, and still shrinks it beside the color button in a row.
      className={cn('basis-auto', className)}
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
  );
}

export interface IconPickerColorsProps {
  label?: string;
  className?: string;
}

/**
 * A swatch of the current color that opens the 9 colors. With an icon set, a color applies at once;
 * without one, the next pick uses it. Clicking a color closes the list; arrow keys move through it.
 */
export function IconPickerColors({ label = 'Color', className }: IconPickerColorsProps) {
  const { color, pickColor } = useIconPicker();
  const [open, setOpen] = useState(false);
  const checked = useRef<HTMLButtonElement>(null);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        variant="default"
        size="icon-sm"
        aria-label={`${label}: ${ICON_COLOR_STYLES[color].label}`}
        className={className}
      >
        <span aria-hidden className={cn('block size-3.5 rounded-full', ICON_COLOR_STYLES[color].swatch)} />
      </PopoverTrigger>
      {/* Swatches are `size-7` circles, so `--radius-card` (their 14px plus `p-2`) keeps the corners concentric. */}
      <PopoverContent
        side="bottom"
        align="end"
        aria-label={label}
        initialFocus={checked}
        className="w-auto rounded-(--radius-card) p-2"
      >
        <RadioGroup
          aria-label={label}
          value={color}
          onValueChange={(next: unknown) => {
            const picked = ICON_COLORS.find(known => known === next);
            if (picked) pickColor(picked);
          }}
          className="grid grid-cols-5 gap-1"
        >
          {/* Base UI radios, not RadioGroupItem: that item draws a check control, these draw the color. */}
          {ICON_COLORS.map(swatch => (
            <RadioPrimitive.Root
              key={swatch}
              ref={swatch === color ? checked : undefined}
              value={swatch}
              aria-label={ICON_COLOR_STYLES[swatch].label}
              // A click (or Space) is a choice; arrow keys only move, so the list stays open for them.
              onClick={() => setOpen(false)}
              className={cn('group flex size-7 cursor-pointer items-center justify-center rounded-full', focusRing)}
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
      </PopoverContent>
    </Popover>
  );
}

export interface IconPickerGridProps {
  label?: string;
  /** Shown when the search matches nothing. */
  empty?: ReactNode;
  className?: string;
}

/** The icons matching the search, drawn in the current color. Arrow keys move by one and by a row, Home/End to the ends. */
export function IconPickerGrid({ label = 'Icons', empty, className }: IconPickerGridProps) {
  const { value, color, search, pickIcon } = useIconPicker();
  const names = searchIcons(ICON_NAMES, ICON_CATALOG, search);
  const cells = useRef<Array<HTMLButtonElement | null>>([]);

  if (names.length === 0) {
    return (
      <Txt variant="body-sm" tone="muted" role="status" className={cn('py-6 text-center', className)}>
        {empty ?? `No icons match “${search.trim()}”`}
      </Txt>
    );
  }

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isGridKey(event.key)) return;
    const index = cells.current.findIndex(cell => cell === event.target);
    if (index < 0) return;
    event.preventDefault();
    const target = cellForKey({ index, key: event.key, count: names.length, columns: GRID_COLUMNS });
    if (target !== undefined) cells.current[target]?.focus();
  };

  return (
    <ScrollArea maxHeight="17rem" className={className}>
      <TooltipProvider delay={400}>
        <ToolbarPrimitive.Root
          aria-label={label}
          loopFocus={false}
          onKeyDownCapture={moveFocus}
          className="grid gap-0.5"
          style={{ gridTemplateColumns: `repeat(${GRID_COLUMNS}, minmax(0, 1fr))` }}
        >
          {names.map((name, index) => {
            const { label: iconLabel, Glyph } = ICON_CATALOG[name];
            return (
              <Tooltip key={name}>
                <TooltipTrigger
                  render={
                    <ToolbarPrimitive.Button
                      ref={cell => {
                        cells.current[index] = cell;
                      }}
                      aria-label={iconLabel}
                      aria-pressed={value?.name === name}
                      onClick={() => pickIcon(name)}
                      className={cn(
                        'flex aspect-square cursor-pointer items-center justify-center rounded-xl aria-[pressed=false]:hover:bg-fill-hover',
                        iconSizeClasses.md,
                        ICON_COLOR_STYLES[color].glyph,
                        value?.name === name && ICON_COLOR_STYLES[color].tile,
                        focusRingInset,
                      )}
                    />
                  }
                >
                  <Glyph />
                </TooltipTrigger>
                <TooltipContent>{iconLabel}</TooltipContent>
              </Tooltip>
            );
          })}
        </ToolbarPrimitive.Root>
      </TooltipProvider>
    </ScrollArea>
  );
}

export interface IconPickerClearProps {
  children?: ReactNode;
  className?: string;
}

/** Removes the icon so the host draws its default. Only for hosts that have one. */
export function IconPickerClear({ children = 'Use default icon', className }: IconPickerClearProps) {
  const { value, clear } = useIconPicker();

  return (
    <Button variant="ghost" size="sm" disabled={!value} onClick={clear} className={cn('self-start', className)}>
      {children}
    </Button>
  );
}
