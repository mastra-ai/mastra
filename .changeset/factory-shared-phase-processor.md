---
'@mastra/factory': patch
---

Added `createFactoryPhaseStateProcessor` (`@mastra/factory/rules/phase-processor`), which builds the phase processor for any Factory host. Pass `github` (or `undefined`) and it wires pull request provenance, so a pull request a card's run opens links back to that card on every host that uses it.

```ts
import { createFactoryPhaseStateProcessor } from '@mastra/factory/rules/phase-processor';

const processor = createFactoryPhaseStateProcessor({
  configVersion,
  storage: workItemsStorage,
  boards,
  // Pass `undefined` when the host has no GitHub integration; provenance is then not recorded.
  github: { integration: githubIntegration, sourceControl: sourceControlStorage, integrations: integrationStorage },
});
```
