import type { ReactNode } from 'react';
import { ActivityItem } from '../activity';
import type { ActivityAppearance } from '../activity';
import { messagePreview, messagePreviewShowsAll } from './message-preview';
import { Badge } from '@/ds/components/Badge';
import type { BadgeVariant } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { IconBell2 } from '@/ds/icons/central/IconBell2';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';

export interface NotificationActivityProps {
  label: string;
  message: string;
  state?: string;
  icon?: ReactNode;
  priority?: string;
  status?: string;
  pending?: string;
  link?: { href: string; label: string };
  defaultOpen?: boolean;
  /** Badges rendered after the priority, status and pending badges. */
  extraBadges?: ReactNode;
  /** A label shown above the message once opened, e.g. to flag it as untrusted. */
  messageLabel?: string;
  /** `inline` reads like the transcript's other activity lines: their icon size and type, no row surface. */
  appearance?: ActivityAppearance;
}

const priorityBadgeVariants: Partial<Record<string, BadgeVariant>> = {
  urgent: 'red',
  high: 'orange',
  medium: 'blue',
};

export function NotificationActivity({
  label,
  message,
  state = 'notification',
  icon,
  priority,
  status,
  pending,
  link,
  defaultOpen,
  extraBadges,
  messageLabel,
  appearance = 'row',
}: NotificationActivityProps) {
  const lineHoldsMessage = messagePreviewShowsAll(message) && !messageLabel;
  const hasBadges = Boolean(priority || status || pending || extraBadges);

  return (
    <ActivityItem
      appearance={appearance}
      prominent={appearance === 'inline'}
      label={label}
      detail={messagePreview(message)}
      icon={icon ?? <IconBell2 className="text-warning-foreground" aria-hidden />}
      badges={
        hasBadges && (
          <>
            {priority && (
              <Badge size="xs" variant={priorityBadgeVariants[priority]}>
                {priority}
              </Badge>
            )}
            {status && <Badge size="xs">{status}</Badge>}
            {pending && <Badge size="xs">{pending} pending</Badge>}
            {extraBadges}
          </>
        )
      }
      defaultOpen={defaultOpen}
      data-notification-state={state}
      aria-label={`Notification: ${label}`}
    >
      {(!lineHoldsMessage || link) && (
        <div className="flex flex-col gap-2">
          {messageLabel && (
            <Txt variant="caption" tone="muted">
              {messageLabel}
            </Txt>
          )}
          {message && (
            <Txt variant="caption" className="break-words whitespace-pre-wrap">
              {message}
            </Txt>
          )}
          {link && <NotificationLink link={link} message={message} />}
        </div>
      )}
    </ActivityItem>
  );
}

function NotificationLink({
  link,
  message,
}: {
  link: NonNullable<NotificationActivityProps['link']>;
  message: string;
}) {
  return (
    <a
      href={link.href}
      target="_blank"
      rel="noreferrer"
      aria-label={`${link.label}: ${messagePreview(message)}`}
      className="flex w-fit items-center gap-1 text-meta text-muted-foreground hover:text-foreground"
    >
      {link.label}
      <IconSquareArrowTopRight className="size-icon-xs" aria-hidden />
    </a>
  );
}
