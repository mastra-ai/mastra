---
'@mastra/factory': patch
---

Added `createFactoryPhaseStateProcessor` (`@mastra/factory/rules/phase-processor`), which builds the phase processor for any Factory host. Pass `github` (or `undefined`) and it wires pull request provenance, so a pull request a card's run opens links back to that card on every host that uses it.
