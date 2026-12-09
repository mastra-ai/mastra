---
'@mastra/factory': minor
---

Organizations using Platform GitHub can now move onto the GitHub app on Mastra Connect.

**Switching to the GitHub app.** In **Settings → Source control**, an organization admin installs the GitHub app on each GitHub account Factory uses, then chooses **Switch**. The page lists any account or linked repository the app can't reach yet, and the switch waits until there are none. If the organization already connected the GitHub app through Mastra Connect, Factory offers that connection, so the app doesn't have to be installed again. Project links, cards and sessions carry over. After the switch:

- Factory calls GitHub directly with the app's token, and receives its webhooks as Platform events on the project's `connect` topic. Everything Factory writes, reviews included, comes from Mastra Factory.
- A person can connect their own GitHub account in **Settings → Connected accounts**, through the GitHub app or with a personal access token. Factory's writes still come from the app and name the person, as with the Mastra GitHub App; their own account is used only to change their own pending review.
- Accounts the app is installed on later are picked up when Source control loads.
- **Manage** opens the app's connection in the Factory's Mastra project, or the project's Connect page when the app is on more than one account.
- Agent sandboxes get a token scoped to their session's repositories, never one for the whole installation.

**New organizations start on the GitHub app.** When an organization admin connects GitHub during onboarding, Factory asks them to install the app, or to use a connection the organization already has, says what it does, and switches the organization once it's in. Members who can't switch the organization connect the Mastra GitHub App as before, and an organization already on it keeps using it in onboarding; it switches only from Settings.

**A reminder to switch.** Organization admins still on the Mastra GitHub App see a banner explaining why to switch, with a link to Source control. **Not now** hides it until their next visit.

**Reviews in the Checks tab.** While Factory reviews a pull request, the review now also shows in the pull request's Checks tab, as `Factory review` (named after `FACTORY_REVIEW_STATUS_NAME` when set). The check is in progress while the review is queued or running, and ends as a success when the review moves the card on and neutral otherwise (a review that sends it back, a failed run, a cancelled run), so a Factory review never fails a required check. A check left open on an older commit, because the pull request moved on or a newer review replaced the run, is closed as skipped. This works on both GitHub apps and on a self-managed GitHub App with the `checks: write` permission.

Organizations that don't switch keep using the Mastra GitHub App, with one change: a webhook Factory fails to handle three times in a row is now skipped and repaired by the next reconcile, instead of holding up every later webhook for its repository. There is no switch back.
