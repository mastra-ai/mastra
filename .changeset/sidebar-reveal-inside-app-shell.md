---
'@mastra/playground-ui': minor
---

Added a `banner` slot to `AppShell` for full-width rows above the sidebar and the page, such as an install prompt or a server problem. Inside `AppShell`, the mobile sidebar now opens below those rows instead of over the whole screen. The rows dim as the sidebar opens, following a swipe, because their buttons can't be reached until it closes. A sidebar used without `AppShell` still covers the whole screen, as before.

```tsx
<AppShell banner={<InstallBanner />} sidebar={<AppSidebar />} mobileHeader={<MobileHeader />}>
  <Page />
</AppShell>
```

`AppShell` now clears the notch itself under `viewport-fit=cover`, for whichever row is on top. Before, only the open mobile sidebar did, so the page header could sit under the notch. Apps without `viewport-fit=cover` see no change.
