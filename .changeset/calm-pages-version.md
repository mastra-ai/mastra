---
"@mastra/platform": patch
---

`PlatformKnowledge` now follows the hosted instance's `requireExpectedVersion` setting when it uses a project or organization access token. When the instance asks for it, an agent must pass the `expectedVersion` it read to edit, move, merge or delete a page, so it can't replace a change it never saw. Tools with an app token now also describe the version as required.
