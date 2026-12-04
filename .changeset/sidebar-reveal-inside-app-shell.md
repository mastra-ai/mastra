---
'@mastra/playground-ui': patch
---

The mobile sidebar now opens inside `AppShell` instead of over the whole screen. Anything an app renders above the shell, like a banner, stays visible while the sidebar is open, the same way the page stays below it. The sidebar also no longer paints its own background: it shows the app's background behind the shell, like the page does.

The sidebar no longer pads its top for the notch. Apps that set `viewport-fit=cover` now clear it once on the frame around `AppShell`, which covers banners, the page, and the sidebar alike.

Before, the sidebar panel padded itself:

```tsx
<AppShell>…</AppShell>
```

After, the frame pads:

```tsx
<div className="flex h-dvh flex-col pt-[env(safe-area-inset-top)]">
  <AppShell>…</AppShell>
</div>
```

Apps without `viewport-fit=cover` have no top inset and need no change.
