import { useCallback } from 'react';

import { useSessionHost } from './SessionHostContext';
import type { SessionHost } from './SessionHostContext';

/**
 * The host's `navigate` for moves a session page makes on its own, which can land after the person asked
 * for another page: a started session opening its thread, a handed-off prompt clearing its route state.
 * A replace is skipped while they are headed elsewhere (`isNavigatingAway`), so it never overrides where
 * they went; a push always goes. Returns whether it navigated.
 */
export function useSessionNavigate() {
  const { navigate, isNavigatingAway } = useSessionHost();
  return useCallback(
    (...[href, options]: Parameters<SessionHost['navigate']>): boolean => {
      if (options?.replace && isNavigatingAway?.()) return false;
      navigate(href, options);
      return true;
    },
    [navigate, isNavigatingAway],
  );
}
