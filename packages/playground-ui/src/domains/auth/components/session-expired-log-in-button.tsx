import { useState } from 'react';

import { Button } from '@/ds/components/Button';
import { IconArrowBoxRight } from '@/ds/icons/central/IconArrowBoxRight';
import { toast } from '@/lib/toast';

export interface SessionExpiredLogInButtonProps {
  /** Starts the login and sends the browser to the sign-in page. A rejection says the login could not start. */
  onLogIn: () => Promise<void>;
}

/** Stays busy once the login starts: a login that succeeds leaves the page. */
export function SessionExpiredLogInButton({ onLogIn }: SessionExpiredLogInButtonProps) {
  const [isLoggingIn, setLoggingIn] = useState(false);

  const logIn = async () => {
    setLoggingIn(true);
    try {
      await onLogIn();
    } catch {
      setLoggingIn(false);
      toast.error('Could not start the login. Try again.');
    }
  };

  return (
    <Button icon={<IconArrowBoxRight />} variant="default" onClick={() => void logIn()} loading={isLoggingIn}>
      Log in
    </Button>
  );
}
