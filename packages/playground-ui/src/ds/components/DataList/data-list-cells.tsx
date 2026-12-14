import { Children, cloneElement, isValidElement } from 'react';
import type { ComponentPropsWithoutRef, ElementType, ReactNode } from 'react';
import {
  dataListCellAlignStyles,
  dataListInteractiveCellStyles,
  dataListRowActionRevealStyles,
  dataListStickyStartStyles,
} from './shared';
import type { DataListAlign, DataListSticky } from './shared';
import { Checkbox } from '@/ds/components/Checkbox';
import { textTones } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';
import { formatDate, formatTimestampPrecise } from '@/utils/date-format';
import type { DatePreset } from '@/utils/date-format';
import { getShortId } from '@/utils/id';

export type DataListCellProps = {
  children?: ReactNode;
  className?: string;
  /**
   * HTML element rendered for the cell. Defaults to `span`. Use `'label'` when
   * the cell wraps a labelable control (e.g. a Checkbox), so the whole cell
   * area acts as the click/hover target.
   */
  as?: ElementType;
  /**
   * Pins the cell to the horizontal start edge of the list while the list
   * scrolls sideways.
   */
  sticky?: DataListSticky;
  /** Where the content sits in the column. Give the column's `TopCell` the same `align`. */
  align?: DataListAlign;
  /** Ink of the cell's text. Defaults to `muted`; `ink` for a value that leads the row, `destructive` for an error. */
  tone?: keyof typeof textTones;
  /** Gives every digit the same width, so figures line up down the column. */
  numeric?: boolean;
  /**
   * Typeface for the cell text. `mono` is for genuine code — paths, env values,
   * serialized JSON — and machine identifiers.
   */
  font?: 'sans' | 'mono';
  /**
   * The cell holds a control (a link, a button, a menu or tooltip trigger): it stops clipping its content, so the
   * control's focus ring shows in full. The content has to fit the column.
   */
  interactive?: boolean;
  /**
   * What an empty cell shows. `dash` (default) marks a missing value; `blank` leaves an optional slot (an icon,
   * an action) empty.
   */
  empty?: 'dash' | 'blank';
} & Omit<ComponentPropsWithoutRef<'div'>, 'children' | 'className'>;

export function DataListCell({
  children,
  className,
  as,
  sticky,
  align = 'start',
  tone,
  numeric,
  font = 'sans',
  interactive,
  empty = 'dash',
  ...rest
}: DataListCellProps) {
  const Component = as || 'span';
  return (
    <Component
      className={cn(
        'relative grid max-w-full min-w-0 items-center overflow-hidden text-body-sm whitespace-nowrap text-muted-foreground',
        empty === 'dash' && 'empty:before:text-subtle-foreground empty:before:content-["—"]',
        dataListCellAlignStyles[align],
        tone && textTones[tone],
        numeric && 'tabular-nums',
        font === 'mono' && 'font-mono',
        sticky === 'start' && dataListStickyStartStyles,
        interactive && dataListInteractiveCellStyles,
        className,
      )}
      {...rest}
    >
      {children}
    </Component>
  );
}

/**
 * Trailing cell for row actions, revealed on row hover or keyboard focus.
 * Sits beside a `DataList.RowButton` inside a `DataList.RowWrapper`.
 */
export function DataListActionsCell({ children, className, ...rest }: DataListCellProps) {
  return (
    <DataListCell className={className} {...rest}>
      <span
        className={cn(
          'flex w-full items-center justify-end gap-1 pr-3 transition-opacity duration-200',
          dataListRowActionRevealStyles,
        )}
      >
        {children}
      </span>
    </DataListCell>
  );
}

const dataListTruncateContentStyles =
  'block min-w-0 max-w-full truncate [&>*]:min-w-0 [&>*]:max-w-full [&>*]:overflow-hidden [&>*]:text-ellipsis [&>*]:whitespace-nowrap';
const dataListTruncateContentDashStyles = 'empty:before:content-["—"] empty:before:text-subtle-foreground';
const dataListInlineTextTruncateStyles = 'min-w-0 flex-1 truncate';

function DataListInlineText({ children }: { children: string | number }) {
  return <span className={dataListInlineTextTruncateStyles}>{children}</span>;
}

function DataListTruncatedTextNodes({ children }: { children: ReactNode }) {
  return Children.map(children, child => {
    if (typeof child === 'string' || typeof child === 'number') {
      return <DataListInlineText>{child}</DataListInlineText>;
    }

    return child;
  });
}

function DataListTruncatedCellContent({ children }: { children: ReactNode }) {
  return Children.map(children, child => {
    if (!isValidElement<{ children?: ReactNode; className?: string }>(child) || typeof child.type !== 'string') {
      return child;
    }

    return cloneElement(child, {
      className: cn('max-w-full min-w-0 overflow-hidden', child.props.className),
      children: <DataListTruncatedTextNodes>{child.props.children}</DataListTruncatedTextNodes>,
    });
  });
}

export type DataListTextCellProps = DataListCellProps;

