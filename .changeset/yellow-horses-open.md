---
"@mastra/core": minor
---

Added Knowledge.retireEmbeddings() to withdraw a dedicated vector generation or exclude a live source at its inspected digest. It resumes without calling the embedder and verifies vector removal by ID before reporting completion. It deletes settled vectors while uploads are pending and waits for their cleanup before reporting completion.
