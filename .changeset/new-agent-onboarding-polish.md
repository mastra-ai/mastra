---
'@mastra/playground-ui': minor
---

Polished the parts behind new agent onboarding:

- `StepDeck` step titles use the `heading` text role, so a card's title is no longer smaller than the sections inside it.
- `AgentAvatarUpload` only offers formats browsers can shrink (PNG, JPEG, WebP, GIF, AVIF and BMP), instead of failing after someone picks a HEIC.
- `AgentCMSBlocks` takes `canSaveAsPromptBlock={false}` to leave Save as prompt block off each block, for places like a first draft where a shared block would be premature.
- `StepDeck.Step` takes a `description`, shown right under the step's title as part of the card's header.
- `Steps.Step` takes `current`: its marker fills in and it sets `aria-current="step"`, so a step list shows where the person is.
- `ModelPicker` takes `appearance="field"` for forms: a full-width select trigger that opens the same model list as the composer.
- `AgentCMSBlocks` leaves a narrower gutter for its drag handles.
- The managed agents cards (`StepDeck`, `DetailsCard`, the threads card) use the shared raised surface instead of their own rim, and the side drawers use the Drawer's own width.

```tsx
<Steps.Step title="Tools" description="Optional" current />
<StepDeck.Step title="Tools" description="What the agent can use.">…</StepDeck.Step>
<ModelPicker appearance="field" aria-label="Model" providers={providers} value={model} onValueChange={setModel} />
<AgentCMSBlocks items={blocks} onChange={setBlocks} canSaveAsPromptBlock={false} />
```
