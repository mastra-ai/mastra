import { SessionExpiredLogInButton } from './session-expired-log-in-button';
import type { SessionExpiredLogInButtonProps } from './session-expired-log-in-button';
import { EmptyState } from '@/ds/components/EmptyState';
import type { EmptyStateProps } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { IconClockSnooze } from '@/ds/icons/central/IconClockSnooze';

export type SessionExpiredProps = {
  variant?: EmptyStateProps['variant'];
  /** The host's login. Without it, the message shows no log in button. */
  onLogIn?: SessionExpiredLogInButtonProps['onLogIn'];
};

/** A full page or tab (`fill`) gets the drawing beside the text; a panel (`inline`) a small clock. */
export function SessionExpired({ variant, onLogIn }: SessionExpiredProps) {
  const fill = variant === 'fill';
  return (
    <EmptyState
      variant={variant}
      layout={fill ? 'split' : 'stacked'}
      iconSlot={fill ? <EmptyStateArt name="locked" /> : <IconClockSnooze />}
      titleSlot="Session Expired"
      descriptionSlot="Your session has expired. Please log in again to continue."
      actionSlot={onLogIn ? <SessionExpiredLogInButton onLogIn={onLogIn} /> : undefined}
    />
  );
}
