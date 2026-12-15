import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { useLocation, useNavigate } from 'react-router';

/** A page that can't load while signed out: signing in comes back to it, like the app's other ways into /signin. */
export function SessionExpiredState() {
  const navigate = useNavigate();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}${location.hash}`;
  return (
    <SessionExpired
      variant="fill"
      onLogIn={async () => {
        await navigate(`/signin?returnTo=${encodeURIComponent(returnTo)}`);
      }}
    />
  );
}
