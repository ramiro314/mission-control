# AGENTS.md

## Project overview

Mission Control is a local control plane for Claude Code, Codex, and Pi sessions, built with Node.js, TypeScript, React, Vite, Electron, Hono, Zod, and SQLite. See [package.json](package.json) for supported versions and [package-lock.json](package-lock.json) for the resolved dependencies.

Read the [documentation index](docs/README.md) for product behavior and setup. Before changing a subsystem, read:

- [Architecture and lifecycle](docs/agent-guides/architecture.md)
- [Change contracts](docs/agent-guides/change-contracts.md)
- [Ensemble extension guide](docs/ensembles.md)
- [Original agent guide backup](docs/archive/backups/AGENTS.old) for historical detail

## Commands

The CI gates job runs `scripts/check-doc-links.mjs` for local documentation links.

Run commands from the repository root with Node.js 24 or newer.

Package manager: npm (bun migration declined - don't re-ask). The fork tracks `teamupstart/mission-control`, and a second lockfile would conflict on every upstream sync.

```sh
npm install
npm run dev
npm run build
npm run typecheck
npm run lint
npm run konsistent
npm test
npm run test:electron
npm run test:e2e
npm run smoke
npm run package
```

`npm run smoke` and `npm run test:e2e` both require a successful `npm run build` first. `npm run test:e2e` additionally needs the Playwright browser, which `npm install` does not fetch - run `npx playwright install chromium` to install the matching browser. `npm run package` builds the macOS application.

For Apple silicon voice build or test failures, check `swift --version` and
`xcode-select --print-path`. The Swift listener build needs Swift 6.2 or newer and the macOS SDK.
If `swift test` reports `no such module 'XCTest'`, select a full Xcode installation for that
command with `DEVELOPER_DIR`. See [macOS voice build and tests](CONTRIBUTING.md#macos-voice-build-and-tests)
for the commands and the dashboard development path.

Run one test file with the same loader as the full suite:

```sh
node --test --import ./test/setup-state.mjs --import tsx test/session-contracts.test.ts
```

Include `--import ./test/setup-state.mjs` in hand-typed test commands. Keep the preload
contract here and link to it from other guides. Before the test module loads, it gives each
test worker a private temp root (`mctmp-*`), points `TMPDIR` inside it for the worker and its
children, and creates the worker's `mission-test-state-*` directory there. The root is removed
when the worker exits or is stopped by SIGINT, SIGTERM or SIGHUP. A root left by a SIGKILL is
removed by the sweep that starts each `npm test` and `npm run test:electron`, or by
`npm run test:sweep-temp`, once its owner is dead and the root is older than the sweep's age
threshold; a sweep that runs sooner leaves it for a later one.
Both `npm test` and `npm run test:electron` include the preload. Create fixture directories
with `tempDir` from `test/temp-root.mjs`; Oxlint rejects a bare `tmpdir()` in `test/` and
`e2e/` (`repository/test-temp-dirs`). [Test temp directories](docs/test-temp-dirs.md) states
the root, sweep and cleanup contract, including the opt-in cleaner for machines that leaked
fixtures before it existed.

A test worker must load the preload or inherit its capture for `openDb` to accept even
a temp home. An operator can configure a live state home inside the temp directory.
If you export `MISSION_HOME` before running a test, the preload records that path as
live operator state and `openDb` refuses to use it as a fixture. If a test needs
a fixture home, set it in the file body before dynamically importing modules that
resolve the state directory. See `test/ui-config-store.test.ts` for the pattern.

**Where this stops.** `openDb` is not a sandbox. A test that spawns plain `node` and strips
`NODE_TEST_CONTEXT`, `MISSION_TEST_STATE` and the inherited home has not disguised itself as
something else - it has built the daemon's own launch, byte for byte, and no signal can refuse
one without refusing the other. A test can also skip all of this and call
`new DatabaseSync(...)` from `node:sqlite` directly, which never reaches `openDb`. Both are
pinned in `test/db-isolation.test.ts` so the boundary is stated rather than assumed. What the
guard closes is the accident - the missing preamble, the hoisted import, the override applied
one line too late. A child that inherits the worker's environment also inherits its
disposable state home and the preload's capture.

The preload clears inherited `MISSION_HOME` and `FLEET_HOME` and seeds `HARNESS_HOME`.
`envVar` checks those names in that order. Seeding the lowest-priority name lets tests
that set `HARNESS_HOME` select their own fixture database. Use **`MISSION_HOME`** for new
test fixtures and for daemon and operator configuration.

It also clears every inherited executable override (`MISSION_GH_BIN`, `MISSION_CLAUDE_BIN`,
and the rest of `*_BIN` under all three prefixes). Those outrank `PATH`, where most files put
their fakes, so a developer's own override would otherwise send the suite to the real binary.
A test that needs one sets it in its file body, as it does for its home. `TERMINAL` goes too:
it is the Linux default terminal's second launcher, so a developer's value could open real
windows.

The preload also stops a test from leaving a process alive (`test/leak-guard.mjs`). Each
worker sets `MISSION_TEST_LEAK_TAG` to `<worker pid>:<worker start time>`, which every
descendant inherits, and finds tagged processes by reading environments (`ps -E -ww` on
macOS, `/proc/*/environ` on Linux), so a detached grandchild reparented to PID 1 is still
found. At worker exit it kills every process carrying its own tag, prints each command, and
fails the file; a leaked process is a bug in that file, so clean it up rather than loosen the
guard. At worker start it kills every process whose tag is stale, meaning its worker PID is
gone or has another start time, and reports it as leaked by an earlier run without failing:
that is how a runner killed by a timeout or `SIGKILL`, whose own exit half never ran, gets
cleaned up. A live tag belongs to a concurrent worker and is never touched. The one exempt
process is tsx's `esbuild --service` child, which exits when the worker does. The guard stops
where `openDb`'s does under **Where this stops**: a child spawned with a scrubbed environment,
such as a deliberately built daemon launch, drops the tag and is not covered.
`test/test-leak-guard.test.ts` pins both halves.

Under the test runner, `openDb` in `src/server/db.ts` opens only the `harness.db` named by the state home set *right now*, and only
when that home resolves - through symlinks, not just as spelled - to somewhere inside the temp
dir. A missing override, one applied after the path was already frozen, and one naming a real
state dir - under any of its historical names, or wherever the daemon was configured to keep
it - are refused before SQLite is touched at all. An override changed after a connection is
already open is the one case where SQLite has necessarily been opened, by that first call; it
is refused before the cached connection is handed back, so nothing is written through it under
the new home. Outside the test runner the check returns immediately and the daemon opens the
operator's state exactly as it always has.

`--test-concurrency` is deliberately not in that command. It caps how many test *files* run
at once, so naming a single file makes it inert, and carrying it here implied a single-file
run reproduces the suite's concurrency when it cannot.

A spec that launches `src/server/index.ts` needs `dist/native/state-lock.node` before
the daemon starts. The `pretest` script builds the addon. A direct single-file run skips
npm lifecycle scripts, so import and call `ensureNativeStateLockAddon` from
`test/helpers/native-state-lock.ts` before launching the daemon. The helper rebuilds if
its probe fails to load the addon or validate its required exports. This lets the spec
run on its own or in any shard. A CI unit shard runs `npm run pretest` itself
and then `test:run`, so it provisions through the same path as a local `npm test`. Do not let a
spec inherit that artifact from whatever else its shard was dealt - CI deals whole files to
shards by recorded duration (`scripts/unit-shard.mjs`), so adding an unrelated test file
elsewhere in `test/`, or regenerating `test/shard-timings.json`, silently reassigns which files
keep each other working, and that is exactly how shard 6 went red on `main` while every other
shard stayed green.

Provisioning is therefore concurrent by design, and `scripts/build-state-lock-native.mjs`
owns that: it stages the addon sources into a private directory instead of letting `node-gyp
rebuild` delete and recreate `build/` under another builder, and it hands the result to
`scripts/native-addon-publish.mjs` so a daemon starting up never loads a half-written addon.
`test/native-state-lock-provisioning.test.ts` holds both lines.

Publishing is a rename, never a copy onto the published path, and that rule belongs to every
native addon rather than to one builder. Rewriting an addon in place while a live process has
it mapped invalidates macOS's code-signature bookkeeping for that inode, and from then on
every process that loads it is `SIGKILL`ed with an empty stderr - no exception, no log line.
`npm run build:native` runs on every `make start`, so one restart with the previous daemon
still up is enough to make a worktree unable to start a daemon at all. The native builders publish
through `publishNativeAddon`, and `test/native-addon-publish.test.ts` refuses a builder that
copies its own artifact into `dist/native` again.

To reproduce a failure that depends on parallel test files, run `npm test` with
`MISSION_TEST_CONCURRENCY` set to the value in the failing CI job.
[package.json](package.json) defines the local default.

On macOS, `npm test` includes real Electron geometry tests. If `CODEX_SANDBOX=seatbelt`, run `npm test` or `npm run test:electron` with scoped outside-sandbox approval. Do not bypass the preflight or add Chromium flags. On Linux, `--no-sandbox` and `xvfb-run -a` are the sanctioned Electron test setup, and "do not add Chromium flags" refers to the macOS Seatbelt preflight.

CI reports thirty-three non-package jobs on a push to `main`, a tag or a manual run, plus the
"Flaky tests" check run that `flake report` publishes. A pull request runs twenty-five of them:
the eight Node.js 26 jobs (`dependencies-node-26`, six `unit-node-26` shards and
`build-smoke-node-26`) run only when the event is not `pull_request`, so Node.js 26 is checked on
every merge to `main` rather than on every pull request. `changes` decides whether a pull request
touched only `docs/`; on such a pull request `gates`, `voice-recognizer`, the Node.js 24 unit
matrix, `build-smoke-node-24` and E2E skip, while `docs checks` and `flake report` still run, and
`CI result` (job id `ci-result`, the one check branch protection should require) passes only
when every job it needs succeeded or was one of those five skipped. The same five skip on a push
to `main` whose tree was already tested: every pull request run uploads a `tested-tree` artifact,
and `changes` sets `tree_reused=true` only when the pushed commit maps to exactly one merged pull
request whose newest CI run for its head succeeded, was not docs-only, and tested the pushed
commit's tree (`scripts/ci-tree-reuse.sh`; any doubt runs everything, and tags and manual runs
never reuse). It needs every job that runs
on a pull request, so neither `package` nor the Node.js 26 jobs are among them; a Node.js 26
failure on `main` turns that workflow run red instead. Two independent `dependencies` checks use
GitHub-hosted `ubuntu-latest` to produce exact lockfile-keyed `node_modules` caches for Node.js
24 and 26. `gates` (typecheck, lint, `konsistent`, the doc-link check and, on a pull request, the
pull request policy, which the fork skips for a `sync/upstream-*` head because that range carries
upstream's own already-policed commits), `docs checks` (`npm run docs:links` plus every unit test that reads the
repository's real docs, discovered by the pattern its workflow comment names), `voice-recognizer`,
Node.js 24 unit shards, `build-smoke-node-24` and E2E depend only on the Node.js 24 producer;
Node.js 26 unit shards and `build-smoke-node-26` depend only on the Node.js 26 producer, so a
failure in one release does not hide checks for the other. `npm run build` and `npm run smoke`
run once per release, in its `build-smoke` job, not in the unit or E2E shards:
`build-smoke-node-24` uploads the `dist/` it built and smoked as the `dist-node-24` artifact, and
every E2E shard needs that job and downloads it. Unit tests, build and smoke, and E2E shards use
ephemeral GitHub-hosted `ubuntu-latest` runners so pull request jobs remain isolated from shared
self-hosted infrastructure. A pull request's run peaks at twenty concurrent jobs, GitHub Free's
per-account cap: `gates`, `docs checks`, `voice-recognizer`, three Node.js 24 unit shards and
fourteen E2E shards, with `build-smoke-node-24` finished before E2E starts. The "Shard budget"
comment in `ci.yml` holds the arithmetic, and `test/init-script.test.ts` pins it. Every unit and
E2E shard total is derived from its matrix (`strategy.job-total`). The shared unit
steps live in `.github/actions/run-unit-shard/action.yml`, and each unit shard takes its files from
`scripts/unit-shard.mjs`, balanced by the generated `test/shard-timings.json` (regenerate it with
`npm run test:timings -- <run-id>`; see [flaky tests in CI](docs/flaky-tests.md)). The dedicated
Linux voice job restores the pinned recognition and synthesis models and exercises both helpers.
Unit and E2E shards rerun or read retries for their failed tests, and the `flake report` job, the only one granted `checks: write` and
`issues: write`, publishes "Flaky tests" and the flake issues (see
[flaky tests in CI](docs/flaky-tests.md)); its action under `.github/actions/mission-flake-report/`
is generated by `npm run build:flake-report-action`. The separate
pull-request-title workflow adds one lightweight PR-only check that keeps squash subjects parseable
by Release Please. Lint is now a CI job rather than a local-only check, so a lint failure now turns
CI red - `main` carries no branch protection, so that is a signal to act on and not a mechanical
block. See the [contributor lint guidance](CONTRIBUTING.md#commands) for what lint enforces. The
one macOS job, `package (macOS arm64)`, builds an unsigned developer dmg on
`workflow_dispatch` only, pinned to the same image as the signing producer in
`distribution.yml`. It never runs on a push, because a tag push run that does not conclude
`success` gets no signed binary. `.github/workflows/ci.yml` documents the runner and worker policy.

## Working rules

Route new session-initiated requests for operator input or approval, including MCP session control requests, to the attention inbox. Keep their decision controls out of the conversation window.

For new or changed settings, declare the stable searchable key, read/write behavior and access
policy at the owner. Share dashboard validation and mutation effects. Record the reason for
protected or operational controls and update coverage. The fixed `mission_settings` tool supports
find, get and set. See the [setting onboarding contract](CONTRIBUTING.md#onboard-a-setting).

New user-facing features land behind a preview feature flag. Follow [Feature flags](docs/feature-flags.md) for live gates, tests and the preview, default-on, and retirement stages.

For a planned user-facing feature, ask the developer "Should this feature get a 'what's new' card?"
once, on the final implementation phase only (or the sole phase of a single-phase plan). Do not ask
on earlier phases of a multi-phase plan or on ordinary, ad-hoc tasks that are not part of a feature
plan. If multiple final phases can merge in any order, ask only on the one that finishes the feature
(or the phase named by the plan). Only if they say yes, add one entry to
[the registry](src/server/whats-new-registry.ts) in that change. Use a new, never-reused id, the
shipping version, the feature's flag if any, a title and a one- or two-sentence body. See
[What's new cards](docs/ui.md#whats-new-cards).

1. Inspect `git status` before editing. Preserve unrelated changes.
2. Follow existing module ownership and registry patterns. Do not create parallel sources of truth.
3. Add focused tests for behavior changes and regressions.
4. Validate in proportion to the change. UI changes require runtime or visual verification, not diff inspection alone.
5. New UI features and UI behavior changes require a Playwright spec in `e2e/`. See below.
6. Commit only task-related files on a feature branch.
7. A task that attaches more than one repository produces one pull request per repository it changed, and none for a repository it left alone. Each is reviewed, gated, and merged on its own; non-chat tasks finish when all of them have merged. Chat tasks remain open after all their pull requests merge and end when the operator completes them. See [dispatch and the backlog](docs/dispatch-and-backlog.md#attaching-more-than-one-repository) and [chat merge behavior](docs/inspector-and-shipping.md#when-a-tasks-pull-request-merges).

When a review workflow passes, do not rerun it to address Inspector feedback. Fix the feedback, resolve conflicts, push, and monitor that pull request and its CI until green - per pull request, so a session holding one in each of several repositories follows through on each.

## Code style and examples

Use schemas and shared registries instead of hand-parsing or branching on concrete agents.
Oxlint requires request JSON parsing through `src/server/http-body.ts` (`repository/parse-request-body`)
and keeps direct agent equality comparisons and switch cases under `src/server/harness/`
(`repository/agent-comparison`).

Correct:

```ts
const parsed = await parseBody(c, CreatePersonaSchema);
if (!parsed.ok) return parsed.res;

const harness = harnessFor(session.agent);
const permissionModes = harness.permissionModes;
```

Incorrect:

```ts
const input = await c.req.json();
if (session.agent === "claude") {
  // agent-specific behavior copied into a route
}
```

Keep persisted schema migrations next to their upgrade path.

Correct:

```ts
addColumn(d, "tasks", "schedule_id", "TEXT");
d.exec("CREATE INDEX IF NOT EXISTS idx_tasks_schedule ON tasks(schedule_id, status)");
```

Incorrect:

```ts
// Fails on an existing database because CREATE runs before migrate().
CREATE INDEX IF NOT EXISTS idx_tasks_schedule ON tasks(schedule_id);
```

Use shared predicates and exhaustive event handling.

Correct:

```ts
if (canMessage(session)) renderComposer();

switch (msg.type) {
  case "session_upsert":
    setSessions((prev) => new Map(prev).set(msg.session.id, msg.session));
    break;
  case "session_remove":
    dropSessionDrafts(msg.id);
    break;
}
```

Incorrect:

```ts
if (session.tmux || session.wezterm || session.runtime === "sdk") {
  renderComposer();
}
```

A modal's content inset belongs to the shell, never to its children. `.modal` declares
`--modal-inset` once and applies it as `padding-inline`, so anything rendered into a modal at
any depth clears the border without asking. A band that must reach the border - it draws a
background, a divider, or its own scrollport - carries `.modal-bleed` and keeps its own
padding; `.modal-head`, `.modal-body` and `.modal-foot` already do. Never re-declare the
horizontal inset on a child, and never assume a wrapper supplies it.

Correct:

```tsx
<Overlay className="modal si-session-modal" /* … */>
  <h3>Standing instructions this session received</h3>
  <div className="modal-bleed dispatch-body">{fields}</div>
  <footer className="modal-foot">{actions}</footer>
</Overlay>
```

Incorrect:

```tsx
// Flush against the border: the inset was opt-in per region, and `.modal-actions`
// never had a CSS rule at all.
<Overlay className="modal workflow-binding-dialog" /* … */>
  <p>Bind an immutable version.</p>
  <footer className="modal-actions">{actions}</footer>
</Overlay>
```

A status notice hides when it is clicked. That is a transient card, toast or popup that reports an
outcome that has already happened ("Sent to Steve", "Not sent. No recipients are running.") and
offers no control that still needs the operator. An offer to start something new after the outcome,
such as **Relaunch** or **Start a follow-up task** on "Nova has finished", keeps the card a status
notice: the button runs its own action, and the card closes once that action is accepted. Decide this with one shared rule, from whether the surface drew a
control, never with a list of the kinds that may close. That way a new status notice closes on a
click without being opened up for it, and it stops closing only by drawing a control. Keep its words
selectable: a drag that selects text is not a click. Give the keyboard the same path through one
**Dismiss** button that Tab reaches.

The rule does not reach:

- Anything that still needs the operator: a countdown, a choice, a pending question or a held message to recall.
- A live indicator of work still in progress, such as the live voice transcript or "Muting voice…". It leaves when the work ends.
- Persistent page content, such as banners and empty states.

Voice cards are the reference implementation, in `src/web/components/VoiceCardView.tsx`, and
[the voice guide](docs/voice.md) lists which cards are status notices.

Correct:

```tsx
// The one helper that draws a control records it, so "no control drawn" needs no list of kinds.
const dismissible = outcomeSettled && !drewControl;
```

Incorrect:

```tsx
// A new notice kind stays stuck on screen until someone remembers to add it here.
const dismissible = kind === "sent" || kind === "queued";
```

Tests in `test/` use `node:test` and `node:assert/strict`. React rendering tests use
`renderToStaticMarkup`. Oxlint bans jsdom, Testing Library, Vitest, Jest, and bare
`node:assert` in `test/` and `e2e/` (`repository/test-imports`).

Browser specs under `e2e/specs/` use `@playwright/test` and run only under `npm run test:e2e`.
They drive the built dashboard served by the built daemon, so run `npm run build`
first. Tests in `test/` run under `npm test` and must pass on a fresh checkout.

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { resolveSessionRuntime } from "../src/shared/harness-capabilities.ts";

test("honors a stored Pi SDK runtime", () => {
  assert.deepEqual(resolveSessionRuntime("pi", "sdk"), {
    runtime: "sdk",
    unknown: null,
    unsupported: null,
  });
});
```

## UI changes require an end-to-end spec

Read [e2e/README.md](e2e/README.md) before writing one.

**Every new UI feature and every UI change requires a Playwright spec in `e2e/`.** There are
no exemptions. If the change is visible to a person using the dashboard, it is covered here
before it lands.

Browser specs connect a user action to a route, a server event, and the resulting DOM
update. Static rendering tests check markup, in-process HTTP tests exercise routes, and
Electron tests measure laid-out geometry.

This includes, and is not limited to:

- A new control, form, modal, or view.
- A change to what an existing control does, what it sends, or what it renders in response.
- Markup, styling, copy, and layout changes. Assert the user-visible consequence - the text
  a person reads, the control they can reach, the element that is now present or gone.
- A fix for a bug that reproduced through the UI. Write the failing spec first.

The other layers are additions to this requirement, never substitutes for it. Reach for them
alongside a spec to check an exact markup shape with `renderToStaticMarkup` or to measure
height, overflow, and clipping in Electron.

Changes with no UI surface - pure functions, reducers, selectors, formatting helpers, route
edge cases - belong in `test/`.

- **Never spend model tokens.** Use the E2E fixtures for agent binaries and SDK sessions.
  Keep both the one-shot Claude CLI and Agent SDK paths faked. Managed Pi sessions load
  the fake SDK through `MISSION_PI_SDK_MODULE`.
- **Never add `data-testid` or `getByTestId`** (Oxlint `repository/no-test-ids`). The app already labels its controls. Select by role,
  label, or placeholder so the spec exercises the names users rely on.

A spec that opens a new modal calls `expectContentClearsBorder` from
`e2e/fixtures/modal-inset.ts`. It compares the content and panel rectangles to check the inset.

## Boundaries

- Never commit secrets, tokens, credentials, local state, or operator data.
- Never commit evidence artifacts. Proof-of-work screenshots and transcripts attach to the pull request. Evidence produced for or submitted to workflow personas is also never committed: produce it in a gitignored location and attach it to the pull request. Committed documentation imagery in `docs/images/` is documentation, not evidence.
  The CI pull request policy gates new image paths outside `docs/images/` and established product asset locations.
- Never modify production, signing, release, CI, or deployment configuration unless the task explicitly requires it.
- Never let the Foreman worker touch SQLite. The daemon is the only database writer.
- Never add a second session-eviction path. Terminal and SDK sessions leave through `Registry.beginEviction`.
  Oxlint reserves `session_remove` construction and `sessions.delete` for the registry
  (`repository/registry-eviction`).
- Never infer durable cleanup from `state === "exited"`; use `session_remove`.
- Never enable Electron `asar` or move `skills/` into `dist`.
- Never hand-edit generated files. Change their source or generator and regenerate them.
- Never hand-edit `CHANGELOG.md`. The CI pull request policy requires a Release Please PR.
- Never rename or reorder persisted append-only IDs. See the change contracts before extending them.
- Never use `git reset --hard`, force-push, or remove worktrees unless the user explicitly requests it and the target is verified.
- Never add an agent name as a commit co-author. The CI pull request policy checks incoming commit trailers.
- Never use an em dash in project prose.

Treat these paths as controlled:

- `src/shared/`: wire contracts and browser-safe shared logic only. Oxlint bans `node:` imports (`no-restricted-imports`).
- `src/server/db.ts`: schema and migrations; upgrading databases must keep opening safely.
- `src/server/registry.ts`: session ownership, comparators, and eviction.
- `src/server/harness/`: harness-specific capabilities and protocol adapters.
- `src/server/terminal/`: terminal backend mechanisms only; write policy remains in `actions.ts`.
- `src/web/useEventStream.ts`: exhaustive handling for every `ServerEvent`.
- `.github/workflows/` and `electron-builder.yml`: release infrastructure, change only when in scope.
- `dist/` and generated protocol or persona files: outputs, not primary edit targets.

## Definition of done

- Relevant tests pass.
- `npm run typecheck` passes.
- `npm run lint` passes.
- `npm run konsistent` passes.
- `npm run build` and `npm run smoke` pass when build or runtime surfaces changed.
- `npm run test:e2e` passes when UI surfaces changed, with a spec covering the new behavior.
- README and linked technical docs match the implementation.
- The worktree contains no unrelated edits.
- Requested PR and CI work is complete before reporting completion - for every pull request the task opened, one per repository it changed.

In repository storage mode, plan Markdown belongs at `docs/plans/<name>/plan.md`.
In local mode, keep the complete plan bundle in Mission Control's repository-scoped local
plan store, with no checkout files. Follow the [managed-plans guide](docs/managed-plans.md)
for the pinned storage policy and managed tools. A written plan is not an implementation.

Read `.agents/memory/MEMORY.md` (this repository's agent memory) before starting work, and
any entry it links that bears on your task.

## Fork

This checkout is a fork of `teamupstart/mission-control`. What the fork changes is recorded on
GitHub, one `fork-feature` tracking issue per feature, joined to its PRs by a `fork:<slug>` label
([docs/fork/README.md](docs/fork/README.md)); upstream commits come in only through the
[upstream-sync runbook](docs/upstream-sync.md), and a fork feature goes upstream only through
the [upstream-contribution runbook](docs/upstream-contribution.md).

**Standing force-push exception.** When the upstream-contribution runbook replaces a handoff
before the work machine has published it
([section 4](docs/upstream-contribution.md#replace-a-handoff-before-it-is-published)), the
personal machine may force-push that `upstream/<slug>` port branch on `origin`, while upstream
has no branch for it yet, with a lease pinned to the port commit it replaces, without asking
each time. It is the only exception to the force-push rule under Boundaries: no other branch,
never after the upstream branch exists, and never the `upstream` remote.

A fork PR that adds or changes a feature carries the feature's `fork:<slug>` label and a
"Fork feature changes" section in its body, in the format `docs/fork/README.md` describes. It
never edits an issue body itself: the daily refresh applies the section once the PR merges. A
PR for a new feature creates the `fork:<slug>` label and the feature's tracking issue, with the
full body, when it opens.

**Standing grant, this repository only.** A session may create a `fork:<slug>` label, create
that feature's `fork-feature` tracking issue, and add `fork:*` labels to its own PR, without
asking. It grants no other write. When a session's authorization still refuses those writes,
it writes the full issue body under `### fork:<slug>` in its PR's "Fork feature changes"
section instead, and the refresh creates the label and the issue after the merge.
