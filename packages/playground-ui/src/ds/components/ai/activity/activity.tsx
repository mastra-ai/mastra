import { createContext, useContext, useId, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';

import { useRelativePaths, WorkingDirectoryContext } from './use-relative-paths';
import { ArrivalScope, useArriving } from '@/ds/components/Arrival';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Shimmer } from '@/ds/components/Shimmer';
import { Txt } from '@/ds/components/Txt';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { cn } from '@/lib/utils';

type ActivityStatus = 'idle' | 'running' | 'error';

/** `row` sits on a hover surface; `inline` reads as text beside prose: no surface, no inset, the line lifts on hover. */
type ActivityAppearance = 'row' | 'inline';

interface ActivityContextValue {
  open: boolean;
  foldable: boolean;
  status: ActivityStatus;
  appearance: ActivityAppearance;
  nested: boolean;
  prominent: boolean;
  toggle: () => void;
}

const LIFTS = 'transition-colors motion-reduce:transition-none';
const LIFTS_TO_FOREGROUND = `${LIFTS} group-hover/row:text-foreground group-has-focus-visible/row:text-foreground`;
const LIFTS_TO_MUTED = `${LIFTS} group-hover/row:text-muted-foreground group-has-focus-visible/row:text-muted-foreground`;

const ActivityContext = createContext<ActivityContextValue | undefined>(undefined);

const DefaultAppearanceContext = createContext<ActivityAppearance>('row');

/** Sets the appearance of every `Activity` below it that doesn't set its own, such as `inline` for a whole transcript. */
export function ActivityAppearanceProvider({ value, children }: { value: ActivityAppearance; children: ReactNode }) {
  return <DefaultAppearanceContext value={value}>{children}</DefaultAppearanceContext>;
}

// Stryker disable next-line ArrowFunction: the default callback is intentionally behaviorless.
const noopOpenChange = () => {};

function useActivity() {
  const context = useContext(ActivityContext);
  if (!context) throw new Error('Activity compounds must be rendered within Activity');
  return context;
}

function useInline() {
  return useContext(ActivityContext)?.appearance === 'inline';
}

export interface ActivityProps extends Omit<
  ComponentProps<typeof Collapsible>,
  'defaultOpen' | 'onOpenChange' | 'open'
> {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  foldable?: boolean;
  status?: ActivityStatus;
  appearance?: ActivityAppearance;
  /** Reads at answer size, for the line that leads a run: a 20px icon, the label in `subheading`, the detail in
   * `body`. By default the line is a caption beside the prose. */
  prominent?: boolean;
  /** Rises into place as it mounts (a short fade and a 4px slide), for a line that lands while the run is live.
   * By default it shows at once. */
  appear?: boolean;
}

export function Activity({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange = noopOpenChange,
  foldable = true,
  status = 'idle',
  appearance: appearanceProp,
  prominent = false,
  appear = false,
  className,
  children,
  ...props
}: ActivityProps) {
  const defaultAppearance = useContext(DefaultAppearanceContext);
  const appearance = appearanceProp ?? defaultAppearance;
  const nested = useContext(ActivityContext) !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = controlledOpen ?? (foldable && uncontrolledOpen);
  const statusId = useId();

  const handleOpenChange = (nextOpen: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(nextOpen);
    onOpenChange(nextOpen);
  };

  return (
    <ActivityContext.Provider
      value={{ open, foldable, status, appearance, nested, prominent, toggle: () => handleOpenChange(!open) }}
    >
      <Collapsible
        open={open}
        onOpenChange={handleOpenChange}
        // `--activity-inset`: a row header's start padding, which the content's rail also reads to sit under the icon.
        className={cn(
          'max-w-full min-w-0 [--activity-inset:calc(var(--spacing)*1.5)]',
          appear && 'fade-in-0 slide-in-from-bottom-1 motion-safe:animate-in',
          className,
        )}
        role="group"
        aria-busy={status === 'running'}
        aria-invalid={status === 'error' || undefined}
        aria-describedby={status === 'idle' ? undefined : statusId}
        data-status={status}
        data-appearance={appearance}
        {...props}
      >
        {children}
        <span id={statusId} className="sr-only" aria-live="polite">
          {status === 'running' && 'Running'}
          {status === 'error' && 'Failed'}
        </span>
      </Collapsible>
    </ActivityContext.Provider>
  );
}

