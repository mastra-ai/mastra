---
'@mastra/code-sdk': patch
---


Fixed goals judged with their own judge model failing on deployed hosts. Factory build goals now judge with the session's model and the organization's stored keys, so builds continue on their own instead of pausing after the first turn with "Could not find API key".
