---
'@mastra/factory': patch
---

Each run of a Factory session now tells whoever follows it how it ended, once per run in the process that reports it, including in evented mode where a run moves between processes.

- A review or other card run that a person started again finished silently when an earlier run had already said "finished", so people kept asking for it again. Followers now hear when each run a person starts finishes, even when a PR wake was running when they started it or the card made many decisions since, while runs woken by comments, reviews or CI on the PR still stay quiet after the first "finished". A run counts as started by a person when it took in the start they released, not by comparing times, including when the run executes on a separate worker.
- A card run that failed the same way as before was dropped as a repeat, even when a person had just started the stage again. Followers now hear each failure of a run a person started, while automatic retries and rule-started runs that fail the same way still report once.
- A side session whose earlier run reported "done" and was then stopped never reported its next run's failure to the session that started it. The origin now hears it.
- Whether a run was already reported is now decided by the run's id instead of by timing, so a run that waits for an approval and then carries on, a run picked up again after a restart, is reported once. Two processes that report the same run's end at the same moment can still each send a notice. The agent's own reports and the automatic end-of-run notices now name the run they belong to.
