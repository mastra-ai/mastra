# Customize the workflow

Start with `src/mastra/workflows/use-cases.ts`. Both AI examples follow the same sequence. They prepare a proposal, call `createApprovalStep`, then record the simulated outcome.

| To change                                          | Start here                                                                                                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow steps, reviewer, review mode, or deadline | `src/mastra/workflows/use-cases.ts`. The AI examples get reviewer and policy from trusted configuration through `useCaseConfiguration`.              |
| Model, prompt, or proposal fields                  | `src/mastra/workflows/proposals.ts`. The prompt produces the title, description, and content for the reviewer.                                       |
| Email content and layout                           | `src/mastra/approvals/email.ts`. Render the proposed action and preserve both signed decision links.                                                 |
| Workflow registration or reviewer sessions         | `src/mastra/index.ts` and `src/mastra/bootstrap.ts`. Pass an identity resolver when a workflow requires [verified reviewers](verified-reviewers.md). |

To add a workflow, prepare a proposal with the reviewer, email content, operation payload, and approval policy. Pass it to `createApprovalStep` with the new workflow and step IDs. Add the step that handles the outcome and register the workflow with Mastra. The standalone example in `src/mastra/workflows/simulation.ts` shows the sequence without a model call.

For a real operation, use explicit confirmation, require a verified reviewer as appropriate, and make the effect idempotent by approval ID. The sample outcome ledger shows where to enforce this boundary. Keep the approval step and its persisted decision as the source of authorization.
