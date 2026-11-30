---
'@mastra/core': patch
---

Fixed `execute_command` masking upstream failures in supported final `... | tail` pipelines on legacy dash. Where native `pipefail` is available, the tool runs the original pipeline with it enabled. On shells without it, only simple final pipelines with literal command names and static redirections are eligible for emulation, including pipelines split after `|`. A pipeline too long to repeat in the dispatch is written once and evaluated, so it keeps its upstream status. Only a pipeline whose single copy would exceed the shell argument byte budget runs unchanged with the native guard. On legacy dash, those oversized pipelines, compound commands, shell evaluation and substitutions, and ambiguous descriptor uses (including file descriptors 8 and 9) keep the configured shell's final-stage status. Use the tool's `tail` output option instead of appending `| tail` to preserve a command's exit status without a shell pipeline.
