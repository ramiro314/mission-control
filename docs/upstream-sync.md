# Syncing the fork with upstream

This repository is a fork. `ramiro314/mission-control` (`origin`) is upstream
`teamupstart/mission-control` (`upstream`) plus a small, deliberate layer of fork changes. This
runbook is how an agent brings upstream's new commits into the fork. It is the source of truth
for every sync; the plan that set it up is [docs/plans/upstream-sync/plan.md](plans/upstream-sync/plan.md).
Its counterpart, [proposing a fork feature upstream](upstream-contribution.md), sends a fork
feature the other way, as one upstream pull request per feature.

What the fork changes, feature by feature, is recorded in GitHub `fork-feature` tracking issues
([docs/fork/README.md](fork/README.md)). Every sync reads them before merging (section 2) and
records what it changed in its PR's "Fork feature changes" section (section 7).

## When a sync runs

A [recurring mission](recurring-missions.md) named **Sync fork with upstream** runs this runbook
weekly, **Mondays at 09:00** in the operator's local time zone (cron `0 9 * * 1`,
`America/Los_Angeles`). It lives on the operator's daemon, not in this repository, so open
**Missions** to see or edit it. Each run files one ordinary backlog task against this repository
whose body tells the agent to follow this runbook and to exit without a branch or PR when upstream
has nothing new (section 1).

| Setting | Value | Why |
| --- | --- | --- |
| Missed runs | Coalesce to latest | A laptop closed for weeks files one catch-up sync, not one per Monday. |
| Overlap | Skip if active | A sync still open, for example a PR waiting for the human to merge, is not stacked on. |
| Agent | Inherit | The `ship` kind's agent in Settings -> Models runs it. |
| After work | None | The runbook already ends at the PR and CI hand-off (section 9). |
| Completion | Complete the task automatically | A "nothing new" run opens no PR, so no merge would ever close its task, and Skip if active would then skip every later Monday. |

A sync can also be started by hand with **Run now** on the mission, or by filing the same task
yourself.

## Remotes

| Remote | Repository | Role |
| --- | --- | --- |
| `origin` | `https://github.com/ramiro314/mission-control.git` | The fork. Sync PRs land on its `main`. |
| `upstream` | `https://github.com/teamupstart/mission-control.git` | The original. Read only: never push to it. |

Add `upstream` if a checkout lacks it:

```sh
git remote add upstream https://github.com/teamupstart/mission-control.git
```

## 1. Check for anything new

```sh
git fetch origin
git fetch upstream
git rev-list --count origin/main..upstream/main
```

If the count is `0`, upstream has nothing the fork lacks. Stop here: no branch, no PR. Report
that the fork is already current and end the task.

## 2. Check the new commits against the fork's features

Before merging, read what upstream is bringing in and compare it with every **active** fork
feature, that is every open tracking issue:

```sh
git log --oneline --no-merges origin/main..upstream/main
git diff --stat origin/main...upstream/main
gh issue list --repo ramiro314/mission-control --label fork-feature --state open --limit 100 --json number,title,labels,body
```

An issue body can lag `main` by up to a day: a merged PR's "Fork feature changes" reach it only
at the next refresh. Read each feature as it will stand once those apply, without writing
anything:

```sh
node scripts/fork-delta.mjs pending              # merged PRs whose changes are not applied yet
node scripts/fork-delta.mjs show <slug>          # one feature's issue with them overlaid
```

For each active feature, check the new commits, their PR titles and any plan docs they add
against the issue's three sections:

- **Behavior contracts**: does an upstream change break or duplicate something the fork promises?
- **Upstream behavior it assumes**: does upstream change a behavior the feature relies on? This
  is the check that catches a design conflict with no textual conflict, as #1148 did for the
  fork's "Complete frees the worktree".
- **Upstream surfaces touched**: does upstream change a module, route, protocol type, database
  column or UI view the feature lists?

