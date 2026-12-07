---
'@mastra/observability': patch
'@mastra/inngest': patch
'@mastra/core': patch
---

Agents on the durable and evented engines now keep their system messages, tool metadata and agent run span once per run. Before, every step of a turn carried a copy, in what the step published and in what it stored. In a turn of six model steps on a 300 KB thread, the workflow events went from 27 MB to 21 MB. Runs started before this change finish as before.\\n\\nPart of #26684.
