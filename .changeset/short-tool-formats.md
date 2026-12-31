---
'@mastra/core': patch
---

Reduced tool input tokens by omitting Zod v4's generated UUID, date and datetime patterns when the format remains. Tool descriptions now specify UUID versions 4, 6 and 7 or a required UTC `Z` suffix where applicable. Local datetimes and fields with explicit time precision keep their patterns. Lazy schemas, recursive references, tuples, intersections, catchall fields and record keys can also retain their patterns.

OpenAI strict tools no longer enforce the omitted regexes during generation. Zod still validates the arguments before execution. Set `strict: false` on the tool or `toolSchemaCompat: false` on the agent to send the original schema without compatibility rewrites.