export const ActivityTrigger = ({ className, children, ...props }: ComponentProps<'div'>) => {
  const { foldable, appearance } = useActivity();
  const lineId = useId();

  return (
    <div
      className={cn(
        'group/row relative w-full min-w-0 rounded-md transition-colors motion-reduce:transition-none',
        foldable && appearance === 'row' && 'hover:bg-fill',
        className,
      )}
      {...props}
    >
      {foldable && (
        <CollapsibleTrigger
          aria-labelledby={lineId}
          className="absolute inset-0 cursor-pointer rounded-md focus-visible:ring-1 focus-visible:ring-border-focus focus-visible:outline-hidden"
        />
      )}
      <div id={lineId} className={cn(foldable && 'pointer-events-none relative')}>
        {children}
      </div>
    </div>
  );
};

export const ActivityHeader = ({ className, children, ...props }: ComponentProps<'span'>) => {
  const { status, appearance } = useActivity();

  return (
    <Shimmer
      active={status === 'running'}
      className={cn(
        'flex min-w-0 items-center gap-2 py-1',
        appearance === 'inline' ? 'w-fit max-w-full' : 'w-full px-(--activity-inset)',
        className,
      )}
      {...props}
    >
      {children}
    </Shimmer>
  );
};

export const ActivityLeading = ({ className, children, ...props }: ComponentProps<'span'>) => {
  const { foldable, toggle } = useActivity();

  if (!children) return null;

  return (
    <span
      className={cn('pointer-events-auto flex shrink-0 empty:hidden', foldable && 'cursor-pointer', className)}
      onClick={foldable ? toggle : undefined}
      {...props}
    >
      {children}
    </span>
  );
};

export const ActivityIcon = ({ className, ...props }: ComponentProps<'span'>) => {
  const { status, appearance, prominent } = useActivity();

  return (
    <span
      className={cn(
        'flex size-icon-sm shrink-0 items-center justify-center [&_svg]:shrink-0',
        // A prominent icon grows past its box instead of growing the box, so the line keeps its height.
        prominent ? '[&_svg]:size-icon-md' : '[&_svg]:size-icon-sm',
        status === 'error' ? 'text-destructive-foreground' : 'text-subtle-foreground',
        status !== 'error' && appearance === 'inline' && LIFTS_TO_MUTED,
        className,
      )}
      {...props}
    />
  );
};

/** Shared by the label and the detail: one line at full width, cut without an ellipsis by a box that fades it. */
const CLIPPED = 'shrink-0 overflow-hidden whitespace-nowrap text-clip';

export interface ActivityLabelProps extends Omit<ComponentProps<typeof Txt>, 'wrap'> {
  /** Breaks a long label over several lines instead of cutting it. */
  wrap?: boolean;
  /** Never shrinks nor ends in an ellipsis, for a line whose own box clips and fades the words it hides. By default
   * the label is cut with an ellipsis. */
  clip?: boolean;
}

export const ActivityLabel = ({ wrap = false, clip = false, className, ...props }: ActivityLabelProps) => {
  const inline = useInline();
  const prominent = useContext(ActivityContext)?.prominent ?? false;

  return (
    <Txt
      as="span"
      variant={prominent ? 'subheading' : 'caption'}
      tone="muted"
      className={cn(
        clip ? CLIPPED : wrap ? 'min-w-0 break-words' : 'shrink-0 truncate',
        inline ? `max-w-none ${LIFTS_TO_FOREGROUND}` : 'max-w-[55%]',
        className,
      )}
      {...props}
    />
  );
};

