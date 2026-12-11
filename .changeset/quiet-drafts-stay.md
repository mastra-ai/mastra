---
'@mastra/playground-ui': minor
---

Factory session composers now keep what you typed. The text is saved in this browser, so a reload or a switch to another draft no longer loses it, and for a signed-in user neither does a closed tab. Each draft keeps its own text, and the text stays when the first message turns the draft into its thread. Sending the message clears it. A message that fails to send comes back into the composer and is saved again. When the text can't be saved, for example past 50,000 characters, a note above the composer says why and the text stays editable.

Text is saved per signed-in user once the host passes `data.viewer` to the session, and text typed before then is kept. When the host has no sign-in (`authEnabled: false`), the text comes back only in the tab it was typed in. To clear a user's text on sign-out, call `clearDraftsOnLogout` as Studio does:

```ts
import { clearDraftsOnLogout } from '@mastra/playground-ui/domains/agents/chat';

clearDraftsOnLogout(JSON.stringify([client.options.baseUrl, client.options.apiPrefix, userId]));
```

`ChatCommandsProvider` takes an optional `draftKey` to save its text. `useChatCommands` returns `composerRestoring`, true while saved text is read back (sending waits for it), and `composerDraftError`, the reason the text could not be saved or read back. `restoreComposerDraft` is replaced by `takePendingSend`, `dropPendingSend` and `markDraftSent`. `takePendingSend(send)` puts a message that may not have been sent back into the composer, at most once per message, and resolves whether it came back. Its optional second argument tells which messages the server already holds; those are forgotten instead. `dropPendingSend(id)` forgets a message that was sent, so a reload does not give it back. `markDraftSent()` tells that the composer's text was sent, so the messages given back into it are forgotten too. `localUser` from `useChatTranscript` takes an optional fourth argument, the id to show the message under.
