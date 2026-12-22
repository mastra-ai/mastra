---
'@mastra/playground-ui': patch
---

Corrected the upgrade notes for the `MessageScroller` hooks removed earlier in this release. They named a replacement for `useMessageScrollerScrollable` and `useOptionalMessageScrollerScrollable`, but those two have none. `MessageScrollerButton` still turns itself on and off, and the `data-scrollable` attribute on the scroller lists the directions it can scroll.

The other two do have one:

- `useMessageScroller`: use `useOptionalMessageScroller`
- `useMessageScrollerVisibility`: use `useOptionalMessageScrollerVisibility`

Both return `undefined` outside a `MessageScrollerProvider`.
