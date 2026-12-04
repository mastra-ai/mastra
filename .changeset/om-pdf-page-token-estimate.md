---
'@mastra/memory': patch
---

Observational Memory now estimates PDF attachments by page count instead of file size. A one-page 1 MB drawing used to count as about 260,000 tokens with OpenAI and unknown providers, so a single PDF could force a blocking observation that dropped it from context. PDFs now count about 1,300 tokens per page for OpenAI and unknown providers, 1,500 for Anthropic and 258 for Google. Page counts are read from the PDF itself, including PDFs that keep pages in compressed object streams. When a PDF can't be read, one page per 100 KB is assumed. Token estimates cached with the old size-based method are recalculated.
