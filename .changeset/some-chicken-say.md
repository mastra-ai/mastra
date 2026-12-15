---
'mastra': patch
---

Deploy commands (`mastra deploy`, `mastra studio deploy`, `mastra server deploy`) no longer pick up `.env.test` or files ending in `.local` (like `.env.local` or `.env.production.local`) when looking for an env file to upload. These files usually hold test or personal machine settings, and they no longer show up in the env file prompt or cause "Multiple env files found" errors with `--yes`. Pass `--env-file` to deploy one of them on purpose:

```sh
mastra deploy --env-file .env.local
```

`mastra deploy --env <name>` still picks `.env.<name>` when it exists, so `--env local` uploads `.env.local`. When no other env file is left, the deploy notice names the skipped files.
