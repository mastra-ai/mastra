---
'@mastra/factory': minor
---

Organizations using Platform GitHub can now move onto the GitHub app on Mastra Connect.

**Switching to the GitHub app.** In **Settings → Source control**, an organization admin installs the GitHub app on each GitHub account Factory uses, then chooses **Switch**. The page lists any account or linked repository the app can't reach yet, and the switch waits until there are none. If the organization already connected the GitHub app through Mastra Connect, Factory offers that connection, so the app doesn't have to be installed again. A connection belongs to the organization that connected or used it, so another organization on the same Factory never sees its repositories. Project links, cards and sessions carry over. After the switch:

- Factory calls GitHub directly with the app's token, and receives its webhooks as Platform events on the project's `connect` topic (`MASTRA_PROJECT_ID` must be set). Factory's writes come from Mastra Factory, except a review session's verdict, which posts with the organization's reviewer token, or its worker token, when one is set.
- A person can connect their own GitHub account in **Settings → Connected accounts**, through the GitHub app or with a personal access token. Other Factory writes still come from the app and name the person, as with the Mastra GitHub App; their own account is used only to change their own pending review.
- Accounts the app is installed on later are picked up when Source control loads.
- **Manage** opens the app's connection in the Factory's Mastra project, or the project's Connect page when the app is on more than one account.
- Agent sandboxes get a token scoped to their session's repositories, never one for the whole installation.

**Factory sets GitHub up only on the GitHub app.** The Mastra GitHub App is no longer shown, installed or managed from Factory, in onboarding or in Settings, and `/auth/github/connect` answers `410` once the GitHub app is on offer. An organization admin installs the GitHub app, or uses a connection the organization already has. With nothing on the Mastra GitHub App to move, Factory switches the organization on its own once the app is in; otherwise the admin confirms the switch, in onboarding or Settings. Members who can't switch the organization are told an admin connects GitHub.

**A reminder to switch.** Organization admins still on the Mastra GitHub App see a banner explaining why to switch, with a link to Source control. **Not now** hides it until their next visit.

**Reviews in the Checks tab.** While Factory reviews a pull request, the review now also shows in the pull request's Checks tab, as `Factory review` (named after `FACTORY_REVIEW_STATUS_NAME` when set). The check is in progress while the review is queued or running, and ends as a success when the review moves the card on and neutral otherwise (a review that sends it back, a failed run, a cancelled run), so a Factory review never fails a required check. A check left open on an older commit, because the pull request moved on or a newer review replaced the run, is closed as skipped. This works on both GitHub apps and on a self-managed GitHub App with the `checks: write` permission.

Until they switch, organizations keep working on the Mastra GitHub App. There is no switch back.

**Migrating.** Before, an admin installed the Mastra GitHub App from Factory. Now:

1. Set `MASTRA_PROJECT_ID` on the server to the Mastra project whose Connect holds the GitHub app.
2. In **Settings → Source control**, install the GitHub app on each GitHub account Factory uses, then choose **Switch** if Factory asks.
