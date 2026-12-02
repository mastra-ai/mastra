---
'@mastra/playground-ui': minor
---

`AgentChatFeatures` takes `landing: 'bottom'` to dock an empty thread's greeting and composer at the bottom, where an open thread keeps its composer, instead of centering them. A `DetailsCard` in `ChatLayout` runs the full height of its column and scrolls its sections; elsewhere it keeps the height of its content.

```tsx
import { AgentChatFeaturesProvider } from '@mastra/playground-ui/domains/agents/chat';

<AgentChatFeaturesProvider value={{ ...features, landing: 'bottom' }}>{chat}</AgentChatFeaturesProvider>;
```
