---
'@mastra/e2b': patch
'@mastra/platform-workspace': patch
---

Repository templates built with `continueOnSetupFailure` now print one line per repository step to the build log, such as `::mastra-repo-result {"repo":"widgets","step":"clone","status":"ok","path":"/home/user/widgets","url":"https://github.com/acme/widgets"}`. Read the build log to learn which repositories cloned and set up instead of inspecting the image. Each step is now a short call to a helper the template installs first, such as `sh .mastra-sandbox/mastra-repo clone widgets 'https://github.com/acme/widgets'`, so build logs show what each step does. Templates change once, so existing repository templates rebuild.
