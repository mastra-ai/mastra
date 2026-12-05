---
'@mastra/core': patch
---

`createRunCommandTool` no longer passes all of `process.env` to commands. They get basic variables such as `PATH`, `HOME`, locale and temp dir settings, plus anything you list in the new `env` option:

```ts
createRunCommandTool({
  allowedCommands: ['git'],
  env: { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND },
});
```

The default blocklist now also covers shells and launchers that run another command given as an argument, such as `sh`, `bash`, `env`, `xargs`, `nohup` and `timeout`, and shell builtins such as `command`, `builtin`, `time`, `trap`, `coproc` and `.`, plus the Windows `cmd.exe` builtins and launchers `call`, `start`, `if`, `runas` and `wsl`. These are rejected even if they appear in `allowedCommands`, so an allowlist that included one of them needs to call the target command directly instead. Commands that start with a variable assignment such as `X=1 cmd` are rejected too. On Windows, commands containing `%`, `!` or `^`, or a quoted command name, are rejected unless `allowUnsafeCharacters` is set, because `cmd.exe` would expand or unescape them and could run a different program than the one that was checked (for example `%COMSPEC% /c ...`).
