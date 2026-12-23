import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import type { SessionExpiredProps } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { useSSOLogin } from '@mastra/react/hooks/auth';

export type StudioSessionExpiredProps = Pick<SessionExpiredProps, 'variant'>;

/** The expired session, with a log in button that starts the SSO login and comes back to this page. */
export function StudioSessionExpired({ variant }: StudioSessionExpiredProps) {
  const { mutateAsync: startSSOLogin } = useSSOLogin();

  const logIn = async () => {
    const { url } = await startSSOLogin({ redirectUri: window.location.href });
    window.location.href = url;
  };

  return <SessionExpired variant={variant} onLogIn={logIn} />;
}
