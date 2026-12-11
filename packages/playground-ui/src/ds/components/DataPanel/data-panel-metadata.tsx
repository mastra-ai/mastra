import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import type { TooltipContentProps } from '@/ds/components/Tooltip';
import { Icon } from '@/ds/icons/Icon';
import { controlSizeClasses } from '@/ds/primitives/control-size';
import { controlStateColorTransition, transitions } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/lib/utils';

export interface DataPanelMetadataProps {
  children: React.ReactNode;
}

/** Row of `Meta` pills next to a `DataPanel.Heading`. Never wraps; overflowing pills are clipped. */
export function DataPanelMetadata({ children }: DataPanelMetadataProps) {
  return <ul className="flex min-w-0 flex-nowrap items-center gap-0.5 overflow-hidden">{children}</ul>;
}

export interface DataPanelMetaProps extends Omit<React.HTMLAttributes<HTMLElement>, 'children' | 'title'> {
  /** Element/component to render as (e.g. a router `Link`). Defaults to `span`. */
  as?: React.ElementType;
  href?: string;
  to?: string;
  /** Prefix icon (bare SVG). */
  icon?: React.ReactNode;
  /** Shown on hover/focus; for a static (non-link) meta a string tooltip also becomes the accessible name. */
  tooltip?: React.ReactNode;
  /**
   * Where the tooltip opens. Defaults to `top`; `bottom` for a row right under a header, whose
   * title and actions a tooltip above would cover.
   */
  tooltipSide?: TooltipContentProps['side'];
  /** No side padding, for a meta that holds a pill of its own (a status `Badge`): the pill's edge is the meta's. */
  flush?: boolean;
  children: React.ReactNode;
  'data-testid'?: string;
}

export function DataPanelMeta({
  as,
  icon,
  tooltip,
  tooltipSide,
  flush = false,
  children,
  className,
  ...props
}: DataPanelMetaProps) {
  const Root = as ?? 'span';
  const isInteractive = Boolean(as || props.href || props.to || props.onClick);

  const hasTooltip = tooltip != null;
  const root = (
    <Root
      aria-label={!isInteractive && typeof tooltip === 'string' ? tooltip : undefined}
      tabIndex={!isInteractive && hasTooltip ? 0 : undefined}
      className={cn(
        // Same box as a `size="sm"` ghost `Button` (e.g. `TraceIdButton`), so pills line up
        // with the heading and the trace ID on the same header row.
        'inline-flex min-w-0 items-center gap-1.5 overflow-hidden rounded-full',
        controlSizeClasses.sm,
        flush ? 'px-0' : 'px-2',
        controlStateColorTransition,
        isInteractive
          ? cn(quietTextHover, 'cursor-pointer hover:bg-fill-subtle active:bg-fill')
          : cn('text-muted-foreground', hasTooltip && 'cursor-help'),
        className,
      )}
      {...props}
    >
      {icon && (
        <Icon size="xs" className={cn('shrink-0 opacity-50 group-hover:opacity-100', transitions.opacity)}>
          {icon}
        </Icon>
      )}
      <span className="min-w-0 truncate">{children}</span>
    </Root>
  );

  return (
    <li className="group flex h-control-sm min-w-0 shrink-0 items-center">
      {!hasTooltip ? (
        root
      ) : (
        <Tooltip>
          <TooltipTrigger render={root} />
          <TooltipContent side={tooltipSide}>{tooltip}</TooltipContent>
        </Tooltip>
      )}
    </li>
  );
}
