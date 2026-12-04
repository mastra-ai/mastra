---
'@mastra/core': minor
---

Added the account-switch message part to `@mastra/core/llm/reasoning`. Mastra Code and Factory store this part in a message when a request moves to another subscription of the same provider. `parseAccountSwitchPart` reads it from a stored message and `accountSwitchNoticeText` returns the one-line notice, so every transcript words the switch the same way.

```ts
import { ACCOUNT_SWITCH_PART_TYPE, accountSwitchNoticeText, parseAccountSwitchPart } from '@mastra/core/llm/reasoning';

if (part.type === ACCOUNT_SWITCH_PART_TYPE) {
  const data = parseAccountSwitchPart(part.data);
  // Switched Codex account: work@example.com → home@example.com (rate limit)
  if (data) console.log(accountSwitchNoticeText(data));
}
```
