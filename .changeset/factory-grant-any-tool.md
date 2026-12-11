---
'@mastra/factory': minor
---

A board phase can now grant any session tool, not just `source_control_create_change_request`. This covers Factory's source control and Factory tools, the custom tools you pass in the `tools` option, and Mastra Connect tools. Once a phase of a board grants a tool, sessions can call it only for cards in a phase that grants it, and Factory refuses the call elsewhere, naming the phases that do. A tool no phase grants stays open to every phase.

```ts
defineBoard({
  phases: {
    qa: {
      kind: 'working',
      // Before: only 'source_control_create_change_request' was accepted.
      tools: ['source_control_review_change_request', 'deploy_preview'],
      // ...
    },
  },
});
```

Work's Review phase now grants `source_control_review_change_request` and `source_control_request_reviewers`, so the builder can no longer approve its own change request. Existing projects get the same grant on their stored Work board the first time they load, unless an admin already gave Review its own tools.

`GET /web/factory/tools` lists every tool Factory's sessions get, grouped as `source_control`, `factory`, `integration`, `custom` or `connect`, so the phase editor and **Settings → Tools** can offer them.

**Breaking:** `FACTORY_PHASE_TOOLS` and the `FactoryPhaseTool` type are removed. A phase's `tools` is now a list of tool ids. A board defined in code that lists the same id twice, or grants `factory_transition_work_item`, `factory_report_outcome` or `factory_self_review`, no longer loads, nor does one with a tool id longer than 64 characters (model providers refuse such tool names). A stored board that lists an id twice still loads, granting it once. Granting a tool to one phase takes it from every other phase of that board, so grant a tool only where you mean to restrict it.

When several review phases grant `source_control_create_change_request`, the one ending with `factory_self_review` stays the board's self-review, so granting the tool to an earlier review phase no longer moves the self-review there.
