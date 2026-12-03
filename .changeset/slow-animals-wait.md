---
'@mastra/pg': patch
---

Fixed storage v2 runs on Postgres writing the whole workflow step graph again on every run update. The graph now lives in its own `step_graph` column of `mastra_workflow_runs` and is stored again only when it changes, so a durable agent run writes far less to the database ([#32427](https://github.com/mastra-ai/mastra/issues/32427)).\\n\\n`init()` adds the column to existing tables. If you run with `disableInit` and apply the output of `exportSchemas()` yourself, apply it again before deploying: it now adds the column.\\n\\nUpdate every instance that shares the database at the same time. An older `@mastra/pg` reading a run written by this version sees an empty step graph for it: Studio shows no graph for that run, and canceling it does not find its nested runs.
