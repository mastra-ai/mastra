---
'@mastra/playground-ui': minor
---

Added the `playground-ui/notice-action` lint rule to `@mastra/playground-ui/oxlint`. It reports a button among a `<Notice>`'s children, which stretches across the whole notice, and a `<Notice.Button>` anywhere outside the `action` prop. Move those buttons into `action`:

```tsx
<Notice
  variant="destructive"
  title="Couldn't load traces"
  action={<Notice.Button onClick={retry}>Try again</Notice.Button>}
>
  <Notice.Message>The request failed.</Notice.Message>
</Notice>
```

Fixed the "Try again" buttons on the older-turns error in thread traces and on the feedback list error stretching across the notice.
