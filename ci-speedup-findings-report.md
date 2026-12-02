# mastra-ai/mastra - why is the merge slow?

| Repository         | `mastra-ai/mastra`                                                                                                                                  |
| :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Audited commit** | [`5e174f0`](https://github.com/mastra-ai/mastra/commit/5e174f08ee0ea9305b12f7128c118a251b11d7b7) - file & line references are anchored to this tree |
| **Runs analyzed**  | 204 runs / 1583 jobs across 25 workflows                                                                                                            |
| **Runs window**    | 2026-11-02 → 2026-12-02 (30-day window)                                                                                                             |
| **PR gate sample** | 20 / 20 PRs                                                                                                                                         |
| **Audit**          | ran 2026-12-02 · ci-speedup skill commit [`8c724c9`](https://github.com/starslingdev/skills/commit/8c724c95eca0b6bf4ccefc411197c23593892110)        |

> **Bottom line.** A typical PR waits **11m 30s** for all checks to finish. The biggest single measured win is **~3m 03s** - the `Run affected tests` step recurs across the 3 concurrent legs of `prebuild.yml`, so one shared-config fix lowers the whole matrix cluster in lockstep (the per-leg headroom is far smaller because a sibling leg otherwise gates). See the **OPT73** entry under [Also noticed](#also-noticed) for the measured step, evidence, and fix recipe.
>
> **11m 30s until all checks finish** - the gate is the `Detect affected tests` → `Unit and E2E Tests / Durable Str…` chain: `needs:` runs these checks one after another, so their times add up (the longest path on 7/20 sampled PRs).
>
> _Model check:_ the chain-sum wait above differs from the observed per-PR wall of the gating checks (p50 ~4m 41s) by -34% - queue gaps between chain stages push the wall above the sum; re-run-inflated member spans push the sum above the wall. Budget on the observed wall; use the chain for attribution.
>
> **`.github/workflows/cron-alpha-publish.yml` changed ~8 days ago - narrowed to the current configuration.** This audit measures only the 8 runs since that change; the 12 earlier runs measured the retired configuration and were excluded so no drill-down blends the two.
>
> **What gates next:** The next gate is unavailable from the saved floor evidence; re-measure all workflows after the change.
> This projection assumes the full headline saving is realized; a smaller fix may leave the current gate in place.
>
> **How to check it worked**
>
> - **Measure:** time from the push's first job created to the last job finished, across **all** workflows the push triggers.
> - **Runs:** at least 2 before and 2 after, plus one unchanged rerun as a noise control.
> - **Don't** sum workflow durations, and don't average per-job ratios. Both hide a gain on the one workflow that gates.
> - **Caches:** judge cache-touching fixes on the second run after the change.
>
> **After the gate.** modeled bill opportunities remain in Also noticed - not promoted: unmeasured.

## 📋 Contents

**🐌 Critical path** - the checks that gate your merge, each linking to its long-pole drill-down (waterfall → biggest lever → agent prompt):

1. 🟡 [Lint](#pole-1) - 1m 06s · `lint.yml` gates 9/20 PRs
2. 🔴 [Unit and E2E Tests / Durable Str…](#pole-2) - 11m 30s · `prebuild.yml` gates 10/20 PRs
3. 🟡 [Unit and E2E Tests / Merge Test …](#pole-3) - 38s · `prebuild.yml` gates 10/20 PRs

**🧹 Also noticed** - 20 findings (mostly off-path runner-minute savings; **one or more flagged DO sit on the critical path** and cut wall-clock): [see below](#also-noticed).

<a id="long-pole-map"></a>

## 🗺️ Long pole map

A **workflow** is one YAML file under `.github/workflows/`; a run of it executes its **jobs** in parallel (each on its own runner); each job runs its **steps** in sequence.

```text
Level 1 - checks racing on a typical PR - except `Detect affected tests` → `Unit and E2E Tests / Durable Str…`, which run in sequence (`needs:`), so their times ADD on the gate path; the merge waits for the slowest - rows marked † ran on a minority of sampled PRs (path-conditional - they gate only the PRs that trigger them):

   Unit and E2E Tests / Durable S… †  ██████████████████████  11m 30s
   Unit and E2E Tests / UNIT Test… †  █████████████████        8m 54s
   Lint · lint.yml                    ██                       1m 06s       ◀┐
   Unit and E2E Tests / Merge Test …  █                           38s        │
   ┌─────────────────────────────────────────────────────────────────────────┘

   ▼ Level 2 - inside Lint, steps run one after another:

   Run lint and format checks         ██████████████████████      42s   65% ◀
   Setup pnpm and Node.js             █████                        9s   14%
   Set up runner                      ██                           4s    6%
   Checkout repo                      █                            2s    3%
   Speed up checkout with the StarS…  █                            1s    2%
   Test the CI routing scripts        █                            1s    2%
```

Each ◀ marks the blocker the next level opens. Long pole 1 below drills the marked step to its root cause and hand-off prompt.

† `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)` ran on 10/20; `Unit and E2E Tests / UNIT Test (Shard 5)` ran on 10/20 sampled PRs.

> Also slower on **some** of the sampled PRs (not the typical path, not in the Contents critical path): _required_ check(s) that ran on a minority of sampled PRs (path-conditional - they gate only the PRs whose paths trigger them, where they ARE the merge pole): `Unit and E2E Tests / UNIT Test (Shard 1)` (~8m 31s), `Unit and E2E Tests / UNIT Test (Shard 4)` (~8m 30s), `Unit and E2E Tests / UNIT Test (Shard 3)` (~7m 51s). The _required_ check(s) gate the merge on the PRs that run them - speed them to help those PRs.

<a id="pole-1"></a>

## 🟡 Long pole 1: `lint.yml` ▸ `Lint` - 1m 06s

**The check most PRs gate on.** A typical PR waits on this most often; the slowest concurrent check is `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)` (~11m 30s). Note: the `Detect affected tests` → `Unit and E2E Tests / Durable Str…` chain (11m 30s) gates the merge ahead of this check - its wall-clock figure applies once the chain drops below it.

_Across 10 comparable sampled runs this check took 49s to 1m 26s (median 1m 06s). That describes the observed sample, not uncertainty in a future speedup._

> **What a change here can buy (wall-clock):** up to **~17s** - it gates until it drops to the next concurrent check, `Unit and E2E Tests / Build-required UNIT Test` (48s); below that the gate moves and further savings are runner-minutes, not wall-clock.

```text
Where the job's ~1m 06s goes - every step, slowest first; they run in sequence and roughly add up to the job:

   Run lint and format checks         ██████████████████████      42s       ◀
   Setup pnpm and Node.js             █████                        9s
   Set up runner                      ██                           4s
   Checkout repo                      █                            2s
   Speed up checkout with the StarS…  █                            1s
   Test the CI routing scripts        █                            1s
   …4 smaller steps (setup, cache, …  ██                          ~4s

(no log-level detector fired, but a **structural catalog pattern** matched this pole - see the **structural root-cause** below; the dominant step is the addressable lever.)
```

**📐 Structural root-cause - OPT75 · The long pole's time is one addressable step - speed it up or move it off the PR path - `Lint`** - risk **MEDIUM**

A measured **structural** lever on the critical path (it IS this pole, so it's not repeated in the off-path appendix). It carries a risk profile - review the guardrail and rollout before shipping:

- **What ci-speedup measured:** critical-path check `Lint` (66s): dominant step `Run lint and format checks` (scan, 67% of job `Lint`)
- **Guardrail:** carry the guardrail of the routed lever (e.g. OPT70's full-suite fallback if the dominant step is a test being scoped); never present the decomposition as free; if the remedy MOVES the step out of this check, re-establish the required coverage in the SAME change - a needs: edge alone orders jobs, it does not gate merges, so the required check goes green while the moved work failed. The route that needs no admin: keep the REQUIRED CHECK NAME on a verdict job that needs: the relocated jobs, runs with always() (not !cancelled(), which a cancelled run skips) and exits non-zero unless every `needs.<job>.result` is success, treating failure, cancelled and skipped alike as a fail - a dependent skipped by a FAILED dependency reports skipped rather than failed, so always() WITHOUT propagating the results still green-lights the merge. The alternative - adding the new job's check name to branch protection or the ruleset as a required check - is admin-only and is the operator's step, never an action of this audit. Do not ship the relocation ungated while waiting on it. Moving a step off the PR path as advisory is open only to genuinely advisory work: a non-required job feeding a required aggregator is required in effect, full stop, whatever the aggregator's verdict logic does with its result, and this chains at every hop - follow the chain until it reaches a required check name or runs out. A leaky verdict is a reason to fix the verdict, never a licence to de-scope the job feeding it; the nuance can only make MORE things required, never fewer. An unknown required status is treated as required, never as permission to de-scope
- **Rollout:** the routed lever's rollout; re-measure the pole's p50 after the dominant step is attacked - the next-largest step becomes the target
- **Failure mode:** the dominant-step remedy ranges from LOW (cache an install) to HIGH (scope a test/build, inheriting OPT70) - the candidate carries the risk of whichever specific lever its dominant category routes to
- **Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt75--long-pole-optimize-or-relocate-the-dominant-step

#### 🤖 Prompt for your coding agent

```text
starslingdev/ci-speedup measured where the time goes below but does NOT prescribe the fix - a structural catalog pattern (OPT75) matched this pole (see the **structural root-cause** section above for the measured lever + its risk axis); the dominant step below is where that lever's time is spent.

REPO: mastra-ai/mastra (audited at commit 5e174f0)

THE GATE
- Workflow `lint.yml`, job `Lint`.
- Slowest check a typical PR waits on: P50 1m 06s; its workflow `lint.yml` gates 9/20 sampled PRs.
- Across 10 comparable sampled runs this check took 49s to 1m 26s (median 1m 06s). That describes the observed sample, not uncertainty in a future speedup.

WHERE THE TIME GOES
- The job's time is dominated by the `Run lint and format checks` step: ~42s (67% of the job wall), from the sampled per-step decomposition (no single-run timeline was captured for this job).

STRUCTURAL CATALOG PATTERN MATCHED
- A structural catalog pattern (OPT75) matched this pole - see the **structural root-cause** section above for the measured lever, its risk / guardrail / rollout, and the catalog fix recipe. The step above is the load-bearing one that lever targets; open its log (the Audit link) to see exactly what inside it the lever reshapes.

WHAT'S ADDRESSABLE (wall-clock ceiling - don't over-promise)
- up to ~17s - it gates until it drops to the next concurrent check, `Unit and E2E Tests / Build-required UNIT Test` (48s); below that the gate moves and further savings are runner-minutes, not wall-clock.

WHERE TO LOOK
- The `lint.yml` workflow definition for the dominant step, and the tool/config it invokes (build tool, test runner, or install) - that's where its time is spent.

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

DELIVER & VERIFY
- A change that cuts the dominant step's wall time without dropping coverage; re-measure the step on a PR run to confirm the reduction.
```

<a id="pole-2"></a>

## 🔴 Long pole 2: `prebuild.yml` ▸ `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)` - 11m 30s

**Stage 2/2 of the `Detect affected tests` → `Unit and E2E Tests / Durable Str…` gate chain.** `needs:` serializes it, so its 11m 30s ADDS to the chain wait in the headline rather than overlapping it; time cut here helps until the next-longest competing path gates instead.

_Across 5 comparable sampled runs this check took 11m 16s to 11m 40s (median 11m 30s). That describes the observed sample, not uncertainty in a future speedup._

> **What a change here can buy (wall-clock):** up to **~14s** - this check is stage 2/2 of the `Detect affected tests` → `Unit and E2E Tests / Durable Str…` gate chain and `needs:` serializes the members, so time cut here comes 1:1 off the chain wait; the chain's measured headroom before the next-longest competing path gates instead caps it there, below which further savings are runner-minutes, not wall-clock. Separately, the slowest concurrent check is `Unit and E2E Tests / UNIT Test (Shard 5)` (~8m 54s on the PRs this chain gates), which runs alongside the chain and independently caps the merge wall-clock.

```text
Level 2 - inside that one job, its steps run **one after another** (← 0:00 job start … 11:16 → ; `░` = time already elapsed, `█` = the step running) and sum to the job's **11m 16s** wall time on this run - the run closest to the typical (P50) time. Because they're sequential, time cut from any step comes straight off the job's wall-clock (and off the merge wait, down to the next concurrent check):

   Initialize containers              █                           22s    3%
   Run durability tests               ░██████████████████      8m 58s   80%
   Verify native evented request co…  ░░░░░░░░░░░░░░░░░░░█        16s    2%
   Verify local evented controller …  ░░░░░░░░░░░░░░░░░░░░█       16s    2%
   Verify evented Factory turn comp…  ░░░░░░░░░░░░░░░░░░░░██      56s    8%
   (+13 setup/cleanup steps of 10s or less not shown)

   (no log-level detector fired, but a **structural catalog pattern** matched this pole - see the **structural root-cause** below; the dominant step is the addressable lever.)

(1 declared step(s) skipped on every sampled run are not timed here)
```

_The timeline and the per-step times above are from **one representative run** - the one whose duration is closest to the typical (P50) time, [run 46848975413](https://github.com/mastra-ai/mastra/actions/runs/46848975413). The dominant step's wall time is validated across runs in the cross-run check below._

**🔗 Audit:** run [46848975413](https://github.com/mastra-ai/mastra/actions/runs/46848975413) → [the `Unit and E2E Tests / Durable Str…` job](https://github.com/mastra-ai/mastra/actions/runs/46848975413/job/143348956254) → [the `Run durability tests` step](https://github.com/mastra-ai/mastra/actions/runs/46848975413/job/143348956254#step:10:1) - open the step to inspect its log directly (no known root-cause pattern matched, so there is no specific callout to search for).

**🔬 Cross-run check** - the `Run durability tests` step (wall): **8m 58s** in the drilled run, 2 runs sampled, range 8m 58s-9m 04s (a tight spread, so the number is stable across runs). This is the dominant step's own wall time, measured per run:

- [run 46848975413](https://github.com/mastra-ai/mastra/actions/runs/46848975413) - 8m 58s - drilled above
- [run 46851417007](https://github.com/mastra-ai/mastra/actions/runs/46851417007) - 9m 04s

**📐 Structural root-cause - OPT75 · The long pole's time is one addressable step - speed it up or move it off the PR path - `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)`** - risk **MEDIUM**

A measured **structural** lever on the critical path (it IS this pole, so it's not repeated in the off-path appendix). It carries a risk profile - review the guardrail and rollout before shipping:

- **What ci-speedup measured:** critical-path check `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)` (690s): dominant step `Run durability tests` (test, 80% of job `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)`)
- **Guardrail:** carry the guardrail of the routed lever (e.g. OPT70's full-suite fallback if the dominant step is a test being scoped); never present the decomposition as free; if the remedy MOVES the step out of this check, re-establish the required coverage in the SAME change - a needs: edge alone orders jobs, it does not gate merges, so the required check goes green while the moved work failed. The route that needs no admin: keep the REQUIRED CHECK NAME on a verdict job that needs: the relocated jobs, runs with always() (not !cancelled(), which a cancelled run skips) and exits non-zero unless every `needs.<job>.result` is success, treating failure, cancelled and skipped alike as a fail - a dependent skipped by a FAILED dependency reports skipped rather than failed, so always() WITHOUT propagating the results still green-lights the merge. The alternative - adding the new job's check name to branch protection or the ruleset as a required check - is admin-only and is the operator's step, never an action of this audit. Do not ship the relocation ungated while waiting on it. Moving a step off the PR path as advisory is open only to genuinely advisory work: a non-required job feeding a required aggregator is required in effect, full stop, whatever the aggregator's verdict logic does with its result, and this chains at every hop - follow the chain until it reaches a required check name or runs out. A leaky verdict is a reason to fix the verdict, never a licence to de-scope the job feeding it; the nuance can only make MORE things required, never fewer. An unknown required status is treated as required, never as permission to de-scope
- **Rollout:** the routed lever's rollout; re-measure the pole's p50 after the dominant step is attacked - the next-largest step becomes the target
- **Failure mode:** the dominant-step remedy ranges from LOW (cache an install) to HIGH (scope a test/build, inheriting OPT70) - the candidate carries the risk of whichever specific lever its dominant category routes to
- **Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt75--long-pole-optimize-or-relocate-the-dominant-step

#### 🤖 Prompt for your coding agent

```text
starslingdev/ci-speedup measured where the time goes below but does NOT prescribe the fix - a structural catalog pattern (OPT75) matched this pole (see the **structural root-cause** section above for the measured lever + its risk axis); the dominant step below is where that lever's time is spent.

REPO: mastra-ai/mastra (audited at commit 5e174f0)

THE GATE
- Workflow `prebuild.yml`, job `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)`.
- Stage 2/2 of the `needs:` gate chain (chain P50 11m 30s); this stage: P50 11m 30s. Its time ADDS on the gate path - the chain, not this single stage, is what a typical PR waits on.
- Across 5 comparable sampled runs this check took 11m 16s to 11m 40s (median 11m 30s). That describes the observed sample, not uncertainty in a future speedup.

WHERE THE TIME GOES (representative run 46848975413)
- The job's time is dominated by the `Run durability tests` step: ~8m 58s (80% of the job wall, validated across runs in the cross-run check above).

STRUCTURAL CATALOG PATTERN MATCHED
- A structural catalog pattern (OPT75) matched this pole - see the **structural root-cause** section above for the measured lever, its risk / guardrail / rollout, and the catalog fix recipe. The step above is the load-bearing one that lever targets; open its log (the Audit link) to see exactly what inside it the lever reshapes.

WHAT'S ADDRESSABLE (wall-clock ceiling - don't over-promise)
- up to ~14s - this check is stage 2/2 of the `Detect affected tests` → `Unit and E2E Tests / Durable Str…` gate chain and `needs:` serializes the members, so time cut here comes 1:1 off the chain wait; the chain's measured headroom before the next-longest competing path gates instead caps it there, below which further savings are runner-minutes, not wall-clock. Separately, the slowest concurrent check is `Unit and E2E Tests / UNIT Test (Shard 5)` (~8m 54s on the PRs this chain gates), which runs alongside the chain and independently caps the merge wall-clock.

WHERE TO LOOK
- The `prebuild.yml` workflow definition for the `Run durability tests` step, and the tool/config it invokes (build tool, test runner, or install) - that's where its time is spent.

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

DELIVER & VERIFY
- A change that cuts the `Run durability tests` step's wall time without dropping coverage; re-measure the step on a PR run to confirm the reduction.
```

<a id="pole-3"></a>

## 🟡 Long pole 3: `prebuild.yml` ▸ `Unit and E2E Tests / Merge Test Reports` - 38s

_Runs concurrently behind `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)` (11m 30s); it becomes the gate only once every slower concurrent check drops below 38s. Note: the `Detect affected tests` → `Unit and E2E Tests / Durable Str…` chain (11m 30s) gates the merge ahead of this check - its wall-clock figure applies once the chain drops below it._

_Across 19 comparable sampled runs this check took 7s to 1m 09s (median 38s). That describes the observed sample, not uncertainty in a future speedup._

```text
Where the job's ~38s goes - every step, slowest first; they run in sequence and roughly add up to the job:

   Checkout repo                      ██████████████████████      14s
   Setup pnpm and Node.js             ██████████████               9s       ◀
   Merge reports                      ██████                       4s
   Set up runner                      █████                        3s
   Download test results              ███                          2s
   Set up job                         ██                           1s
   …3 smaller steps (setup, cache, …  █████                       ~3s

(no log-level detector fired, but a **structural catalog pattern** matched this pole - see the **structural root-cause** below; the dominant step is the addressable lever.)

(4 step(s) were timed in some sampled runs and skipped or untimeable in others)
```

**📐 Structural root-cause - OPT75 · The long pole's time is one addressable step - speed it up or move it off the PR path - `Unit and E2E Tests / Merge Test Reports`** - risk **MEDIUM**

A measured **structural** lever on the critical path (it IS this pole, so it's not repeated in the off-path appendix). It carries a risk profile - review the guardrail and rollout before shipping:

- **What ci-speedup measured:** critical-path check `Unit and E2E Tests / Merge Test Reports` (38s): dominant step `Setup pnpm and Node.js` (setup, 25% of job `Unit and E2E Tests / Merge Test Reports`)
- **Guardrail:** carry the guardrail of the routed lever (e.g. OPT70's full-suite fallback if the dominant step is a test being scoped); never present the decomposition as free; if the remedy MOVES the step out of this check, re-establish the required coverage in the SAME change - a needs: edge alone orders jobs, it does not gate merges, so the required check goes green while the moved work failed. The route that needs no admin: keep the REQUIRED CHECK NAME on a verdict job that needs: the relocated jobs, runs with always() (not !cancelled(), which a cancelled run skips) and exits non-zero unless every `needs.<job>.result` is success, treating failure, cancelled and skipped alike as a fail - a dependent skipped by a FAILED dependency reports skipped rather than failed, so always() WITHOUT propagating the results still green-lights the merge. The alternative - adding the new job's check name to branch protection or the ruleset as a required check - is admin-only and is the operator's step, never an action of this audit. Do not ship the relocation ungated while waiting on it. Moving a step off the PR path as advisory is open only to genuinely advisory work: a non-required job feeding a required aggregator is required in effect, full stop, whatever the aggregator's verdict logic does with its result, and this chains at every hop - follow the chain until it reaches a required check name or runs out. A leaky verdict is a reason to fix the verdict, never a licence to de-scope the job feeding it; the nuance can only make MORE things required, never fewer. An unknown required status is treated as required, never as permission to de-scope
- **Rollout:** the routed lever's rollout; re-measure the pole's p50 after the dominant step is attacked - the next-largest step becomes the target
- **Failure mode:** the dominant-step remedy ranges from LOW (cache an install) to HIGH (scope a test/build, inheriting OPT70) - the candidate carries the risk of whichever specific lever its dominant category routes to
- **Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt75--long-pole-optimize-or-relocate-the-dominant-step

**📐 Sibling matrix leg `Unit and E2E Tests / UNIT Test (Shard 5)` also carries a structural lever - OPT75 · The long pole's time is one addressable step - speed it up or move it off the PR path - `Unit and E2E Tests / UNIT Test (Shard 5)`** - risk **MEDIUM**

This pole renders the slowest leg of its matrix; the faster sibling leg `Unit and E2E Tests / UNIT Test (Shard 5)` carries its OWN structural lever, surfaced here so it isn't dropped (the measured numbers below are that leg's, not this pole's). It carries a risk profile - review the guardrail and rollout before shipping:

- **What ci-speedup measured (sibling leg):** critical-path check `Unit and E2E Tests / UNIT Test (Shard 5)` (534s): dominant step `Run changed tests (Shard 5/8) + 1 more test step` (test, 93% of job `Unit and E2E Tests / UNIT Test (Shard 5)`)
- **Guardrail:** carry the guardrail of the routed lever (e.g. OPT70's full-suite fallback if the dominant step is a test being scoped); never present the decomposition as free; if the remedy MOVES the step out of this check, re-establish the required coverage in the SAME change - a needs: edge alone orders jobs, it does not gate merges, so the required check goes green while the moved work failed. The route that needs no admin: keep the REQUIRED CHECK NAME on a verdict job that needs: the relocated jobs, runs with always() (not !cancelled(), which a cancelled run skips) and exits non-zero unless every `needs.<job>.result` is success, treating failure, cancelled and skipped alike as a fail - a dependent skipped by a FAILED dependency reports skipped rather than failed, so always() WITHOUT propagating the results still green-lights the merge. The alternative - adding the new job's check name to branch protection or the ruleset as a required check - is admin-only and is the operator's step, never an action of this audit. Do not ship the relocation ungated while waiting on it. Moving a step off the PR path as advisory is open only to genuinely advisory work: a non-required job feeding a required aggregator is required in effect, full stop, whatever the aggregator's verdict logic does with its result, and this chains at every hop - follow the chain until it reaches a required check name or runs out. A leaky verdict is a reason to fix the verdict, never a licence to de-scope the job feeding it; the nuance can only make MORE things required, never fewer. An unknown required status is treated as required, never as permission to de-scope
- **Rollout:** the routed lever's rollout; re-measure the pole's p50 after the dominant step is attacked - the next-largest step becomes the target
- **Failure mode:** the dominant-step remedy ranges from LOW (cache an install) to HIGH (scope a test/build, inheriting OPT70) - the candidate carries the risk of whichever specific lever its dominant category routes to
- **Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt75--long-pole-optimize-or-relocate-the-dominant-step

**📐 Sibling matrix leg `Unit and E2E Tests / UNIT Test (Shard 1)` also carries a structural lever - OPT75 · The long pole's time is one addressable step - speed it up or move it off the PR path - `Unit and E2E Tests / UNIT Test (Shard 1)`** - risk **MEDIUM**

This pole renders the slowest leg of its matrix; the faster sibling leg `Unit and E2E Tests / UNIT Test (Shard 1)` carries its OWN structural lever, surfaced here so it isn't dropped (the measured numbers below are that leg's, not this pole's). It carries a risk profile - review the guardrail and rollout before shipping:

- **What ci-speedup measured (sibling leg):** critical-path check `Unit and E2E Tests / UNIT Test (Shard 1)` (511s): dominant step `Run changed tests (Shard 1/8) + 1 more test step` (test, 93% of job `Unit and E2E Tests / UNIT Test (Shard 1)`)
- **Guardrail:** carry the guardrail of the routed lever (e.g. OPT70's full-suite fallback if the dominant step is a test being scoped); never present the decomposition as free; if the remedy MOVES the step out of this check, re-establish the required coverage in the SAME change - a needs: edge alone orders jobs, it does not gate merges, so the required check goes green while the moved work failed. The route that needs no admin: keep the REQUIRED CHECK NAME on a verdict job that needs: the relocated jobs, runs with always() (not !cancelled(), which a cancelled run skips) and exits non-zero unless every `needs.<job>.result` is success, treating failure, cancelled and skipped alike as a fail - a dependent skipped by a FAILED dependency reports skipped rather than failed, so always() WITHOUT propagating the results still green-lights the merge. The alternative - adding the new job's check name to branch protection or the ruleset as a required check - is admin-only and is the operator's step, never an action of this audit. Do not ship the relocation ungated while waiting on it. Moving a step off the PR path as advisory is open only to genuinely advisory work: a non-required job feeding a required aggregator is required in effect, full stop, whatever the aggregator's verdict logic does with its result, and this chains at every hop - follow the chain until it reaches a required check name or runs out. A leaky verdict is a reason to fix the verdict, never a licence to de-scope the job feeding it; the nuance can only make MORE things required, never fewer. An unknown required status is treated as required, never as permission to de-scope
- **Rollout:** the routed lever's rollout; re-measure the pole's p50 after the dominant step is attacked - the next-largest step becomes the target
- **Failure mode:** the dominant-step remedy ranges from LOW (cache an install) to HIGH (scope a test/build, inheriting OPT70) - the candidate carries the risk of whichever specific lever its dominant category routes to
- **Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt75--long-pole-optimize-or-relocate-the-dominant-step

#### 🤖 Prompt for your coding agent

```text
starslingdev/ci-speedup measured where the time goes below but does NOT prescribe the fix - a structural catalog pattern (OPT75) matched this pole (see the **structural root-cause** section above for the measured lever + its risk axis); the dominant step below is where that lever's time is spent.

REPO: mastra-ai/mastra (audited at commit 5e174f0)

THE GATE
- Workflow `prebuild.yml`, job `Unit and E2E Tests / Merge Test Reports`.
- Slowest check a typical PR waits on: P50 38s; its workflow `prebuild.yml` gates 10/20 sampled PRs.
- Across 19 comparable sampled runs this check took 7s to 1m 09s (median 38s). That describes the observed sample, not uncertainty in a future speedup.

WHERE THE TIME GOES
- The job's time is dominated by the `Setup pnpm and Node.js` step: ~9s (25% of the job wall), from the sampled per-step decomposition (no single-run timeline was captured for this job).

STRUCTURAL CATALOG PATTERN MATCHED
- A structural catalog pattern (OPT75) matched this pole - see the **structural root-cause** section above for the measured lever, its risk / guardrail / rollout, and the catalog fix recipe. The step above is the load-bearing one that lever targets; open its log (the Audit link) to see exactly what inside it the lever reshapes.

WHERE TO LOOK
- The `prebuild.yml` workflow definition for the dominant step, and the tool/config it invokes (build tool, test runner, or install) - that's where its time is spent.

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

DELIVER & VERIFY
- A change that cuts the dominant step's wall time without dropping coverage; re-measure the step on a PR run to confirm the reduction.
```

---

<a id="also-noticed"></a>

## 🧹 Also noticed - residual hygiene

> Most of these stay outside the wall-clock-neutral runner-minute section and do **not** sit on the merge-gating critical path above, so fixing them removes little or no developer wall-clock. **One or more exceptions are flagged inline** with a **Wall-clock** note: those DO sit on the critical path and their fix cuts developer wall-clock (shown first). **Expand any finding** for its locations, evidence, the catalog fix recipe, and a copy-paste agent prompt; exact per-occurrence lines + evidence also live in the findings JSON.

> ⚠️ _Approximate: computed across all workflows, but 17 capped workflow(s) still use the shallow 10-run job sample for finding/queue values; 8 runner-minute source workflow(s) still use a shallow 10-run cost-spine sample. Figures can shift run-to-run; re-run with `--shallow-runs 20` to confirm exact values._

<details>
<summary><strong>OPT73 - Shared step recurs across the cluster - fix once, lower the floor</strong> · ~3m 03s wall-clock · HIGH · 1 across 1 wf</summary>

**Where:** `prebuild.yml` (Unit and E2E Tests / Affected UNIT Test (1/8))
**Wall-clock:** unlike the other findings in this section, this one **sits ON the merge-gating critical path** (a long pole) - its catalog fix **cuts developer wall-clock**, it is not a bill-only cleanup. See the spine above and this pattern's catalog recipe below for the remedy.
**Evidence:** the `Run affected tests` step is 96% of the slowest cluster job `Unit and E2E Tests / Affected UNIT Test (1/8)` (450s) and recurs across 3 concurrent jobs of `.github/workflows/prebuild.yml` (~391-430s per job) - a cluster-floor lever
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt73--shared-sub-step-across-critical-path-jobs-cluster-floor-lever

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT73 - Shared step recurs across the cluster - fix once, lower the floor.
Where: prebuild.yml (Unit and E2E Tests / Affected UNIT Test (1/8)).
What ci-speedup saw: the `Run affected tests` step is 96% of the slowest cluster job `Unit and E2E Tests / Affected UNIT Test (1/8)` (450s) and recurs across 3 concurrent jobs of `.github/workflows/prebuild.yml` (~391-430s per job) - a cluster-floor lever
Saving: developer WALL-CLOCK (~3m 03s) - this job is a long pole ON the merge-gating critical path, so its catalog fix shortens the merge wait. NOT a runner-bill cut, and NOT off the critical path.

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt73--shared-sub-step-across-critical-path-jobs-cluster-floor-lever

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT73 - Shared step recurs across the cluster - fix once, lower the floor</strong> · 32,812 min/mo · HIGH · 1 across 1 wf</summary>

**Where:** `secrets.test-workspaces.yml` (test-cloud (docker))
**Evidence:** the `Setup pnpm and Node.js` step is 39% of the slowest cluster job `test-cloud (docker)` (124s) and recurs across 21 concurrent jobs of `.github/workflows/secrets.test-workspaces.yml` (~42-62s per job) - a cluster-floor lever
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt73--shared-sub-step-across-critical-path-jobs-cluster-floor-lever

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT73 - Shared step recurs across the cluster - fix once, lower the floor.
Where: secrets.test-workspaces.yml (test-cloud (docker)).
What ci-speedup saw: the `Setup pnpm and Node.js` step is 39% of the slowest cluster job `test-cloud (docker)` (124s) and recurs across 21 concurrent jobs of `.github/workflows/secrets.test-workspaces.yml` (~42-62s per job) - a cluster-floor lever
Saving: ~32,812 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt73--shared-sub-step-across-critical-path-jobs-cluster-floor-lever

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT64 - Repeated Workflow Attempts From Same Failing Job</strong> · 4,580 min/mo · LOW · 5 across 3 wf</summary>

**Where:** `cron-alpha-publish.yml`, `cron-alpha-publish.yml`, `prebuild.yml`, `prebuild.yml`, `secrets.test-workspaces.yml`
**Tier-2 note:** measured wall-clock-neutral instance(s) of this pattern did not have matching render-ready `runner_minute_spine` source rows, so they are kept here instead of rendered as source-backed savings cards. Their computed neutrality certificate(s) (`post_completion_waste`) are stamped in findings.json and re-derived by verify_report.
**Evidence:** 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `Full test suite / Unit and E2E Tests / UNIT Test (Shard 1)` (1 failed/timed-out prior-attempt job(s), 11.2 failed min) and it appeared again in the latest attempt. ~90 runner-min/mo of prior-attempt compute (63/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `Full test suite / Unit and E2E Tests / UNIT Test (Shard 4)` (1 failed/timed-out prior-attempt job(s), 11.3 failed min) and it appeared again in the latest attempt. ~86 runner-min/mo of prior-attempt compute (63/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `Combined Store Tests / test (pg)` (1 failed/timed-out prior-attempt job(s), 5.6 failed min) and it appeared again in the latest attempt. ~2234 runner-min/mo of prior-attempt compute (2500/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `E2E Tests / E2E monorepo` (1 failed/timed-out prior-attempt job(s), 4.8 failed min) and it appeared again in the latest attempt. ~1069 runner-min/mo of prior-attempt compute (2500/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `test-cloud (docker)` (1 failed/timed-out prior-attempt job(s), 2.9 failed min) and it appeared again in the latest attempt. ~1101 runner-min/mo of prior-attempt compute (2500/30d ÷ 100 sampled all-status run(s)).
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt64--repeated-workflow-attempts-from-same-failing-job

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT64 - Repeated Workflow Attempts From Same Failing Job.
Where: cron-alpha-publish.yml; cron-alpha-publish.yml; prebuild.yml; prebuild.yml; secrets.test-workspaces.yml.
What ci-speedup saw: 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `Full test suite / Unit and E2E Tests / UNIT Test (Shard 1)` (1 failed/timed-out prior-attempt job(s), 11.2 failed min) and it appeared again in the latest attempt. ~90 runner-min/mo of prior-attempt compute (63/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `Full test suite / Unit and E2E Tests / UNIT Test (Shard 4)` (1 failed/timed-out prior-attempt job(s), 11.3 failed min) and it appeared again in the latest attempt. ~86 runner-min/mo of prior-attempt compute (63/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `Combined Store Tests / test (pg)` (1 failed/timed-out prior-attempt job(s), 5.6 failed min) and it appeared again in the latest attempt. ~2234 runner-min/mo of prior-attempt compute (2500/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `E2E Tests / E2E monorepo` (1 failed/timed-out prior-attempt job(s), 4.8 failed min) and it appeared again in the latest attempt. ~1069 runner-min/mo of prior-attempt compute (2500/30d ÷ 100 sampled all-status run(s)).; 1 sampled run_attempt>1 workflow run(s) had prior-attempt jobs present in `filter=all` but absent from `filter=latest`; the unique dominant failing job was `test-cloud (docker)` (1 failed/timed-out prior-attempt job(s), 2.9 failed min) and it appeared again in the latest attempt. ~1101 runner-min/mo of prior-attempt compute (2500/30d ÷ 100 sampled all-status run(s)).
Saving: ~4,580 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt64--repeated-workflow-attempts-from-same-failing-job

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT73 - Shared step recurs across the cluster - fix once, lower the floor</strong> · 4,229 min/mo · HIGH · 1 across 1 wf</summary>

**Where:** `npm-publish.yml` (snapshot)
**Evidence:** the `Install dependencies` step is 9% of the slowest cluster job `snapshot` (881s) and recurs across 2 concurrent jobs of `.github/workflows/npm-publish.yml` (~68-82s per job) - a cluster-floor lever
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt73--shared-sub-step-across-critical-path-jobs-cluster-floor-lever

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT73 - Shared step recurs across the cluster - fix once, lower the floor.
Where: npm-publish.yml (snapshot).
What ci-speedup saw: the `Install dependencies` step is 9% of the slowest cluster job `snapshot` (881s) and recurs across 2 concurrent jobs of `.github/workflows/npm-publish.yml` (~68-82s per job) - a cluster-floor lever
Saving: ~4,229 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt73--shared-sub-step-across-critical-path-jobs-cluster-floor-lever

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT14 - Repeated Checkout/Setup Without Artifact Handoff</strong> · 1,875 min/mo · MEDIUM · 1 across 1 wf</summary>

**Where:** `prebuild.yml:1` (affected-tests)
**Wall-clock:** this saves runner-minutes but its fix is **wall-clock-negative** (build-once-then-fan-out adds a serial gate), so it lengthens the merge wait. Treat it as a bill saving, not a speed win.
**Evidence:** 2 jobs each run checkout + dependency install with no `actions/upload-artifact` / `download-artifact` handoff: affected-tests, memory-test
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt14--repeated-checkoutsetup-without-artifact-handoff

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT14 - Repeated Checkout/Setup Without Artifact Handoff.
Where: prebuild.yml:1 (affected-tests).
What ci-speedup saw: 2 jobs each run checkout + dependency install with no `actions/upload-artifact` / `download-artifact` handoff: affected-tests, memory-test
Saving: ~1,875 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt14--repeated-checkoutsetup-without-artifact-handoff

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT2 - Uncached Large Downloads</strong> · 1,250 min/mo · MEDIUM · 1 across 1 wf</summary>

**Where:** `e2e-docs.yml:38` (e2e-docs)
**Evidence:** job `e2e-docs` runs `playwright install` with no preceding `actions/cache` step keyed on the Playwright version
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt2--uncached-large-downloads

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT2 - Uncached Large Downloads.
Where: e2e-docs.yml:38 (e2e-docs).
What ci-speedup saw: job `e2e-docs` runs `playwright install` with no preceding `actions/cache` step keyed on the Playwright version
Saving: ~1,250 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt2--uncached-large-downloads

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT6 - Cache Key Entropy Too High or Unstable</strong> · 772 min/mo · MEDIUM · 1 across 1 wf</summary>

**Where:** `affected-graph-seed.yml:54` (seed)
**Evidence:** job `seed` cache key includes a per-run token (`github.sha`/`run_id`/`run_number`) and has NO `restore-keys` fallback - the primary key changes every run and nothing restores
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt6--cache-key-entropy-too-high-or-unstable

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT6 - Cache Key Entropy Too High or Unstable.
Where: affected-graph-seed.yml:54 (seed).
What ci-speedup saw: job `seed` cache key includes a per-run token (`github.sha`/`run_id`/`run_number`) and has NO `restore-keys` fallback - the primary key changes every run and nothing restores
Saving: ~772 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt6--cache-key-entropy-too-high-or-unstable

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT33 - No Draft PR Gating on Expensive Jobs</strong> · 362 min/mo · MEDIUM · 9 across 2 wf</summary>

**Where:** `e2e-docs.yml:17` (e2e-docs), `prebuild.yml:117` (deployer-e2e-coverage), `prebuild.yml:230` (affected-tests), `prebuild.yml:345` (test-suite), `prebuild.yml:366` (e2e-tests), `prebuild.yml:382` (mastracode-e2e), `prebuild.yml:397` (combined-stores-tests), `prebuild.yml:417` (workspace-tests), +1 more
**Evidence:** expensive job `e2e-docs` (test job) runs on every PR that changes the workflow's filtered `paths:` including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `deployer-e2e-coverage` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `affected-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `test-suite` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `e2e-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `mastracode-e2e` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `combined-stores-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `workspace-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt33--no-draft-pr-gating-on-expensive-jobs

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT33 - No Draft PR Gating on Expensive Jobs.
Where: e2e-docs.yml:17 (e2e-docs); prebuild.yml:117 (deployer-e2e-coverage); prebuild.yml:230 (affected-tests); prebuild.yml:345 (test-suite); prebuild.yml:366 (e2e-tests); prebuild.yml:382 (mastracode-e2e); prebuild.yml:397 (combined-stores-tests); prebuild.yml:417 (workspace-tests); +1 more (see findings JSON).
What ci-speedup saw: expensive job `e2e-docs` (test job) runs on every PR that changes the workflow's filtered `paths:` including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `deployer-e2e-coverage` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `affected-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `test-suite` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `e2e-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `mastracode-e2e` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `combined-stores-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate; expensive job `workspace-tests` (test job) runs on every PR including drafts - no `if: github.event.pull_request.draft == false` gate
Saving: ~362 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt33--no-draft-pr-gating-on-expensive-jobs

CAVEAT - the required-status 'Pending' landmine: if ANY check this
workflow produces is a required status check, do NOT skip it via
paths:/branches: filters, [skip ci], or by removing/narrowing a trigger
event - a workflow that no longer fires leaves its
required check 'Pending' and the PR can never merge (official guidance:
do not use path/branch filtering on required workflows). The
documented-safe shape is a job-level `if:` - a skipped job reports
Success and satisfies the gate. The no-op twin-workflow trick (same
workflow AND job name, inverse filter) is a community-known workaround,
NOT in current GitHub docs. Treat required-status UNKNOWN as required:
if branch protection/rulesets are not readable, assume every check this
workflow produces may be required.

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT45 - Missing Concurrency Groups</strong> · 212 min/mo · LOW · 3 across 3 wf</summary>

**Where:** `sync-templates.yml:3` (sync-templates), `sync_renovate-changesets.yml:2` (changeset), `trigger-cloud-tests.yml:6` (trigger)
**Evidence:** workflow triggers on push but declares no `concurrency:` (top-level or per-job) - superseded runs keep occupying a runner; workflow triggers on pull_request but declares no `concurrency:` (top-level or per-job) - superseded runs keep occupying a runner
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt45--missing-concurrency-groups

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT45 - Missing Concurrency Groups.
Where: sync-templates.yml:3 (sync-templates); sync_renovate-changesets.yml:2 (changeset); trigger-cloud-tests.yml:6 (trigger).
What ci-speedup saw: workflow triggers on push but declares no `concurrency:` (top-level or per-job) - superseded runs keep occupying a runner; workflow triggers on pull_request but declares no `concurrency:` (top-level or per-job) - superseded runs keep occupying a runner
Saving: ~212 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt45--missing-concurrency-groups

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT36 - Cron Schedule Too Frequent</strong> · 133 min/mo · LOW · 2 across 2 wf</summary>

**Where:** `cron-alpha-publish.yml`, `renovate.yml`
**Tier-2 note:** measured wall-clock-neutral instance(s) of this pattern did not have matching render-ready `runner_minute_spine` source rows, so they are kept here instead of rendered as source-backed savings cards. Their computed neutrality certificate(s) (`non_pr_event`) are stamped in findings.json and re-derived by verify_report.
**Evidence:** 1 scheduled run(s) in 1 consecutive same-head_sha group(s) re-ran without a code change in the sampled schedule slice (1% of 100 schedule run(s)); ~102 runner-min/mo of schedule-event compute (mean over 20 timed run(s); ×0.60 to the 30d volume (60 runs); 100-run recent slice (not a full 30d census)).; 2 scheduled run(s) in 2 consecutive same-head_sha group(s) re-ran without a code change in the sampled schedule slice (2% of 100 schedule run(s)); ~31 runner-min/mo of schedule-event compute (mean over 20 timed run(s); ×1.20 to the 30d volume (120 runs); 100-run recent slice (not a full 30d census)).
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt36--cron-schedule-too-frequent

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT36 - Cron Schedule Too Frequent.
Where: cron-alpha-publish.yml; renovate.yml.
What ci-speedup saw: 1 scheduled run(s) in 1 consecutive same-head_sha group(s) re-ran without a code change in the sampled schedule slice (1% of 100 schedule run(s)); ~102 runner-min/mo of schedule-event compute (mean over 20 timed run(s); ×0.60 to the 30d volume (60 runs); 100-run recent slice (not a full 30d census)).; 2 scheduled run(s) in 2 consecutive same-head_sha group(s) re-ran without a code change in the sampled schedule slice (2% of 100 schedule run(s)); ~31 runner-min/mo of schedule-event compute (mean over 20 timed run(s); ×1.20 to the 30d volume (120 runs); 100-run recent slice (not a full 30d census)).
Saving: ~133 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt36--cron-schedule-too-frequent

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT46 - Superseded Runs Not Cancelled (Missing Concurrency or `cancel-in-progress: false`)</strong> · 18 min/mo · MEDIUM · 3 across 3 wf</summary>

**Where:** `sync-templates.yml`, `sync_renovate-changesets.yml`, `trigger-cloud-tests.yml`
**Tier-2 note:** measured wall-clock-neutral instance(s) of this pattern did not have matching render-ready `runner_minute_spine` source rows, so they are kept here instead of rendered as source-backed savings cards. Their computed neutrality certificate(s) (`post_completion_waste`) are stamped in findings.json and re-derived by verify_report.
**Evidence:** 7 run(s) across 1 branch(es) were superseded (a newer run started before they finished) in the sampled window; ~6-94 runner-min/mo of cancellable-remainder compute - the lower figure credits only the 93% mean remainder each superseded run would have burned AFTER its successor started, not the whole run (mean over 10 timed run(s); ×0.38 to the 30d volume (38 runs); 100-run recent slice (not a full 30d census)). Superseded attribution is INFERENCE - the API marks no run 'cancelled-by-concurrency'.; 1 run(s) across 1 branch(es) were superseded (a newer run started before they finished) in the sampled window; ~10-630 runner-min/mo of cancellable-remainder compute - the lower figure credits only the 100% mean remainder each superseded run would have burned AFTER its successor started, not the whole run (mean over 10 timed run(s); ×11.21 to the 30d volume (1121 runs); 100-run recent slice (not a full 30d census)). Superseded attribution is INFERENCE - the API marks no run 'cancelled-by-concurrency'.; 1 run(s) across 1 branch(es) were superseded (a newer run started before they finished) in the sampled window; ~1-160 runner-min/mo of cancellable-remainder compute - the lower figure credits only the 83% mean remainder each superseded run would have burned AFTER its successor started, not the whole run (mean over 10 timed run(s); ×17.60 to the 30d volume (1760 runs); 100-run recent slice (not a full 30d census)). Superseded attribution is INFERENCE - the API marks no run 'cancelled-by-concurrency'.
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt46--superseded-runs-not-cancelled-missing-concurrency-or-cancel-in-progress-false

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT46 - Superseded Runs Not Cancelled (Missing Concurrency or `cancel-in-progress: false`).
Where: sync-templates.yml; sync_renovate-changesets.yml; trigger-cloud-tests.yml.
What ci-speedup saw: 7 run(s) across 1 branch(es) were superseded (a newer run started before they finished) in the sampled window; ~6-94 runner-min/mo of cancellable-remainder compute - the lower figure credits only the 93% mean remainder each superseded run would have burned AFTER its successor started, not the whole run (mean over 10 timed run(s); ×0.38 to the 30d volume (38 runs); 100-run recent slice (not a full 30d census)). Superseded attribution is INFERENCE - the API marks no run 'cancelled-by-concurrency'.; 1 run(s) across 1 branch(es) were superseded (a newer run started before they finished) in the sampled window; ~10-630 runner-min/mo of cancellable-remainder compute - the lower figure credits only the 100% mean remainder each superseded run would have burned AFTER its successor started, not the whole run (mean over 10 timed run(s); ×11.21 to the 30d volume (1121 runs); 100-run recent slice (not a full 30d census)). Superseded attribution is INFERENCE - the API marks no run 'cancelled-by-concurrency'.; 1 run(s) across 1 branch(es) were superseded (a newer run started before they finished) in the sampled window; ~1-160 runner-min/mo of cancellable-remainder compute - the lower figure credits only the 83% mean remainder each superseded run would have burned AFTER its successor started, not the whole run (mean over 10 timed run(s); ×17.60 to the 30d volume (1760 runs); 100-run recent slice (not a full 30d census)). Superseded attribution is INFERENCE - the API marks no run 'cancelled-by-concurrency'.
Saving: ~18 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt46--superseded-runs-not-cancelled-missing-concurrency-or-cancel-in-progress-false

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

<details>
<summary><strong>OPT65 - Billing Rounding Waste from Tiny Matrix Legs</strong> · 8 min/mo · LOW · 1 across 1 wf</summary>

**Where:** `cron-alpha-publish.yml` (Full test suite / Workspace Tests / test-docker (azure))
**Tier-2 note:** measured wall-clock-neutral instance(s) of this pattern did not have matching render-ready `runner_minute_spine` source rows, so they are kept here instead of rendered as source-backed savings cards. Their computed neutrality certificate(s) (`below_cluster_floor`) are stamped in findings.json and re-derived by verify_report.
**Evidence:** 1 sampled `Full test suite / Workspace Tests / test-docker` matrix run(s) had exact billing-rounding waste: sum(ceil(job_seconds/60)) - ceil(sum(job_seconds)/60) = 1 sampled billable minute(s), scaled to ~8 billable min/mo (63/30d ÷ 8 sampled successful run(s)). Every credited leg is a tiny same-runner matrix leg, and each credited run's combined leg p50 stays below the 772s cluster floor.
**Catalog (background + fix recipe):** https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt65--billing-rounding-waste-from-tiny-matrix-legs

#### 🤖 Prompt for your coding agent

```text
ci-speedup measured the pattern below but does NOT prescribe the fix -
investigate it in the repo and apply a safe change.

Pattern: OPT65 - Billing Rounding Waste from Tiny Matrix Legs.
Where: cron-alpha-publish.yml (Full test suite / Workspace Tests / test-docker (azure)).
What ci-speedup saw: 1 sampled `Full test suite / Workspace Tests / test-docker` matrix run(s) had exact billing-rounding waste: sum(ceil(job_seconds/60)) - ceil(sum(job_seconds)/60) = 1 sampled billable minute(s), scaled to ~8 billable min/mo (63/30d ÷ 8 sampled successful run(s)). Every credited leg is a tiny same-runner matrix leg, and each credited run's combined leg p50 stays below the 772s cluster floor.
Saving: ~8 runner-min/mo - off the merge-gating critical path, so ~0 developer wall-clock (a cloud-bill cut, not a merge-wait cut).

Read the catalog entry (background, fix recipe, and guardrail):
  https://github.com/starslingdev/skills/blob/8c724c95eca0b6bf4ccefc411197c23593892110/skills/ci-speedup/references/optimization-patterns.md#opt65--billing-rounding-waste-from-tiny-matrix-legs

NEVER BUY SPEED BY CHECKING LESS
- The commit that merges must still be verified by exactly what verifies
  it today. Unless the finding above IS that reduction, do not: delete or
  narrow matrix legs so fewer configurations are tested; add
  `continue-on-error`, `|| true`, or any other exit-code suppression;
  narrow or remove a required status check, or change a job so a required
  check stops reporting; skip tests behind a path/branch filter that do
  cover the change; or cut test counts, timeouts, or retries in a way
  that weakens the signal rather than the cost.
- Not running a check against a change it cannot fail on is NOT checking
  less, and several catalog fixes work exactly that way: a `paths:` /
  `paths-ignore:` filter, a draft or job-level `if:`, changed-scope test
  selection. Those stay in bounds as long as the commit that merges is
  still verified by every check its own change could fail - follow the
  guardrail on the catalog recipe where this prompt links one, because
  that is the half it exists to protect.
- A pipeline that finishes sooner because it verifies less is a
  regression, not a win. If that is the only way to make this faster, say
  so and stop.

Do: confirm the pattern at each location above, recover the intent from git
history, and apply the catalog's fix recipe where it is safe. State the
failure mode and how you have guarded it before shipping.
```

</details>

> [!TIP]
> **+8 more hygiene pattern(s) (26 occurrence(s)) not shown** - lower bill saving, kept in the findings JSON so nothing is dropped.

## 🗄️ Data sources

> **Where this data comes from**
>
> - **Critical path + step P50:** the committed ci-speedup audit of `mastra-ai/mastra`, scanned **2026-12-02** - P50 over **204 runs / 1583 jobs** across 25 workflows (latest runs at scan time).
> - **Data-collection cost:** **589 gh API call(s)** in ~3m 58s (2 failed - see the coverage note) - adaptive sampling - a 10-run shallow pass over every workflow, then 1 of 8 PR-gating pole candidate(s) deepened to 20 runs, plus 10 bill-pole workflow candidate(s) deepened to 20 runs for the runner-minute source block (the gate, drill-set, and floor are full-depth; other finding-level values may still rest on the shallow sample).
> - **Which checks gate (the critical-path ordering):** measured from **20/20 sampled PRs**.
> - **Gate chain:** the headline gate is the `Detect affected tests` → `Unit and E2E Tests / Durable Stream Tests / Worker takeover (Redis + Postgres)` chain (`needs:`-serialized - members' times ADD); the report's per-check orderings rank individual checks by their own time.
> - ⚠️ **2 run job-timing fetch(es) failed** (coverage gap - a gh error/timeout, more likely under the concurrent per-run jobs sampling); those runs are excluded from the level-1-2 P50 sample, not laundered into 'ran no jobs / clean'.
> - **Narrowed to merge-blocking checks:** 51 non-required check(s) excluded from the critical path - `Build`, `CodeRabbit`, `Combined Store Tests / setup`, `Combined Store Tests / test (astra)` +47 more. They run on PRs but aren't required and nothing required `needs:` them, so speeding them moves no time-to-merge (they remain in the findings JSON + any off-path hygiene).
> - **Step internals + cross-run checks (the per-pole drill-downs):** the pole jobs' raw logs, fetched **2026-12-02T09:46:32.408291+00:00** (newer than the critical-path audit above). Each drill-down is **one representative run** of that job - the one closest to its typical time (for a bimodal job, a representative of the slow mode the drill explains), linked + labelled per pole - and the **Cross-run check** validates the load-bearing magnitude (median + range) across several runs.

| Source                                          | Coverage                                                                                                                                                                                                 | Used for                                                                                                                                |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| ci-speedup static scan (skill commit `8c724c9`) | All `.github/workflows/*.yml` under the analyzed tree (5e174f0)                                                                                                                                          | Static pattern detection (full OPT catalog)                                                                                             |
| gh runs/jobs API (timestamps)                   | 204 runs / 1583 jobs sampled                                                                                                                                                                             | Critical-path + per-step P50                                                                                                            |
| job logs                                        | 2 job log(s) sampled                                                                                                                                                                                     | Step internals + cross-run magnitude (deeper levels)                                                                                    |
| cache hit/miss log probe                        | 9 job log(s) read (capped at 24 for the repository)                                                                                                                                                      | Splitting a cached job's runs into cache hits and misses                                                                                |
| workflow YAML                                   | 25 from the analyzed checkout                                                                                                                                                                            | `on:` triggers, matrix/shard axes, job timeouts (detector inputs)                                                                       |
| cache hit/miss verdicts                         | 4 candidate cache(s) held back (Build, Detect affected tests, Memory Tests, snapshot): most commonly, no dependency install follows the cache, so the cache is not shown to speed anything up.           | Why a candidate cache produced no finding and no uncredited line                                                                        |
| runner class: held back                         | 1 candidate job(s) held back (Build and Upload Studio): the job ran on more than one runner label, but not often enough on two of them to compare their medians.                                         | Why a job that ran on more than one runner label, or a long pole whose step timings could not be read, produced no runner-class finding |
| type-aware lint: held back                      | 1 candidate lint job(s) held back (Lint): the lint step hands lint to another tool or action (such as turbo, nx, lerna, make, Next.js or a node script) whose own configuration this audit did not read. | Why a slow lint job with type-aware ESLint produced no finding                                                                          |
| tool swap: held back                            | 1 candidate long pole step(s) held back (Lint (Run lint and format checks)): the slow step hands off to a task runner whose target scripts this audit could not resolve.                                 | Why a slow step on a long pole that may run a tool with a native drop-in produced no tool-swap finding                                  |

**Data freshness.** Analyzer ran at `2026-12-02T09:46:32.408291+00:00`; workflow YAML is read from the analyzed tree at commit `5e174f0`. Timing and activity counts reflect the sampled runs over a rolling 30-day window at scan time. 589 gh API queries were made. **Note:** 2 gh API call(s) failed during collection, so a few runs/jobs are absent from the sample - the P50s are over marginally fewer runs than the totals above.

> _The runner-minute / cost-spine figures in this report keep the full sample by design (they size total compute, not the critical path), so they still include the earlier configuration; a duration- or structure-changing edit (e.g. a shard split) blends both layouts._

_The concurrent checks (the Contents critical path) are P50 across sampled PRs. The per-step timeline + the drill are **one representative run** - the one closest to the P50 time - so they are absolute for that run, not P50. The **categorical cause** is stable across runs; where a **Cross-run check** is shown it gives the magnitude's median + range across several runs, so the single run's number isn't taken on faith. Per-step bars are scaled within each drill._

_The drill bars are plain-English labels for what's in the job log (e.g. a `DB migrations` bar is logged as `Total Migration Time:`). To verify any number, follow the pole's **🔗 Audit** link to the gating step, expand it, and search (Ctrl-F) for the verbatim strings the Audit line lists - GitHub anchors to the step, not an exact log line._

---

Generated by [StarSling](https://starsling.dev) 💫
