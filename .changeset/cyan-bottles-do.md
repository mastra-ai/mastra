---
'@mastra/core': patch
---

Fixed `execute_command` masking upstream failures in supported final `... | tail` pipelines on legacy dash. The tool uses the configured shell and still enables native `pipefail` wherever available. On shells without `pipefail`, pipelines the tool cannot safely rewrite (for example, `case` statements, commented stages, or commands using file descriptors 8 or 9) still report only the final stage's status. Use the tool's `tail` output option instead of appending `| tail` when you need to preserve a command's exit status without a shell pipeline.
