import { createContext, useContext } from 'react';
import type { ComponentProps, ReactNode } from 'react';

import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { CollapsibleBox, DEFAULT_COLLAPSED_HEIGHT, useCollapsibleBox } from '@/ds/components/CollapsibleBox';
import type { CollapsibleBoxState } from '@/ds/components/CollapsibleBox';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { useOptionalMessageScroller } from '@/ds/components/MessageScroller';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { IconExpand45 } from '@/ds/icons/central/IconExpand45';
import { IconMinimize45 } from '@/ds/icons/central/IconMinimize45';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { Icon } from '@/ds/icons/Icon';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

const PlanContext = createContext<CollapsibleBoxState | null>(null);

const usePlanContext = () => {
  const context = useContext(PlanContext);

  if (!context) {
    throw new Error('Plan compound components must be rendered inside <Plan>.');
  }

  return context;
};

export interface PlanProps extends ComponentProps<'div'> {
  collapsedHeight?: number;
}

export function Plan({ children, collapsedHeight = DEFAULT_COLLAPSED_HEIGHT, className, ...props }: PlanProps) {
  const box = useCollapsibleBox({ collapsedHeight });
  const scroller = useOptionalMessageScroller();
  // Every way of expanding the plan (its button, its fade) comes through here. In a chat
  // that follows its end, keep the plan's start in view instead of riding its growth down.
  const setExpanded = (expanded: boolean) => {
    if (expanded && !box.isExpanded) scroller?.stopFollowing();
    box.setExpanded(expanded);
  };
  const contextValue: CollapsibleBoxState = {
    ...box,
    setExpanded,
    toggleExpanded: () => setExpanded(!box.isExpanded),
  };

  return (
    <PlanContext.Provider value={contextValue}>
      <div data-slot="plan" className={cn('w-full overflow-hidden rounded-xl bg-card', className)} {...props}>
        {children}
      </div>
    </PlanContext.Provider>
  );
}

export type PlanHeaderProps = ComponentProps<'div'>;

export function PlanHeader({ children, className, ...props }: PlanHeaderProps) {
  return (
    <div
      data-slot="plan-header"
      className={cn('flex min-h-10 items-center justify-between gap-3 px-4 pt-3', className)}
      {...props}
    >
      {children}
    </div>
  );
}

export type PlanLabelProps = ComponentProps<'div'>;

export function PlanLabel({ children = 'Plan', className, ...props }: PlanLabelProps) {
  return (
    <div data-slot="plan-label" className={cn('flex min-w-0 items-center gap-2', className)} {...props}>
      <Icon size="xs" className="text-muted-foreground">
        <IconClipboard2 />
      </Icon>
      <Txt as="span" variant="caption" tone="muted">
        {children}
      </Txt>
    </div>
  );
}

export type PlanHeaderActionsProps = ComponentProps<'div'>;

export function PlanHeaderActions({ children, className, ...props }: PlanHeaderActionsProps) {
  return (
    <div data-slot="plan-header-actions" className={cn('flex shrink-0 items-center gap-1', className)} {...props}>
      {children}
    </div>
  );
}

export type PlanStatusProps = Omit<ComponentProps<typeof Badge>, 'icon' | 'indicator' | 'size'>;

export function PlanStatus({ children, variant = 'neutral', ...props }: PlanStatusProps) {
  return (
    <Badge {...props} variant={variant} size="xs" indicator="dot">
      {children}
    </Badge>
  );
}

export interface PlanCopyButtonProps extends Omit<
  ComponentProps<typeof Button>,
  'aria-label' | 'children' | 'onClick' | 'size' | 'tooltip' | 'type' | 'variant'
> {
  content: string;
}

export function PlanCopyButton({ content, ...props }: PlanCopyButtonProps) {
  const { isCopied, handleCopy } = useCopyToClipboard({
    text: content,
    copiedDuration: 1500,
    showToast: false,
  });

  return (
    <Button
      {...props}
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip="Copy plan"
      aria-label="Copy plan"
      onClick={handleCopy}
    >
      {isCopied ? <IconCheckmark2Medium /> : <IconSquareBehindSquare1 />}
    </Button>
  );
}

export type PlanBodyProps = ComponentProps<'div'>;

export function PlanBody({ children, className, ...props }: PlanBodyProps) {
  return (
    <div data-slot="plan-body" className={cn('p-4', className)} {...props}>
      {children}
    </div>
  );
}

export type PlanIntroProps = ComponentProps<'div'>;

