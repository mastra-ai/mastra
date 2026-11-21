# Operate and recover approvals

## Inspect the original run

Keep Studio local at `http://127.0.0.1:4111`. Find the original run under `ai-deployment`, `ai-content-publishing`, or `simulated-publication`. Its suspended approval step contains `approvalId` and `operationDigest`. Use the approval ID to correlate structured `Approval lifecycle` events. The database contains the proposal and reviewer address; treat it as private application data.

Three observations establish different facts:

- `provider-accepted` and the notification's `acceptedId` establish provider acceptance. They do not establish inbox receipt or a decision.
- `decision-recorded` or `operator-intervention-recorded` establishes the committed decision and queued native dispatch. The approval row records `decisionSource` and `decidedAt`.
- `dispatch-result` with `resumed` establishes consumed approval-step evidence, while `canceled` establishes native persisted cancellation. Check the original run's final state and `approval_outcomes` separately to establish success and the simulated effect.

Lifecycle output contains approval IDs, timestamps, mode, source, decision, and safe categories. It omits signing material, action links, addresses, proposal content, and raw errors. Mastra run state remains the detailed local inspection surface. Keep application and tunnel request capture disabled for signed approval URLs.

## Resolve an expired approval

The deadline is immutable. Expired email links stay invalid, notifications stop, and the workflow stays suspended. The local command accepts exactly one plain-text action:

```sh
npm run approval:resolve -- <approval-id> approve
npm run approval:resolve -- <approval-id> cancel
```

Run one command from the template directory using the same `.env`, working directory, and database target as the server. For file-backed recovery, an absolute `MASTRA_STORAGE_URL=file:/absolute/path/mastra.db` avoids targeting another file. Keep the approval configuration present; neither OpenAI nor Resend is called by this command. The operator needs local project and database access.

A recorded result means the intervention and a single dispatch committed together. Keep `npm run dev` running, or restart it, so its worker reconciles that dispatch. `approve` resumes the original run and can record one simulated effect. `cancel` calls native cancellation and verifies a persisted `canceled` run, with no protected effect. Cancellation keeps the suspended step's evidence for inspection; it does not turn the step into a successful approval.

A repeated or competing command reports `rejected` and exits unsuccessfully. Unexpired, revoked, already resolved, missing, or incompatible requests are ineligible. The command does not change the deadline or revive public links. It never starts a replacement run.

## Recover after interruption

1. Stop `npm run tunnel:approvals` to close public ingress while investigating.
2. Preserve the database, signing secret, and public origin. Stop the server before copying a local SQLite database and all its sidecar files. Retain Mastra snapshots and all four approval collections together.
3. Inspect the original run and approval ID. Restart `npm run dev` against the same database. Its single worker reconciles before traffic and on subsequent cycles.
4. A suspended eligible run keeps its original request and stable provider key. A committed decision or intervention remains queued after a crash. An already consumed approval step is recognized without a second dispatch, and the effect ledger deduplicates the simulated operation by approval ID.
5. Inspect `attention_required` categories. `checkpoint-incompatible` and `decision-incompatible` stop automatic dispatch; do not edit a snapshot, blindly resume, or start a replacement operation. Compare the original workflow, run, step and immutable proposal before deciding how to repair it.
6. Restore ingress only after local state is understood.

`retry_due` means a bounded retry is scheduled. Native dispatch stops after eight unsuccessful attempts or immediately for incompatible evidence. Notification retries preserve the original payload and provider key and stop before either expiry or Resend's deduplication deadline. Ambiguous delivery beyond that window requires investigation; do not reissue automatically. A rollback does not undo a decision or effect.

## Validate local wiring and live delivery

`npm run test:approval-operations` runs the credential-free operations proofs with synthetic proposal and email boundaries. The other `test:*` commands cover storage, signing, notification, HTTP, and use-case regressions. Run `npm run format:check` and `npm run typecheck` after adapting the template.

Use a controlled recipient and synthetic content for live checks. The shared sender `onboarding@resend.dev` is restricted to the Resend account email and can exercise delivery and inbox rendering without a verified sending domain. In the observed Gmail inbox check, its approval buttons were rewritten through Resend click-tracking redirects. Report that result as a synthetic inbox check with tracked links; it does not meet the direct-button smoke condition.

For the direct-button smoke, use your own verified sending domain, disable click tracking in its domain settings, and inspect the delivered button destinations before opening them. They must point directly to the configured approval origin. Resend documents tracking as a domain-level setting; a team without its own verified domain must not assume it can disable tracking for the shared test sender. The send API has no per-message tracking override in its documented parameters. [Resend tracking configuration](https://resend.com/blog/open-and-click-tracking) · [Official sending reference](https://github.com/resend/resend-skills/blob/main/skills/resend/references/sending/overview.md)

Disable local ngrok inspection and account-level Full Capture before either check. Start the packaged tunnel so its HTTPS, method, and approval-path policy is applied. If the assigned domain belongs to a different account than the default ngrok configuration, set `NGROK_CONFIG_FILE=/absolute/path/to/private-ngrok.yml` in `.env`. The launcher passes that file explicitly as one `--config` argument. Keep its credentials private; leave this setting unset to retain ngrok's default configuration. Verify that public Studio, health, workflow start and resume paths are denied while local Studio works. Approve an `ai-deployment` request and decline an `ai-content-publishing` request; independently inspect provider acceptance, inbox rendering, recorded decisions, original run outcomes, and one versus zero protected effects.

Deterministic tests do not establish inbox receipt, email-client rendering, actual ngrok configuration, or live OpenAI access. Record the email clients actually exercised and leave other clients unverified. Live checks require provider credentials, a controlled inbox, ngrok access, and an OpenAI key. Signed links and credentials must remain outside shared evidence.