/** Paths under the agent's working directory read relative to it, the way the agent itself refers to them. */
export function ActivityWorkingDirectory({ path, children }: { path: string | undefined; children: ReactNode }) {
  return <WorkingDirectoryContext value={path}>{children}</WorkingDirectoryContext>;
}

export interface ActivityDetailProps extends Omit<ComponentProps<typeof Txt>, 'font' | 'wrap'> {
  /** Breaks a long detail over several lines instead of cutting it. */
  wrap?: boolean;
  /** Never shrinks nor ends in an ellipsis, for a line whose own box clips and fades the words it hides. By default
   * the detail shrinks first and is cut with an ellipsis. */
  clip?: boolean;
}

export const ActivityDetail = ({ wrap = false, clip = false, className, children, ...props }: ActivityDetailProps) => {
  const arriving = useArriving();
  const inline = useInline();
  const prominent = useContext(ActivityContext)?.prominent ?? false;
  const relative = useRelativePaths();

  return (
    <Txt
      as="span"
      variant={prominent ? 'body' : 'caption'}
      tone="muted"
      className={cn(
        clip ? CLIPPED : cn('min-w-0', wrap ? 'break-words' : 'truncate'),
        inline && LIFTS_TO_FOREGROUND,
        arriving,
        className,
      )}
      {...props}
    >
      {typeof children === 'string' ? relative(children) : children}
    </Txt>
  );
};

export const ActivitySummary = ({ className, ...props }: ComponentProps<'span'>) => (
  <span className={cn('flex min-w-0 items-center gap-1', className)} {...props} />
);

export interface ActivitySpacerProps extends ComponentProps<'span'> {
  rule?: boolean;
}

export const ActivitySpacer = ({ rule, className, ...props }: ActivitySpacerProps) => {
  const inline = useInline();

  return (
    <span
      aria-hidden
      className={cn(
        'min-w-2 flex-1',
        rule && 'h-px bg-border mask-r-from-[calc(100%-min(100%,160px))]',
        inline && !rule && 'hidden',
        className,
      )}
      {...props}
    />
  );
};

const trailingGaps = {
  icons: 'gap-1',
  text: 'gap-2',
};

export interface ActivityTrailingProps extends ComponentProps<'span'> {
  /** Room between what it holds: `icons` 4px (default), `text` 8px for words and figures side by side, such as a
   * status and its duration. */
  gap?: keyof typeof trailingGaps;
}

export const ActivityTrailing = ({ gap = 'icons', className, ...props }: ActivityTrailingProps) => (
  <span className={cn('flex shrink-0 items-center', trailingGaps[gap], className)} {...props} />
);

export const ActivityDisclosure = ({ className, children, ...props }: ComponentProps<'span'>) => {
  const { open, foldable, nested } = useActivity();

  return (
    <span
      className={cn(
        'flex size-4 shrink-0 items-center justify-center transition-opacity duration-150 motion-reduce:transition-none starting:opacity-0',
        !foldable && 'hidden',
        foldable && nested && 'hidden group-hover/row:flex group-has-focus-visible/row:flex',
        className,
      )}
      {...props}
    >
      <span
        aria-hidden
        className={cn(
          'flex shrink-0 items-center text-subtle-foreground transition duration-150 motion-reduce:transition-none',
          'group-hover/row:text-muted-foreground group-has-focus-visible/row:text-muted-foreground',
          open && 'text-muted-foreground',
          open && children != null && 'rotate-90',
        )}
      >
        {children ?? <DisclosureChevron direction="right" open={open} className="size-3.25" />}
      </span>
    </span>
  );
};

export interface ActivityHeadlineProps extends Omit<ComponentProps<typeof ActivityHeader>, 'children'> {
  leading?: ReactNode;
  icon: ReactNode;
  label: ReactNode;
  detail?: string;
  description?: string;
  wrapDetail?: boolean;
  badges?: ReactNode;
}