export function PlanIntro({ children, className, ...props }: PlanIntroProps) {
  return (
    <div data-slot="plan-intro" className={cn('mb-4 space-y-1', className)} {...props}>
      {children}
    </div>
  );
}

export interface PlanTitleProps extends Omit<ComponentProps<typeof Txt<'h3'>>, 'as' | 'children' | 'variant'> {
  children: ReactNode;
}

export function PlanTitle({ children, className, ...props }: PlanTitleProps) {
  return (
    <Txt {...props} as="h3" variant="heading" tone="ink" className={className}>
      {children}
    </Txt>
  );
}

export interface PlanPathProps extends Omit<
  ComponentProps<typeof Txt<'p'>>,
  'as' | 'children' | 'font' | 'title' | 'variant'
> {
  children: string;
}

const getFileName = (path: string) => {
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? path;
};

export function PlanPath({ children, className, ...props }: PlanPathProps) {
  return (
    <Txt
      {...props}
      as="p"
      variant="meta"
      tone="muted"
      font="mono"
      title={children}
      className={cn('max-w-full truncate overflow-hidden', className)}
    >
      {getFileName(children)}
    </Txt>
  );
}

export type PlanMainProps = ComponentProps<'div'>;

export function PlanMain({ children, className, ...props }: PlanMainProps) {
  return (
    <div data-slot="plan-main" className={cn('relative', className)} {...props}>
      {children}
    </div>
  );
}

export interface PlanContentProps extends Omit<ComponentProps<'div'>, 'children'> {
  children: string;
}

export function PlanContent({ children, ...props }: PlanContentProps) {
  const state = usePlanContext();

  return (
    <CollapsibleBox data-slot="plan-content" state={state} {...props}>
      <div className="[&_code]:bg-muted [&_h1]:text-title [&_h2]:text-heading [&_h3]:text-subheading [&_p]:text-body">
        <MarkdownRenderer>{children}</MarkdownRenderer>
      </div>
    </CollapsibleBox>
  );
}

export interface PlanFileProps extends Omit<ComponentProps<'div'>, 'children'> {
  children: string;
}

export function PlanFile({ children, className, ...props }: PlanFileProps) {
  return (
    <div data-slot="plan-file" className={className} {...props}>
      <Txt as="p" variant="meta" tone="muted" className="mb-2">
        Plan file
      </Txt>
      <Txt as="p" variant="caption" tone="ink" font="mono" className="break-all">
        {children}
      </Txt>
    </div>
  );
}

export type PlanControlsProps = ComponentProps<'div'>;

export function PlanControls({ children, className, ...props }: PlanControlsProps) {
  const hasActions = Boolean(children);

  return (
    <div
      data-slot="plan-controls"
      className={cn('relative z-10 mt-4 flex justify-center empty:hidden', className)}
      {...props}
    >
      {hasActions ? (
        <div className="grid w-full max-w-sm grid-cols-[1fr_auto_1fr] items-center gap-2 px-8">{children}</div>
      ) : (
        <PlanExpandButton />
      )}
    </div>
  );
}

export type PlanActionGroupProps = ComponentProps<'div'> & {
  /** `end` packs the group's buttons against the end edge (the confirming pair of a footer). Defaults to `start`. */
  align?: 'start' | 'end';
};

export function PlanActionGroup({ children, align = 'start', className, ...props }: PlanActionGroupProps) {
  return (
    <div
      data-slot="plan-action-group"
      className={cn('flex gap-2 empty:hidden', align === 'end' ? 'justify-end' : 'justify-start', className)}
      {...props}
    >
      {children}
    </div>
  );
}

export type PlanExpandButtonProps = Omit<
  ComponentProps<typeof Button>,
  'aria-label' | 'children' | 'onClick' | 'size' | 'type'
>;

export function PlanExpandButton({ className, variant = 'default', ...props }: PlanExpandButtonProps) {
  const { isExpanded, isClipped, toggleExpanded } = usePlanContext();

  // Nothing to expand: the collapsed card already shows the whole plan.
  if (!isClipped && !isExpanded) return null;

  return (
    <Button
      {...props}
      className={cn('shrink-0 whitespace-nowrap', className)}
      type="button"
      variant={variant}
      size="sm"
      aria-label={isExpanded ? 'Collapse plan' : 'Expand plan'}
      onClick={toggleExpanded}
      icon={isExpanded ? <IconMinimize45 /> : <IconExpand45 />}
    >
      {isExpanded ? 'Collapse plan' : 'Expand plan'}
    </Button>
  );
}
