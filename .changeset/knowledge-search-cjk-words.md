---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

Knowledge search now finds Chinese, Japanese and Korean pages from sentences written without spaces. Before, a query such as `发票为什么被退单了` was searched as one long word and matched nothing. Now each run of Chinese, Japanese or Korean characters is split into overlapping two-character words (`发票`, `票为`, …), so a page that contains `发票` and `退单` ranks first. A single character stays one word, punctuation such as `，`, `。` and `（）` is dropped, also where it touches a Latin word, and Latin words and numbers inside or around those runs stay whole, so `API设计 v2` searches `api`, `设计` and `v2`, and `设计（v2）` searches `设计` and `v2`. Queries without these characters are split exactly as before. The 16-word limit applies to the split words, and the 128-character word limit still applies to each space-separated part of the query.
