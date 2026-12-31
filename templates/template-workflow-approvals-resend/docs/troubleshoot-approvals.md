# Troubleshoot approvals

## Follow an approval through the original run

Open the original workflow run in Studio and copy the `approvalId` from the suspended review step. Find the matching `Approval lifecycle` events in the server logs. Use the same ID to inspect the corresponding records in the database when you need more detail.

| What to check                | Where to look                                                                                                                                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resend accepted the email.   | Look for `provider-accepted`. The Resend message ID is stored as `acceptedId` in `approval_notifications`. Check the inbox separately for delivery.                                                                        |
| The decision was saved.      | Look for `decision-recorded` or `operator-intervention-recorded`. In `approval_requests`, `decisionSource` shows whether it came from email or an operator and `decidedAt` shows when it passed the deadline check.        |
| Mastra handled the decision. | Look for `dispatch-result`. Category `resumed` means Mastra consumed the approval step. Category `canceled` means the run was canceled. Check the final workflow result and `approval_outcomes` for the simulated outcome. |

The service checks the email decision deadline immediately before writing under a database lock. A valid decision can commit just after the deadline and remains eligible for dispatch after the link expires. Use lifecycle events for shared diagnostics. Keep the database, run snapshots, and signed links private.

## Resolve an expired request

An unresolved run stays suspended when its link expires. A trusted operator with database access can run one of these commands from the template directory, replacing `<approval-id>` with the approval UUID from Studio.

```sh
npm run approval:resolve -- <approval-id> approve
npm run approval:resolve -- <approval-id> cancel
```

Use the same approval configuration and database as the server. For a local file, set `MASTRA_STORAGE_URL` to its absolute `file:` URL. For a hosted database, run the command from a trusted environment with network access to it. The command records the intervention and queues it without calling OpenAI or Resend.

Keep the server running so its worker can process the intervention. `approve` resumes the run and can record one simulated effect. `cancel` cancels the run without an effect. A repeated command or a request that's already been resolved reports `rejected`.

## Recover after a restart

1. Keep the same database, signing secret, and public origin. Include Mastra's workflow snapshots and the four `approval_*` tables in database backups. Stop the server before copying a local LibSQL database and back up the main file and any SQLite sidecars together.
2. Restart with `npm run dev` or redeploy with the same settings. The worker checks saved approvals at startup and on subsequent passes.
3. Inspect the original run. An unresolved request can still use its original link before the deadline. If the decision was saved before the interruption, the worker checks whether Mastra already consumed the step before retrying. The outcome record prevents duplicate simulated effects.
4. If `approval_dispatches` shows `retry_due`, check `nextAttemptAt`. If it shows `attention_required`, check `errorCategory`. For `checkpoint-incompatible` or `decision-incompatible`, compare the original run, approval step, and saved proposal. Keep the original snapshot available for diagnosis.

Transient dispatch failures retry up to eight total attempts. An incompatible checkpoint or decision stops dispatch. Email retries reuse the original message and idempotency key while the approval and Resend's deduplication period are still active. Investigate ambiguous delivery before sending again. [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)

## Check live email delivery

Use a test inbox and a fictional proposal to test the approval workflow end to end.

For a local run, check that Studio and the workflow start and resume endpoints work locally and are blocked through the approval tunnel before sending email. [Local tunnel settings](configure-environment-and-storage.md#local-tunnel-settings)

For a hosted run, deploy the template to Mastra Platform, set `APPROVAL_BASE_URL` to the hosted Server origin, and run the workflow in the deployed Studio. [Mastra Platform deployment guide](deploy-to-mastra-platform.md)

- For the shared test sender, send from `onboarding@resend.dev` to your Resend account address and confirm that the email renders.
- For a verified sending domain, disable click tracking and inspect both button destinations before opening them. Check that they point directly to your configured review origin. [Resend click tracking](https://resend.com/blog/open-and-click-tracking)
- Approve the deployment plan and decline the publication draft. Check provider acceptance, inbox receipt, and the original run's `protectedEffect`. Expect `true` for approval and `false` for decline.
