---
'@mastra/core': patch
---

Fixed `execute_command` masking upstream failures in supported final `... | tail` pipelines on legacy dash. Non-isolated Unix `LocalSandbox` can opt in with `shell: { path, nativePipefail }`. Use an absolute executable path and specify the capability only when it is known for that exact executable and startup configuration. Native-capable shells run the original source once with `pipefail` enabled. A configured legacy shell needs only one copy of an eligible pipeline, so larger pipelines can be emulated without evaluating their source again.

Emulation is limited to simple final pipelines with literal command names and static redirections, including pipelines split after `|`. Unknown launchers use inline dispatch only when both branches fit the byte budget. Oversized or unsupported pipelines run unchanged after the native guard; without native `pipefail`, they report the final stage's status. Use the tool's `tail` output option instead of appending `| tail` to retain the command's exit status without a shell pipeline.
