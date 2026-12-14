import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Activity, ActivityContent, ActivityHeader, ActivityIcon, ActivityTrigger } from '../activity';
import { presentTool, ToolCallArguments } from '../tool-call';
import { defaultToolApprovalLabels } from './tool-approval-labels';
import type { ToolApprovalLabels } from './tool-approval-labels';
import { Badge } from '@/ds/components/Badge';
import type { BadgeVariant } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconShieldCheck } from '@/ds/icons/central/IconShieldCheck';

type ToolApprovalDecision = 'approved' | 'declined';

const approvalStates = {
  pending: { variant: 'warning', icon: IconShieldCheck },
  approved: { variant: 'success', icon: IconCheckmark2Medium },
  declined: { variant: 'neutral', icon: IconCrossMedium },
} satisfies Record<'pending' | ToolApprovalDecision, { variant: BadgeVariant; icon: LucideIcon }>;

export interface ToolApprovalStatusProps {
  status?: ToolApprovalDecision;
  labels?: Partial<ToolApprovalLabels>;
}

export function ToolApprovalStatus({ status, labels }: ToolApprovalStatusProps) {
  const state = status ?? 'pending';
  const { variant, icon: StatusIcon } = approvalStates[state];
  const label = labels?.[state] ?? defaultToolApprovalLabels[state];
  return (
    <span role="status" className="inline-flex shrink-0">
      <Badge variant={variant} emphasis="subtle" size="sm" icon={<StatusIcon aria-hidden />}>
        {label}
      </Badge>
    </span>
  );
}

export interface ToolApprovalActionsProps {
  onApprove: () => void;
  onDecline: () => void;
  /** Adds "Always allow"; the consumer keeps the tool allowed, then approves this call. */
  onAlwaysAllow?: () => void;
  disabled?: boolean;
  toolName?: string;
  autoFocus?: boolean;
  labels?: Partial<ToolApprovalLabels>;
}

export function ToolApprovalActions({
  onApprove,
  onDecline,
  onAlwaysAllow,
  disabled = false,
  toolName,
  autoFocus = false,
  labels,
}: ToolApprovalActionsProps) {
  const approve = labels?.approve ?? defaultToolApprovalLabels.approve;
  const decline = labels?.decline ?? defaultToolApprovalLabels.decline;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="primary"
        size="sm"
        icon={<IconCheckmark2Medium aria-hidden />}
        aria-label={toolName ? `${approve} ${toolName}` : undefined}
        autoFocus={autoFocus}
        disabled={disabled}
        onClick={onApprove}
      >
        {approve}
      </Button>
      <Button
        type="button"
        size="sm"
        icon={<IconCrossMedium aria-hidden />}
        aria-label={toolName ? `${decline} ${toolName}` : undefined}
        disabled={disabled}
        onClick={onDecline}
      >
        {decline}
      </Button>
      {onAlwaysAllow ? (
        <Button
          type="button"
          size="sm"
          aria-label={toolName ? `Always allow ${toolName}` : undefined}
          disabled={disabled}
          onClick={onAlwaysAllow}
        >
          Always allow
        </Button>
      ) : null}
    </div>
  );
}

export interface ToolApprovalProps extends ToolApprovalActionsProps, ToolApprovalStatusProps {
  toolName: string;
  args?: unknown;
  /** Custom details replace the default argument renderer. */
  children?: ReactNode;
}

export function ToolApproval({ toolName, args, status, labels, children, ...actions }: ToolApprovalProps) {
  const { icon: ToolIcon } = presentTool(toolName, args);

  return (
    <Activity open foldable={false} appearance="row" className="my-2" aria-label={`Tool approval for ${toolName}`}>
      <ActivityTrigger>
        <ActivityHeader className="flex-wrap">
          <ActivityIcon>
            <ToolIcon aria-hidden />
          </ActivityIcon>
          <Txt as="span" variant="caption" tone="muted" font="mono" className="min-w-0 break-all">
            {toolName}
          </Txt>
          <ToolApprovalStatus status={status} labels={labels} />
        </ActivityHeader>
      </ActivityTrigger>
      <ActivityContent>
        {children ?? <ToolCallArguments toolName={toolName} args={args} showFullContent />}
        {!status && <ToolApprovalActions toolName={toolName} labels={labels} {...actions} />}
      </ActivityContent>
    </Activity>
  );
}