Record every hit, and every feature you checked with no hit, for the PR's "Conceptual conflicts"
section (section 9). A hit that would remove or rework a fork feature follows rule 3 of
section 4: stop and `request_input` before acting on it. A hit that needs no change (upstream
touched a surface, the fork's contract still holds) is recorded with the reason.

## 3. Merge, never rebase

Every sync is a merge commit on a fresh branch off `origin/main`, landed by pull request:

```sh
git switch -c sync/upstream-$(date +%F) origin/main
git merge --no-ff upstream/main
```

- Never rebase the fork onto upstream, and never force-push. Upstream's SHAs are kept, so
  `git merge-base --is-ancestor upstream/main HEAD` holds after the merge and the next sync
  only sees newer commits.
- The merge commit is the whole sync. Follow-up commits on the same branch carry any removal
  or repair the merge needs, each with its own message.

## 4. Resolve conflicts: upstream wins

The conflict policy for every sync:

1. **Upstream wins.** Take upstream's side of a textual conflict first.
2. **Re-apply a fork change on top of upstream** when it still makes sense against upstream's
   new code. Keep the re-application as small as the fork change was.
3. **Ask before removing or reworking a fork feature.** If upstream's change makes a fork
   feature redundant, contradictory, or impossible to keep as it is, stop and call
   `request_input` with the conflict, the options, and a recommendation. Do not delete or
   redesign a fork feature on your own. A conflict the approved sync plan already resolves
   does not need to be asked again.

Also look for **design conflicts** that merge cleanly as text. A file can merge without markers
and still carry two behaviors for the same control. Read upstream's new commits, their PR
titles and any plan docs they add, and ask whether a fork feature touches the same routes,
protocol types, UI views or database columns. The feature check in section 2 is how that
question gets asked systematically.

### Worked example: Complete and the worktree (sync of 2026-09-29)

Fork PR #17 made freeing a task's worktree on **Complete** an opt-in checkbox, with a safety
preview at `GET /api/tasks/:id/free-preview`. Upstream #1148 made Complete always reset and
return task-owned worktrees, and added a safe automatic return after Kill.

- Text conflicts: `src/server/routes.ts` (the complete handler), `docs/dispatch-and-backlog.md`
  and `docs/worktrees-and-checks.md`. Each took upstream's side.
- Design conflict: `CompleteModal.tsx`, `App.tsx`, `api.ts`, `protocol.ts`, `tasks.ts` and
  `actions.ts` merged cleanly as text but would have shipped both behaviors. The human decided
  to adopt upstream's, so the sync removed the rest of #17: the checkbox, the preview route,
  the `freeWorktree` request field, `TaskFreePreview`, `worktreeFreeability`, their tests, e2e
  spec and route-surface entry. The removal was checked with this search, which returns
  nothing (it skips plan history and this page, which name the symbols on purpose):
  `git grep -e free-preview -e freeWorktree -e TaskFreePreview -e worktreeFreeability -- . ':!docs/plans' ':!docs/upstream-sync.md'`
- Because removing #17 was a decision about a fork feature, it was asked first and recorded in
  the plan (decision D1), which is exactly what rule 3 requires.

## 5. Dependencies: upstream's versions plus fork-only entries

Every dependency takes upstream's version. The fork adds entries but never moves a version
upstream already pins. The fork's `package.json` differs from upstream's only by:

| Entry | Why the fork has it |
| --- | --- |
| `scripts.test` (routes through `test:run`) | Flake-aware testing: one JUnit-capable test invocation. |
| `scripts["test:run"]` | Flake-aware testing: the shared `node --test` invocation with optional JUnit output. |
| `scripts["build:flake-report-action"]` | Regenerates `.github/actions/mission-flake-report/`. |
| `devDependencies.esbuild` | Used by `scripts/build-flake-report-action.ts`; pinned to the version upstream's lockfile already resolves. |
| `scripts["docs:links"]` | Docs-only CI: the link check the `docs checks` job runs. |
| `scripts["build:clone-tree-native"]` | Builds the clone-tree native addon that `build-native.mjs` and the smoke check also cover. |
| `scripts["test:timings"]` | CI time-to-green: regenerates `test/shard-timings.json` from a CI run. |
| `scripts.package`, `scripts["prerecover:database"]` (`node scripts/require-macos.mjs && ...`) | Linux support: both are macOS-only and refuse cleanly elsewhere. |
| `scripts["dev:electron"]` (the `Frame latency is negative` filter) | Drops a Chromium log line that floods the dev console on Linux. |
| `scripts.typecheck` (`node --max-old-space-size=8192 ...tsc --noEmit`) | Upstream plus the fork no longer typechecks within Node's default 4 GB heap (about 5 GB since the 2026-11-28 sync); CI's `gates` job and local runs both go through this script. |

When `package.json` or `package-lock.json` conflicts, do not resolve it hunk by hunk:

```sh
git show upstream/main:package.json > package.json
# re-add only the fork-only entries in the table above
git show upstream/main:package-lock.json > package-lock.json
npm install
git diff upstream/main -- package.json package-lock.json
```

The final diff must show only the fork-only entries. Bumping a dependency is upstream's job;
the fork has no Dependabot and takes new versions through this sync.

## 6. Fork-only surface a sync must preserve

These exist only in the fork. A sync keeps them working, and a conflict with one follows rule 3.
The full list, with each feature's contracts and surfaces, is the open `fork-feature` tracking
issues (section 2); the highlights are:

- **Flake-aware testing and its report action**: `.github/actions/mission-flake-report/`,
  the fork's changes to `.github/workflows/ci.yml` and `.github/actions/run-unit-shard/`,
  `skills/testing-setup/` (with its copy of the action), `skills/deflake/`, the
  `set_affected_tests_command` MCP tool and `src/server/testing-setup.ts`.
- **Docs-only CI**: `skills/docs-only-ci/` (with its two step scripts in `assets/`),
  `test/docs-only-ci-scripts.test.ts`, `test/docs-only-ci-template.test.ts`, the `changes`,
  `docs checks` and `CI result` jobs in `.github/workflows/ci.yml` with the docs-only condition
  on `gates`, `voice-recognizer`, Node 24 unit, `build-smoke-node-24` and E2E, and the `docs:links` script in
  `package.json`.
- **CI time-to-green**: in `.github/workflows/ci.yml`, the Node 26 jobs' `if:` that keeps them off
  pull requests, the `build-smoke-node-24` and `build-smoke-node-26` jobs, and the missing `Build`
  and `Smoke the built bundles` steps in `.github/actions/run-unit-shard/action.yml`, whose files
  come from `scripts/unit-shard.mjs` (balanced by the generated `test/shard-timings.json`) rather
  than `--test-shard` and which uploads `unit-junit-*` artifacts for `npm run test:timings`, the
  shard counts set by the "Shard budget" comment (three Node 24 unit and fourteen E2E shards, a
  pull request peak of exactly 20 jobs since upstream's `voice-recognizer` job, accepted in the
  2026-11-28 sync), the
  shared E2E `dist/` (`build-smoke-node-24`'s `Pack dist for E2E` and `Upload dist for E2E` steps,
  and the `e2e` job's need on it and its `Download dist` and `Unpack dist` steps in place of
  `Build`), and tree reuse on `main`: the `changes` job's `actions: read` and `pull-requests: read`,
  its `Record tested tree`, `Upload tested tree` and `Detect reused tree` steps and `tree_reused`
  output, the `tree_reused` clause in the gated jobs' `if:` and `CI result`'s `DOCS_ONLY` env,
  `scripts/ci-tree-reuse.sh` and `test/ci-tree-reuse.test.ts`. An upstream change that adds build or
  smoke back to the shard, returns it to `--test-shard`, or adds a Node 26 job, needs the same
  treatment, and an upstream job that joins the gated five takes the `tree_reused` clause too. An
  upstream job that runs on pull requests, or a change to either shard count, has to fit the 20-job
  budget. An upstream change that gives the `e2e` job its own `Build` step again drops the shared
  `dist/`.
- **The sync-branch PR policy skip**: the `if:` on the `gates` job's `Check pull request policy`
  step that skips a `sync/upstream-*` head, because a sync's range carries upstream's own commits
  (agent trailers, the release CHANGELOG). `test/init-script.test.ts` pins it; an upstream change
  to that step keeps the clause.
- **Shape tasks**: the `shape` task kind, **Shape this**, `src/server/plans/shape.ts`, and
  `skills/grill/`.
- **Tickets**: `skills/tickets/`, ticket creation and adoption through `create_task`, and
  mirroring a shape task's tickets to a task source.
- **Wait for CI**: the workflow block that waits for pull-request CI and reads flakes in the
  Inspector (`src/shared/wait-for-ci.ts`).
- **The fork-only `package.json` entries** in section 5.
- **Fork-only docs**: this runbook, [docs/upstream-contribution.md](upstream-contribution.md),
  [docs/fork/README.md](fork/README.md), `.agents/memory/upstream-sync.md`,
  `.agents/memory/upstream-contribution.md`, and the plans under `docs/plans/` that upstream
  does not have.
- **Fork tracking scripts**: `scripts/fork-delta.mjs`, `scripts/fork-report.mjs` and
  `scripts/fork-migrate.mjs`, with their tests.

## 7. Record the feature changes in the PR

A sync edits no file to record what it did to the fork's features, and it never edits a
tracking issue. Its PR carries the `fork:upstream-sync-process-and-fork-ledger` label and a
"Fork feature changes" section in the format [docs/fork/README.md](fork/README.md) describes,
which the refresh applies to the issues after the human merges the PR:

1. **Statuses.** A `#### Status` block for each feature the sync changes: `superseded` for one
   upstream replaced, `removed` for one the sync removed, `upstreamed` for one upstream accepted
   from the fork ([proposing a fork feature upstream](upstream-contribution.md#6-close-the-loop)),
   with a note naming the upstream PR (for example "superseded by upstream #1148"). The refresh
   adds the date and the sync PR's number when it closes the issue.
2. **Moved surfaces.** For an active feature whose paths moved, a replacement
   `#### Upstream surfaces touched` block with the corrected text.
3. **Bases.** Each block's `base:` line comes from `node scripts/fork-delta.mjs base <slug>
   "<section>"`, or `base <slug> Status` for a Status block.

A sync that changes no feature writes `none`. The status header (synced version, ahead and
behind counts) is no longer measured by hand: `scripts/fork-report.mjs` computes it.

## 8. Gates

Run every gate locally before opening the PR. `npm run smoke` and `npm run test:e2e` need
`npm run build` first.

```sh
npm run typecheck
npm run lint
npm test
npm run build
npm run smoke
npm run test:e2e
```

Also record for the PR:

```sh
git merge-base --is-ancestor upstream/main HEAD && echo "upstream/main is an ancestor"
git diff upstream/main -- package.json
```

When a gate fails, do not fix anything yet. First work out where the failure comes from, with
[When a gate fails: the sync, upstream, or the machine](#when-a-gate-fails-the-sync-upstream-or-the-machine).

## 9. Pull request and CI hand-off

- Push `sync/upstream-<date>` to `origin` and open one PR against the fork's `main`, following
  the `mission-pull-request` skill. List upstream's new PRs, every conflict and how it was
  resolved, anything asked under rule 3, and any deviation from this runbook.
- The PR has a **Conceptual conflicts** section from section 2: one line per active feature,
  naming either the upstream commit that touches its contracts, assumptions or surfaces and how
  that was resolved, or "no hit". It also has the "Fork feature changes" section from section 7.
- Wait for the PR's CI to go green and fix what fails.
- **The human merges.** The agent never merges a sync PR.
- **Hand-off: press Run now after merging.** The sync's feature changes reach the tracking
  issues and the fork status snapshot only when the "Refresh fork status" mission applies them.
  The hand-off tells the human to press **Run now** on that mission after merging the sync PR;
  otherwise the next daily run catches it.

## When a gate fails: the sync, upstream, or the machine

A gate that fails on the sync branch has one of three causes, and each has a different answer:
the sync broke it, it was already failing on upstream, or the machine is the problem. Decide
which before changing any file. In the first sync (PR #62) this was the most expensive work:

- Two unit files hung and `desktop-startup` timed out only because the machine was at a load
  average near 250. They passed unmodified after a reboot, and the fixes written for them were
  reverted.
- `board-empty-columns` and `workflow-builder-electron` failed on a clean `upstream/main`
  checkout too.
- A quick baseline checkout that shared the branch's `node_modules` produced 35 failures of its
  own, so it could not be trusted.

### First checks

Record the machine load, then rerun the failing file or spec alone:

```sh
uptime
sysctl -n hw.ncpu   # core count on macOS; `nproc` on Linux
node --test --import ./test/setup-state.mjs --import tsx test/<file>.test.ts
npm run test:e2e -- e2e/specs/<spec>.spec.ts
```

A load average above the core count is heavy load. A failure seen only under heavy load is
suspect: do not act on it until it has been rerun on an idle machine. If the load does not come
down (other sessions, a stuck process), ask the human instead of patching the test.

### A clean upstream baseline

If the failure survives the rerun, build a baseline: a separate worktree at `upstream/main`
with its own `npm ci` and its own `npm run build`. Never symlink or copy the sync branch's
`node_modules` or `dist` into it. The baseline is only evidence if nothing in it comes from the
branch under test.

From the sync branch's checkout:

```sh
git fetch upstream
BASELINE=../mission-control-upstream-baseline
git worktree add --detach "$BASELINE" upstream/main
(cd "$BASELINE" && npm ci && npm run build)
```

The sync branch needs its own `npm run build` too, which the gates in section 8 already ran.

### Compare both trees

Run the same test on both trees with repeats, one tree at a time, and record `uptime` before
each run. A single pass or a single failure says nothing about a flake. Two things skew the
comparison if they are skipped:

- **Let the load settle between runs.** The first tree's run raises the load average on its
  own, so wait until `uptime` is back under the core count before starting the second tree.
- **Run the test once in the baseline with its output visible before repeating it.** The first
  run in a fresh worktree does one-time setup (an Electron test downloads the Electron binary),
  and that must not be counted as a failure of the test.

A Playwright spec, run once in the sync branch's checkout and once in `$BASELINE`:

```sh
uptime
npm run test:e2e -- e2e/specs/<spec>.spec.ts --repeat-each=10
```

The last lines of the output give the failure rate: `failed` over `failed` plus `passed`.

A `node --test` file, run once in each tree:

```sh
uptime
fail=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  node --test --import ./test/setup-state.mjs --import tsx test/<file>.test.ts > /dev/null 2>&1 || fail=$((fail + 1))
done
echo "failed $fail/10"
```

Remove the baseline worktree when the comparison is done, and confirm it is gone:

```sh
git worktree remove "$BASELINE"
git worktree list
```

No `--force` is needed: `node_modules`, `dist` and `test-results` are ignored, so the baseline
counts as clean. If git refuses, the baseline holds a tracked change or an untracked file, which
means something edited it; look at that before removing it. Remove only the worktree this
procedure created, and leave any other worktree in the list alone.

### What to do in each case

| Result | Cause | Action |
| --- | --- | --- |
| Fails only on the sync branch | The sync | Fix it in the sync PR, as a follow-up commit on the sync branch (section 3). |
| Fails on both trees | An upstream flake | Do not patch upstream's files unless the fix is small and clearly correct. Record it in the PR's "Known gaps" with both failure rates, and suggest sending it upstream under "Follow-up work". |
| Fails on neither tree once the machine is idle | The machine | Change nothing, and undo any fix already made for it. |

A patch to an upstream-owned file is a deviation from this runbook. It can conflict in the next
sync, so list it in the PR (section 9) along with the failure rates before and after the patch.

### Evidence for the PR

Put in the PR description, under "Evidence" or "Known gaps", for each test that was compared:

- The SHA of each tree (`git rev-parse --short HEAD` in both).
- The exact commands that were run.
- The failure rate on the sync branch and on `upstream/main`, as `failed/runs`.
- The `uptime` line recorded before each run.

## The fork's Release workflow is disabled

`.github/workflows/release.yml` is upstream's release pipeline. It needs Upstart's
`mission-control-release` GitHub App and conventional squash titles, and the fork has neither,
so it failed on every push to the fork's `main`. It is disabled in the fork through GitHub:

```sh
gh workflow disable release.yml -R ramiro314/mission-control
```

The file itself stays byte-identical to upstream's, so it never conflicts in a sync. Do not
edit or delete it, and do not re-enable it.
