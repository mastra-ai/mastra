---
'@mastra/core': patch
---

Fixed `execute_command` masking upstream failures in supported final `... | tail` pipelines on legacy dash. The tool still enables native `pipefail` wherever available. On shells without it, only simple pipelines with literal command names and static redirections are eligible for emulation. Compound commands, shell evaluation and substitutions, and ambiguous descriptor uses (including file descriptors 8 and 9) keep the configured shell's final-stage status. Use the tool's `tail` output option instead of appending `| tail` to preserve a command's exit status without a shell pipeline.
