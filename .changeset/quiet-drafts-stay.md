---
'@mastra/playground-ui': minor
---

Factory session composers now keep what you typed. The text is saved in this browser, so a reload or a switch to another draft no longer loses it, and for a signed-in user neither does a closed tab. Each draft keeps its own text, and the text stays when the first message turns the draft into its thread. Sending the message clears it. A message that fails to send comes back into the composer and is saved again.

Text is saved per signed-in user once the host passes `data.viewer` to the session, and text typed before then is kept. When the host has no sign-in (`authEnabled: false`), the text comes back only in the tab it was typed in. To clear a user's text on sign-out, call `clearDraftsOnLogout` as Studio does:

```ts
import { clearDraftsOnLogout } from '@mastra/playground-ui/domains/agents/chat';

clearDraftsOnLogout(JSON.stringify([client.options.baseUrl, client.options.apiPrefix, userId]));
```

`ChatCommandsProvider` takes an optional `draftKey` to save its text. `useChatCommands` returns `composerRestoring`, which is true while saved text is read back, and sending waits for it. `restoreComposerDraft` now resolves to whether the text was saved.
