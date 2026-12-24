---
'@mastra/factory': patch
---

Fixed Factory retrying runs that only a person can unblock. A run that fails because a model provider sign-in is missing, or that a processor such as a guardrail or spending limit stops, now waits for a manual retry after the first attempt. Runs that memory stops on a storage failure are still retried.
