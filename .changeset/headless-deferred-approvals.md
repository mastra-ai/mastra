---
'@mastra/code-sdk': minor
---

Added deferred tool approvals to headless runs, so another process can answer each approval while the run waits.

**Async resolution policies.** `ResolutionPolicy.onToolApproval` may now return a promise. The tool stays parked until it settles, and the `tool_approval_required` event is emitted first so the caller can see what is waiting. Policies that return `'approve'` or `'deny'` directly behave exactly as before.

**Answers file.** `--approvals-file <path>` (or `approvalsFilePolicy(path)`) waits for one JSON line per answer. The run starts with YOLO off under the default permission rules, so reads run while edits, shell commands, and MCP tools wait for an answer, and the project's hooks, MCP servers, and plugins aren't loaded. Only `"approve"` runs a tool; malformed lines are ignored. Suspensions still follow `--permission-mode`.

```sh
mastracode --prompt "Fix the failing test" --output jsonl --approvals-file /tmp/run/approvals.jsonl
# from another process, after reading a tool_approval_required event:
echo '{"toolCallId":"call-1","decision":"approve"}' >> /tmp/run/approvals.jsonl
```
