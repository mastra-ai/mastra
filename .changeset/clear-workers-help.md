---
'mastra': patch
---

Clarified `mastra deploy --workers` in `--help`. It now says the flag only applies when the build enables workers, that `dedicated` requires `REDIS_URL`, and which mode is used when the flag is omitted: in-process without `REDIS_URL`, dedicated when the environment already has a worker service or with `--yes`/headless deploys, and a prompt otherwise.
