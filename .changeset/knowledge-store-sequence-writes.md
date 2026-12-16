---
'@mastra/core': patch
---

Knowledge stores can now run sequence writes themselves. `KnowledgeStorage` adds `createSequencePage` and `writeSequenceItems`, and the `knowledge_page` and `knowledge_sequence` tools use them to create sequence pages and append, edit and remove items. Stores with transactions get both from their transactions and behave as before. A store without caller-side transactions, such as a hosted one, can report `supportsSequenceWrites` and run the two writes where its data lives, so agents using it can write sequences.
