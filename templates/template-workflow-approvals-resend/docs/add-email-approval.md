# Add email approval to a workflow

Put `createApprovalStep` between the step that prepares a proposal and any work that needs approval. The step saves the proposal and suspends the run. After the reviewer decides, the original run continues with `approvalId`, `operationDigest`, and a `decision` of `approved` or `declined`.

## Build the workflow

Create `src/mastra/workflows/report-export.ts` with this example. It returns the decision for a proposed report export.

```ts
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { isPostgresText, proposalSchema, type ApprovalProposal } from '../approvals/policy.ts';
import type { ApprovalService } from '../approvals/service.ts';
import { approvalOutputSchema, createApprovalStep } from '../approvals/step.ts';

const workflowId = 'report-export';
const inputSchema = z.object({ reportId: z.string().trim().min(1).max(100).refine(isPostgresText) });

export function createReportExportWorkflow(service: () => ApprovalService, reviewer: { email: string; id?: string }) {
  const prepare = createStep({
    id: 'prepare-export',
    inputSchema,
    outputSchema: proposalSchema,
    execute: async ({ inputData }): Promise<ApprovalProposal> => ({
      reviewerEmail: reviewer.email,
      ...(reviewer.id === undefined ? {} : { reviewerId: reviewer.id }),
      title: 'Review the report export',
      description: 'Approve or decline the proposed report export.',
      details: [{ label: 'Report', value: inputData.reportId }],
      operation: { kind: 'report-export', reportId: inputData.reportId },
      policy: {
        mode: 'confirmation',
        allowAutomaticSubmission: false,
        requireReviewerIdentity: reviewer.id !== undefined,
        expiresInMs: 60 * 60 * 1000,
      },
    }),
  });

  const review = createApprovalStep({ id: 'review-export', workflowId, service });

  return createWorkflow({ id: workflowId, inputSchema, outputSchema: approvalOutputSchema })
    .then(prepare)
    .then(review)
    .commit();
}
```

In [index.ts](../src/mastra/index.ts), import the workflow and replace the existing `new Mastra(...)` block with the following. Keep the existing runtime setup and recovery worker startup. Set the reviewer email to an inbox your Resend sender can reach.

```ts
import { createReportExportWorkflow } from './workflows/report-export.ts';

export const mastra = new Mastra({
  ...runtime.configuration,
  server: runtime.server,
  workflows: {
    ...runtime.configuration.workflows,
    reportExport: createReportExportWorkflow(() => runtime.getApprovals().service, {
      email: 'reviewer@example.com',
    }),
  },
});
```

In Studio, run `report-export` with `{"reportId":"weekly-inventory"}`. Confirm a decision from the email and check the original run for `decision: "approved"` or `decision: "declined"`.

Keep workflow input validation enabled so the approval step applies the proposal schema and its policy defaults.

When you add the actual export, append a step after `review` and update the workflow's output schema to match that step. Execute the export only for an approved decision, using the report ID from the stored operation and the approval ID as your idempotency key. Keep reviewer selection and policy in trusted server configuration. The sample outcome step shows how it checks the recorded decision and deduplicates its simulated effect. [Simulation workflow](../src/mastra/workflows/simulation.ts) · [Approval service](../src/mastra/approvals/service.ts)

## Require a signed-in reviewer

By default, whoever has a valid signed link can use it. To require a matching host account, pass the intended account ID as `reviewer.id` when you register the example workflow. Keep that ID in trusted configuration. It is case-sensitive, has 1–200 characters, and must have no control characters or leading or trailing whitespace. Use `reviewer.email` for delivery.

In `src/mastra/index.ts`, add `approvalRuntimeOptions` to the existing import from `./runtime.ts` and replace the runtime declaration as shown below. Provide `verifyHostSession` from your app. It takes a raw `Request` and returns a verified session with a stable `reviewerId`, or `null`.

```ts
const runtime = composeApprovalRuntime(() => mastra, {
  ...approvalRuntimeOptions(),
  resolveReviewerIdentity: async request => {
    const session = await verifyHostSession(request);
    return session?.reviewerId ?? null;
  },
});
```

The resolver runs when the reviewer opens the link and when the browser submits the decision. Make the session available on `APPROVAL_BASE_URL`. If sign-in needs routes on that origin, serve them through your app's ingress. The packaged ngrok tunnel forwards only approval routes.

Sign in before opening the original email link. If you get a `403` because the session expired, sign in again and reopen the link for a fresh confirmation form. After a successful decision, the request stores `verifiedReviewerId` and the worker can resume the run even after the reviewer signs out.

## Change the proposal or email

Edit [use-cases.ts](../src/mastra/workflows/use-cases.ts) to change the example workflows and [proposals.ts](../src/mastra/workflows/proposals.ts) to change the model or prompt. Edit [email.ts](../src/mastra/approvals/email.ts) to change the email layout. Keep both signed decision links so the reviewer can approve or decline.
