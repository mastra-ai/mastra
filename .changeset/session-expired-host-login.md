---
'@mastra/playground-ui': minor
---

`SessionExpired` no longer starts the login itself. Pass `onLogIn` to show the **Log in** button: it stays busy while your login runs, and says so if the login can't start. Leave `onLogIn` out where your app can't start a login, and the message shows without the button.

`TraceIntelligenceEntityIndex` takes a `sessionExpired` slot for the same reason: pass your `SessionExpired` with its `onLogIn`. Without the slot, an expired session shows the index's usual load error.

```tsx
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { useSSOLogin } from '@mastra/react/hooks/auth';

function AppSessionExpired() {
  const { mutateAsync: startSSOLogin } = useSSOLogin();

  return (
    <SessionExpired
      onLogIn={async () => {
        const { url } = await startSSOLogin({ redirectUri: window.location.href });
        window.location.href = url;
      }}
    />
  );
}
```
