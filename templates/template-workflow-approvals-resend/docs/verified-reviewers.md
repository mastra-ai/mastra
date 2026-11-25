# Require a verified reviewer

A signed link authorizes whoever holds it by default. To require the intended reviewer to sign in, configure a server-side identity resolver and enable it in the workflow's approval policy.

## Connect the host session

The resolver receives the raw request on both the link visit and the decision submission. Verify the host session and return a stable account ID, or return `null` when there is no active session.

In `src/mastra/index.ts`, import `approvalRuntimeOptions` from `./runtime.ts` alongside `startDevRecoveryWorker`. Pass the resolver to `composeApprovalRuntime`. In this example, `verifyHostSession` comes from your app.

```ts
const runtime = composeApprovalRuntime(() => mastra, {
  ...approvalRuntimeOptions(),
  resolveReviewerIdentity: async request => {
    const session = await verifyHostSession(request);
    return session?.reviewerId ?? null;
  },
});
```

Make the session available at `APPROVAL_BASE_URL`. On a hosted deployment, provide sign-in and callback routes through your app's ingress. For local identity testing, use an ingress that serves those routes as well as approval routes. The packaged ngrok policy forwards approval routes only.

## Set the reviewer in your workflow

Populate `reviewerId` from trusted application configuration using the same account ID as the resolver. The IDs are case-sensitive and accept 1–200 characters without control characters or whitespace at either end. Use `reviewerEmail` for delivery and keep identity tied to the host account.

Pass the proposal to `createApprovalStep` with an explicit confirmation policy.

```ts
const approvalProposal = {
  ...proposalDetails,
  reviewerEmail: 'reviewer@example.com',
  reviewerId: intendedReviewerId,
  policy: {
    mode: 'confirmation',
    requireReviewerIdentity: true,
    allowAutomaticSubmission: false,
    expiresInMs: 60 * 60 * 1000,
  },
};
```

The reviewer and policy are fixed when the request is staged. Identity verification requires a resolver, an intended reviewer ID, and explicit confirmation.

Sign in before opening the original email link. If the session expires before submission, sign in and reopen the link for a fresh confirmation form. A denied request returns `403`. On success, the template stores `verifiedReviewerId` with the decision and queues the original run for resume. The worker can resume it after sign-out or a server restart. The expiry command remains available to trusted operators. [Operations and recovery](operations.md)
