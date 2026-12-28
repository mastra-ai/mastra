---
'@mastra/code-sdk': patch
---

Fixed requests that don't stream, such as thread titles, when signed in with ChatGPT. Codex accepts only streamed requests without an output cap, so these are now sent as streamed ones and the reply is collected before it's returned.