/** A cell of text on one line, cut with an ellipsis when it outgrows its column. */
export function DataListTextCell({ children, empty = 'dash', ...rest }: DataListTextCellProps) {
  return (
    <DataListCell empty={empty} {...rest}>
      <span className={cn(dataListTruncateContentStyles, empty === 'dash' && dataListTruncateContentDashStyles)}>
        <DataListTruncatedCellContent>{children}</DataListTruncatedCellContent>
      </span>
    </DataListCell>
  );
}

export function DataListNameCell({ children, className }: DataListCellProps) {
  return (
    <DataListCell className={cn('text-left text-label text-foreground', className)}>
      <span className={cn(dataListTruncateContentStyles, dataListTruncateContentDashStyles)}>
        <DataListTruncatedCellContent>{children}</DataListTruncatedCellContent>
      </span>
    </DataListCell>
  );
}

export function DataListDescriptionCell({ children, className }: DataListCellProps) {
  return (
    <DataListCell className={className}>
      <span className={cn(dataListTruncateContentStyles, dataListTruncateContentDashStyles)}>
        <DataListTruncatedCellContent>{children}</DataListTruncatedCellContent>
      </span>
    </DataListCell>
  );
}

export type DataListRowHeaderCellProps = Omit<DataListCellProps, 'sticky'>;

export function DataListRowHeaderCell({ children, className, ...rest }: DataListRowHeaderCellProps) {
  return (
    <DataListCell
      sticky="start"
      className={cn(
        'data-list-row-header -ml-3 w-auto max-w-none px-3 text-left text-label text-foreground',
        className,
      )}
      {...rest}
    >
      <span className={cn(dataListTruncateContentStyles, dataListTruncateContentDashStyles, 'relative z-10 w-full')}>
        <DataListTruncatedCellContent>{children}</DataListTruncatedCellContent>
      </span>
    </DataListCell>
  );
}

export type DataListNumberCellProps = DataListCellProps & {
  /**
   * Emphasizes the value with the ink tone and the label role — use for the
   * primary metric in a row (e.g. a total or headline number).
   */
  highlight?: boolean;
};

/**
 * Numeric cell with tabular figures, aligned to the end by default, for metric
 * and summary tables. Pass `highlight` for the emphasized column.
 */
export function DataListNumberCell({
  children,
  className,
  highlight,
  align = 'end',
  ...rest
}: DataListNumberCellProps) {
  return (
    <DataListCell align={align} numeric className={cn(highlight && 'text-label text-foreground', className)} {...rest}>
      {children}
    </DataListCell>
  );
}

export interface DataListIdCellProps {
  id: string;
}

export function DataListIdCell({ id }: DataListIdCellProps) {
  return <DataListCell className="tracking-wide text-muted-foreground">{getShortId(id)}</DataListCell>;
}

export interface DataListSelectCellProps {
  checked: boolean;
  /**
   * Called when the checkbox is clicked. Receives the click event's `shiftKey`
   * so callers can implement range-select. The cell stops the click from
   * reaching the host row, so the row's `onClick` doesn't fire.
   */
  onToggle: (shiftKey: boolean) => void;
  /** Disable the checkbox, e.g. while a selection mutation is in flight. */
  disabled?: boolean;
  'aria-label'?: string;
}

export function DataListSelectCell({ checked, onToggle, disabled, ...rest }: DataListSelectCellProps) {
  return (
    <DataListCell
      as="label"
      align="center"
      interactive
      className={cn('size-8 self-center px-0', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}
      onClick={e => e.stopPropagation()}
      // A shift-click selects a range of rows, not the text between them.
      onMouseDown={e => {
        if (e.shiftKey) e.preventDefault();
      }}
      data-selected={checked || undefined}
    >
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={() => {}} // no-op: selection handled by onClick to capture shiftKey
        // The click still has to bubble to the cell above, which is what keeps it
        // off the host row. Base UI withholds this handler while disabled.
        onClick={e => {
          // The shift-mousedown above is prevented, so focus has to be moved here.
          e.currentTarget.focus();
          onToggle(e.shiftKey);
        }}
        aria-label={rest['aria-label']}
      />
    </DataListCell>
  );
}

export interface DataListDateCellProps {
  timestamp: Date | string;
}

/** Compact date cell — `Today`, `May 19` or `May 19, 2025`. */
export function DataListDateCell({ timestamp }: DataListDateCellProps) {
  return <DataListCell className="text-muted-foreground">{formatDate(timestamp, 'date')}</DataListCell>;
}

export interface DataListCreatedCellProps {
  timestamp: Date | string;
  /** Visible format. The hover title always shows the full date and time. */
  preset?: Extract<DatePreset, 'date-time-seconds' | 'day-time-seconds'>;
}

/** Locale-aware date and time cell with second precision. */
export function DataListCreatedCell({ timestamp, preset = 'date-time-seconds' }: DataListCreatedCellProps) {
  return (
    <DataListCell className="text-muted-foreground tabular-nums" title={formatDate(timestamp, 'date-time-seconds')}>
      {formatDate(timestamp, preset)}
    </DataListCell>
  );
}

export interface DataListTimeCellProps {
  timestamp: Date | string;
}

export function DataListTimeCell({ timestamp }: DataListTimeCellProps) {
  return (
    <DataListCell className="flex text-muted-foreground tabular-nums">
      {formatTimestampPrecise(timestamp, { withDate: false })}
    </DataListCell>
  );
}
