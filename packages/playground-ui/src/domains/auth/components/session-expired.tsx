import { SessionExpiredLogInButton } from './session-expired-log-in-button';
import type { SessionExpiredLogInButtonProps } from './session-expired-log-in-button';
import { EmptyState } from '@/ds/components/EmptyState';
import type { EmptyStateProps } from '@/ds/components/EmptyState';
import { IconClockSnooze } from '@/ds/icons/central/IconClockSnooze';

export type SessionExpiredProps = {
  variant?: EmptyStateProps['variant'];
  /** The host's login. Without it, the message shows no log in button. */
  onLogIn?: SessionExpiredLogInButtonProps['onLogIn'];
};

export function SessionExpired({ variant, onLogIn }: SessionExpiredProps) {
  return (
    <EmptyState
      variant={variant}
      iconSlot={<IconClockSnooze />}
      titleSlot="Session Expired"
      descriptionSlot="Your session has expired. Please log in again to continue."
      actionSlot={onLogIn ? <SessionExpiredLogInButton onLogIn={onLogIn} /> : undefined}
    />
  );
}
