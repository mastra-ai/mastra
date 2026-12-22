import type { ReactNode } from 'react';
import { messagePreview, messagePreviewShowsAll } from './message-preview';
import { SignalLine } from './signal-line';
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
  /** Badges rendered after the priority badge. */
  extraBadges?: ReactNode;
  /** A label shown above the message once opened, e.g. to flag it as untrusted. */
  messageLabel?: string;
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
}: NotificationActivityProps) {
  const lineHoldsMessage = messagePreviewShowsAll(message) && !messageLabel;
  const notes = [status, pending && `${pending} pending`].filter((note): note is string => Boolean(note));

  return (
    <SignalLine
      label={label}
      detail={messagePreview(message)}
      icon={icon ?? <IconBell2 className="text-warning-foreground" aria-hidden />}
      badges={
        (priority || extraBadges) && (
          <>
            {priority && (
              <Badge size="xs" variant={priorityBadgeVariants[priority]}>
                {priority}
              </Badge>
            )}
            {extraBadges}
          </>
        )
      }
      notes={notes}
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
    </SignalLine>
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
