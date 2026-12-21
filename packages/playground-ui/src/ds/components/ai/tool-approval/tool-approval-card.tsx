import type { ReactNode } from 'react';
import { presentTool, ToolCallArguments } from '../tool-call';
import { ToolApprovalStatus } from './tool-approval';
import { defaultToolApprovalLabels } from './tool-approval-labels';
import type { ToolApprovalLabels } from './tool-approval-labels';
import { Button } from '@/ds/components/Button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader } from '@/ds/components/Card';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { iconSizeClasses } from '@/ds/icons/icon-size-classes';
import { cn } from '@/lib/utils';

export interface ToolApprovalCardProps {
  toolName: string;
  args?: unknown;
  /** The heading; defaults to the tool's presented name. */
  title?: ReactNode;
  /** Shown before the title, such as the tool's glyph; defaults to the presented tool icon. */
  icon?: ReactNode;
  /** One line under the title saying where the call goes, such as the app and account. */
  meta?: ReactNode;
  /** Controls beside the status, such as a tool row's detail dialogs and task chips. */
  extraInfo?: ReactNode;
  onApprove: () => void;
  onDecline: () => void;
  /** Adds "Always allow"; the consumer keeps the tool allowed, then approves this call. */
  onAlwaysAllow?: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
  labels?: Partial<ToolApprovalLabels>;
  /** Custom details replace the default argument renderer. */
  children?: ReactNode;
}

/**
 * A tool call waiting on a person, set apart from the transcript as a card: what will run, its
 * input, and the decisions under it, with Allow last as the primary choice.
 */
export function ToolApprovalCard({
  toolName,
  args,
  title,
  icon,
  meta,
  extraInfo,
  onApprove,
  onDecline,
  onAlwaysAllow,
  disabled = false,
  autoFocus = false,
  labels,
  children,
}: ToolApprovalCardProps) {
  const presented = presentTool(toolName, args);
  const ToolIcon = presented.icon;
  const approve = labels?.approve ?? defaultToolApprovalLabels.approve;
  const decline = labels?.decline ?? defaultToolApprovalLabels.decline;

  return (
    <Card elevation="flat" role="group" aria-label={`Tool approval for ${toolName}`} className="my-2">
      <CardHeader>
        <Txt as="p" variant="subheading" className="flex min-w-0 items-center gap-2">
          <span className={cn('flex shrink-0 items-center text-subtle-foreground', iconSizeClasses.sm)}>
            {icon ?? <ToolIcon aria-hidden />}
          </span>
          <span className="min-w-0 wrap-break-word">{title ?? presented.label}</span>
        </Txt>
        <CardDescription className="wrap-break-word">{meta ?? toolName}</CardDescription>
        <CardAction>
          {extraInfo}
          <ToolApprovalStatus labels={labels} />
        </CardAction>
      </CardHeader>
      <CardContent>{children ?? <ToolCallArguments toolName={toolName} args={args} showFullContent />}</CardContent>
      <CardFooter className="flex-wrap justify-end">
        {onAlwaysAllow ? (
          <Button
            type="button"
            size="sm"
            aria-label={`Always allow ${toolName}`}
            disabled={disabled}
            onClick={onAlwaysAllow}
          >
            Always allow
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          icon={<IconCrossMedium aria-hidden />}
          aria-label={`${decline} ${toolName}`}
          disabled={disabled}
          onClick={onDecline}
        >
          {decline}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          icon={<IconCheckmark2Medium aria-hidden />}
          aria-label={`${approve} ${toolName}`}
          autoFocus={autoFocus}
          disabled={disabled}
          onClick={onApprove}
        >
          {approve}
        </Button>
      </CardFooter>
    </Card>
  );
}
