---
'@mastra/playground-ui': minor
'@internal/playground': minor
---

Studio's agent chat now shows the message you're likely to send next as the composer's placeholder, for agents configured with `promptSuggestions` whose runs ask for one through `defaultOptions`. Press Tab in the empty composer to fill it in, then edit or send it. Typing anything else replaces it, and it disappears as soon as a new run starts.

Prompt suggestions are experimental and may change in a minor release.