export const ActivityHeadline = ({
  leading,
  icon,
  label,
  detail,
  description,
  wrapDetail,
  badges,
  ...props
}: ActivityHeadlineProps) => {
  const { status, appearance } = useActivity();
  const hasBadges = Boolean(badges);
  const labelShrinks = Boolean(description) || (appearance === 'inline' && !detail);

  return (
    <ActivityHeader {...props}>
      <ActivityLeading>{leading}</ActivityLeading>
      <ActivityIcon>{icon}</ActivityIcon>
      <span className={cn('contents', hasBadges && 'flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1')}>
        <ActivityLabel className={cn(labelShrinks && 'max-w-none min-w-0 shrink')}>
          {description || label}
        </ActivityLabel>
        {badges}
        {!description && detail && (
          <ActivityDetail wrap={wrapDetail} className={cn(hasBadges && 'grow basis-40')}>
            {detail}
          </ActivityDetail>
        )}
      </span>
      <ActivitySpacer className={cn(hasBadges && 'flex-none')} />
      {status === 'error' && (
        <ActivityTrailing>
          <IconCrossMedium
            role="img"
            aria-label="Failed"
            className="size-icon-sm shrink-0 text-destructive-foreground"
          />
        </ActivityTrailing>
      )}
      <ActivityDisclosure />
    </ActivityHeader>
  );
};

export interface ActivityContentProps extends ComponentProps<typeof CollapsibleContent> {
  /** Drop the rail and its indent, so the content lines up with the text around the line. */
  flush?: boolean;
  /** For a list of rows that bring their own inset (nested activities on a hover surface): the indent gives that
   * inset back, so a row's text lines up with plain content, and the room above and below tightens to 2px. */
  rows?: boolean;
}

export const ActivityContent = ({
  flush = false,
  rows = false,
  className,
  children,
  ...props
}: ActivityContentProps) => {
  const inline = useInline();

  return (
    <CollapsibleContent className="max-w-full min-w-0" {...props}>
      <div
        className={cn(
          'relative flex max-w-full min-w-0 flex-col',
          rows ? 'py-0.5' : 'py-1.5',
          !flush &&
            "gap-1.5 before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-border before:mask-b-from-[calc(100%-min(40%,80px))] before:content-['']",
          !flush && (rows ? 'pl-[calc(--spacing(4)-var(--activity-inset))]' : 'pr-1 pl-4'),
          // The rail runs under the icon's centre: half the icon's box, after the row header's inset when it has one.
          !flush &&
            (inline
              ? 'ml-[calc(var(--spacing-icon-sm)/2)]'
              : 'ml-[calc(var(--activity-inset)+var(--spacing-icon-sm)/2)]'),
          className,
        )}
      >
        <ArrivalScope>{children}</ArrivalScope>
      </div>
    </CollapsibleContent>
  );
};

export interface ActivityItemProps extends Omit<ActivityProps, 'children' | 'open' | 'onOpenChange' | 'foldable'> {
  icon: ReactNode;
  label: string;
  detail?: string;
  badges?: ReactNode;
  collapsible?: boolean;
  children?: ReactNode;
  'aria-label': string;
}

export function ActivityItem({
  icon,
  label,
  detail,
  badges,
  collapsible = true,
  children,
  ...props
}: ActivityItemProps) {
  const folds = collapsible && Boolean(children);

  return (
    <Activity {...props} foldable={folds} open={collapsible ? undefined : true}>
      <ActivityTrigger>
        <ActivityHeadline icon={icon} label={label} detail={detail} wrapDetail={!folds} badges={badges} />
      </ActivityTrigger>
      {children && <ActivityContent>{children}</ActivityContent>}
    </Activity>
  );
}

export type { ActivityAppearance, ActivityStatus };
