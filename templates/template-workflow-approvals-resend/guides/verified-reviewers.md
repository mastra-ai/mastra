# Require a verified reviewer

Add a reviewer identity resolver when the host needs the intended reviewer to sign in before confirming an emailed action. The resolver receives the raw `Request` on both the link visit and the confirmation submission. Return the opaque account ID from a verified, active host session. Return `null` for a missing, expired or revoked session. Resolve the session server-side using the host's session library.

Use the host's identity integration and ingress to establish a browser session that is available on both requests at `APPROVAL_BASE_URL`. The packaged ngrok policy forwards only approval paths, so the host must provide access to sign-in and callback routes through its own ingress.

Set `reviewerId` from trusted workflow configuration and use the same ID namespace as the resolver. IDs are exact and case-sensitive, have 1–200 characters, and must be free of control characters and leading or trailing whitespace. Use a stable account ID or a host mapping of issuer and subject. Keep email addresses in `reviewerEmail` for delivery and derive the account ID independently of email, request parameters, and display names.

Extend the options passed to `composeApprovalRuntime` in `src/mastra/index.ts`. In this example, `verifyHostSession` comes from host code and returns the account ID after verifying the session.

```ts
const runtime = composeApprovalRuntime(() => mastra, {
  ...approvalRuntimeOptions(),
  resolveReviewerIdentity: async request => {
    const session = await verifyHostSession(request);
    return session?.reviewerId ?? null;
  },
});
```

Import `approvalRuntimeOptions` from `./runtime.ts` alongside `startDevRecoveryWorker`. Register your workflow with Mastra and give its `createApprovalStep` this policy and reviewer information as part of the proposal. The host supplies the `intendedReviewerId` for the operation.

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

The policy and intended reviewer are frozen when the request is staged. Missing identity configuration or a policy that enables automatic submission prevents staging.

Sign in at the public origin before opening the original email link. The link presents an explicit confirmation button when the session matches. If the session becomes invalid before submission, sign in again and reopen the email link to get a new confirmation form. A denied request returns a generic `403`. The template records `verifiedReviewerId` with a successful email decision and queues native resume in the same transaction. Once the decision is recorded, the worker can resume the original run after the reviewer signs out or the server restarts. The trusted local expiry command can still record an operator intervention. Keep reviewer IDs private with the approval data and workflow snapshots. [Operations guide](operations.md)
