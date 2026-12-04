---
'@mastra/playground-ui': patch
---

The mobile sidebar now opens inside `AppShell` instead of over the whole screen. Anything an app renders above the shell, like a banner, stays visible while the sidebar is open, the same way the page stays below it.

The sidebar no longer pads its top for the notch. Like the page, it relies on the app frame around `AppShell` to clear it. Apps that set `viewport-fit=cover` should pad their outer frame with `env(safe-area-inset-top)`.
