---
'@mastra/playground-ui': patch
---

Added shared card session views to the Factory domain. `CardSessionFrame` shows a card's stage bar and card panel above its session, and `CardDraftView` shows a card's draft when the card has no session yet. Any Factory host can render the card session flow by supplying its own routing, identity and data.

```tsx
import { CardDraftView, CardSessionFrame } from '@mastra/playground-ui/domains/factory/card-session';

<CardSessionFrame draft={draft}>
  <CardDraftView draft={draft} start={start} emptyThreadState={<EmptyThreadState />} />
</CardSessionFrame>;
```
