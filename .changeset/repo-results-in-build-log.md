---
'@mastra/docker': patch
'@mastra/e2b': patch
'@mastra/platform-workspace': patch
---

Repository templates built with `continueOnSetupFailure` now print one line per repository step to the build log, such as `::mastra-repo-result {"repo":"widgets","step":"clone","status":"ok","path":"/home/user/widgets","url":"https://github.com/acme/widgets"}`. Read the build log to learn which repositories cloned and set up instead of inspecting the image. Each step is now a short call to a helper the template installs first, such as `sh .mastra-sandbox/mastra-repo clone widgets 'https://github.com/acme/widgets'`, so build logs show what each step does.

Templates now clone every repository, then check out each pinned commit, then run the setup commands. A push no longer clones again, editing a setup command no longer checks anything out again, and setup commands can use the other repositories. Existing repository templates rebuild once after upgrading.

Docker repository templates built with `continueOnSetupFailure` print the same result line for each setup command.
