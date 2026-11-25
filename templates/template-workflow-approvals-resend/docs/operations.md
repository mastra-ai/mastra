# Operate and recover approvals

## Inspect the original run

In Studio, open the original workflow run. Copy the `approvalId` from the suspended review step and use it to find the corresponding `Approval lifecycle` events.

| Evidence                                                | What it tells you                                                                                                                                                                |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider-accepted` and `acceptedId`                    | Resend accepted the message. Verify inbox receipt in the email client.                                                                                                           |
| `decision-recorded` or `operator-intervention-recorded` | The decision was saved and native dispatch was queued. Check `decisionSource` for the origin and `decidedAt` for the eligibility timestamp.                                      |
| `dispatch-result`                                       | `resumed` means Mastra consumed the approval step. `canceled` means the original run was canceled. Check the run's final state and `approval_outcomes` for the simulated result. |

Treat the database and suspended run data as private. Use lifecycle events when sharing diagnostics. They omit signed links, addresses, proposal content, and raw errors.

For email decisions, the service checks the deadline after it locks and validates the request, immediately before it writes the decision. The stored `decidedAt` reflects that check, with the request creation time as its lower bound. The transaction can commit after the deadline when the decision passed that check. A committed decision remains eligible for dispatch and recovery after the link expires.

## Resolve an expired request

If the request is unresolved when its email link expires, the original workflow stays suspended. A trusted operator with database access can approve the original run or cancel it.

```sh
npm run approval:resolve -- <approval-id> approve
npm run approval:resolve -- <approval-id> cancel
```

Run one command from the template directory with the server's approval configuration and database target. For a local file, use the same absolute `MASTRA_STORAGE_URL`. For a hosted database, run it from a trusted environment that can reach the database. The command makes no OpenAI or Resend requests.

A successful command saves the intervention and queues dispatch. Keep the server running so its worker can pick it up. `approve` resumes the original run and can record one simulated effect. `cancel` persists native cancellation without an effect. A repeated or competing command reports `rejected`. Only pending requests past their deadline are eligible.

## Recover after interruption

1. Keep the database, signing secret, and public origin. Before copying a local LibSQL database, stop the server and back up the main file and its sidecars together. Include Mastra's workflow snapshots and all four approval collections in database backups.
2. Restart with `npm run dev` locally or redeploy on Mastra Platform with the same settings. The recovery worker reconciles requests once on startup and on subsequent passes.
3. Inspect the original run and correlate events by approval ID. A suspended run keeps its original request. A recorded decision remains queued after a crash. The worker checks whether Mastra already consumed the approval step, and the outcome record prevents duplicate simulated effects.
4. For `retry_due`, check the scheduled retry. For `attention_required`, inspect the category. `checkpoint-incompatible` and `decision-incompatible` require reviewing the original run, step, and proposal before repair. Keep the original snapshot intact during diagnosis.

Dispatch retries stop after eight unsuccessful attempts or when the persisted evidence is incompatible. Email retries reuse the original message and provider key and stop before the request or Resend's deduplication window expires. Investigate ambiguous delivery before sending again.

## Verify live delivery

Use a controlled inbox and a synthetic proposal. The packaged [local tunnel](local.md#configure-email-and-ngrok) forwards only approval routes. Verify that Studio and workflow start and resume endpoints are reachable locally and blocked through the tunnel.

- **Inbox check** with `onboarding@resend.dev`. Send to your Resend account email and confirm that the message renders. In a previous Gmail check, Resend rewrote the shared sender's buttons through tracking redirects.
- **Direct button check** with your verified sending domain. Disable click tracking and inspect both button destinations before opening them. They should point directly to `APPROVAL_BASE_URL`. [Resend click tracking](https://resend.com/blog/open-and-click-tracking)
- **Workflow check**. Approve the deployment plan and decline the publication draft. Check Resend acceptance, inbox receipt, the recorded decisions, and the original run outcomes. Expect one simulated effect for approval and zero for decline.

The deterministic tests exercise HTTP, storage, and provider behavior using controlled endpoints. Use a live check for actual OpenAI access, the public tunnel, and the inboxes and email clients you support.
