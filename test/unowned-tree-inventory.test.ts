import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-unowned-inventory-");
process.env.HARNESS_HOME = home;
const { openDb, upsertTask } = await import("../src/server/db.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
const { CheckLeaseStore } = await import("../src/server/workflows/check-lease.ts");
const { InFlightTrees } = await import("../src/server/worktrees/in-flight.ts");
const { UnownedTreeInventory, UNOWNED_TREE_GRACE_MS, referencedTreePaths } = await import("../src/server/worktrees/unowned-trees.ts");
const { setWorktreesConfig } = await import("../src/server/worktrees/config.ts");
const { WorktreeClaimSchema } = await import("../src/shared/protocol.ts");
type Deps = ConstructorParameters<typeof UnownedTreeInventory>[0];
type Occupancy = import("../src/server/worktrees/occupancy.ts").WorktreeOccupancy;

after(() => rmSync(home, { recursive: true, force: true }));

// What is at stake: a folder under `worktrees/` or `check-worktrees/` that no row names is listed
// in Worktrees > Unowned trees when it holds work, and nothing is ever removed without the
// operator. Automatic worktree cleanup owns unattended removal, so an inspection deletes nothing,
// and it never lists a tree a row still owns, one being created, or anything a symlink points at.

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let fixtures = 0;

/** A state home with both inspected directories and a source repository whose `main` is on origin. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(home, `case-${fixtures++}-`)));
  const stateHome = join(root, "state");
  const worktrees = join(stateHome, "worktrees");
  const checks = join(stateHome, "check-worktrees");
  mkdirSync(worktrees, { recursive: true });
  mkdirSync(checks, { recursive: true });
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const repo = join(root, "repo");
  execFileSync("git", ["clone", "-q", origin, repo], { stdio: "ignore" });
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "test");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n.evidence/\n");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "origin", "main");
  return { root, stateHome, worktrees, checks, repo };
}

type Fixture = ReturnType<typeof fixture>;

function addWorktree(f: Fixture, path: string, branch: string): string {
  git(f.repo, "worktree", "add", "-q", "-b", branch, path);
  return path;
}

const idle = async (paths: readonly string[]) =>
  new Map<string, Occupancy>(paths.map((path) => [path, { status: "known", occupants: [] }]));

/** An inventory over the fixture, an hour in the future so every folder is past its grace. */
function inventory(f: Fixture, deps: Deps = {}) {
  return new UnownedTreeInventory({
    directories: [f.worktrees, f.checks],
    referencedPaths: () => [],
    inFlight: new InFlightTrees(),
    occupancy: idle,
    now: () => Date.now() + 2 * UNOWNED_TREE_GRACE_MS,
    ...deps,
  });
}

function branches(f: Fixture): string[] {
  return git(f.repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);
}

/** Uncommitted work in `path`, so the inventory keeps it. */
function dirty(path: string): string {
  writeFileSync(join(path, "notes.md"), "work in progress\n");
  return path;
}

test("leaves a husk and a clean unreferenced worktree on disk and unlisted, and keeps and lists a dirty one", async () => {
  const f = fixture();
  // The Sep 26 shape: a `.git` file whose gitdir is gone, and empty directories.
  const husk = join(f.worktrees, "husk");
  mkdirSync(join(husk, "src", "deep", "er"), { recursive: true });
  writeFileSync(join(husk, ".git"), `gitdir: ${join(f.repo, ".git", "worktrees", "gone")}\n`);
  const clean = addWorktree(f, join(f.worktrees, "clean"), "harness/clean");
  // Regenerable ignored files do not count as work.
  mkdirSync(join(clean, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(clean, "node_modules", "pkg", "index.js"), "x");
  mkdirSync(join(clean, "dist"));
  writeFileSync(join(clean, "dist", "out.js"), "x");
  const kept = dirty(addWorktree(f, join(f.checks, "dirty"), "harness/dirty"));

  const unowned = inventory(f);
  const result = await unowned.inspect();

  // Nothing is removed: automatic worktree cleanup owns that.
  assert.ok(existsSync(join(husk, ".git")));
  assert.ok(existsSync(join(clean, "node_modules", "pkg", "index.js")));
  assert.ok(git(f.repo, "worktree", "list").includes(clean), "the clean tree is still registered");
  assert.ok(branches(f).includes("harness/clean"));
  assert.deepEqual(result.kept.map((tree) => tree.path), [kept]);
  assert.match(result.kept[0]!.reason, /uncommitted, untracked or ignored work/);
  assert.deepEqual(unowned.kept(), [{ path: kept, reason: result.kept[0]!.reason }]);
  assert.deepEqual(unowned.unreferenced().sort(), [clean, husk, kept].sort(), "the process scan still sees every one");
  assert.ok(existsSync(join(kept, "notes.md")), "the dirty tree's work is intact");
});

test("the inventory applies the delete rule with the built-in regenerable directories only", async () => {
  const f = fixture();
  writeFileSync(join(f.repo, ".git", "info", "exclude"), "node_modules/\n.yarn/install-state.gz\n.idea/\n.env\n");
  // A claim an older build stored with a seed is read without it, so it discounts nothing.
  setWorktreesConfig({
    repositories: {
      [realpathSync(join(f.repo, ".git"))]: {
        claim: WorktreeClaimSchema.parse({ steps: [{ argv: ["yarn", "install"] }], seed: { paths: ["node_modules", ".yarn/install-state.gz"] } }),
      },
    },
  });
  const plant = (path: string, ...files: string[]) => {
    for (const file of files) {
      mkdirSync(join(path, file, ".."), { recursive: true });
      writeFileSync(join(path, file), "x");
    }
    return path;
  };
  const install = plant(addWorktree(f, join(f.worktrees, "install"), "harness/install"), "node_modules/pkg/index.js");
  const state = plant(addWorktree(f, join(f.worktrees, "state"), "harness/state"), ".yarn/install-state.gz");
  const idea = plant(addWorktree(f, join(f.worktrees, "idea"), "harness/idea"), "node_modules/pkg/index.js", ".idea/workspace.xml");
  const env = plant(addWorktree(f, join(f.checks, "env"), "harness/env"), ".env");

  const result = await inventory(f).inspect();
  assert.ok(!result.kept.some((tree) => tree.path === install), "only a regenerable directory is discounted");
  assert.ok(existsSync(join(install, "node_modules", "pkg", "index.js")));
  assert.deepEqual(result.kept.map((tree) => tree.path).sort(), [env, idea, state].sort());
  for (const tree of result.kept) assert.match(tree.reason, /ignored work/);
  assert.ok(existsSync(join(state, ".yarn", "install-state.gz")));
  assert.ok(existsSync(join(idea, ".idea", "workspace.xml")));
  assert.ok(existsSync(join(env, ".env")));
});

test("a tree with unpublished commits is kept, with its branch", async () => {
  const f = fixture();
  const path = addWorktree(f, join(f.worktrees, "unpushed"), "harness/unpushed");
  writeFileSync(join(path, "change.txt"), "x");
  git(path, "add", ".");
  git(path, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "local only");
  const result = await inventory(f).inspect();
  assert.match(result.kept[0]!.reason, /unpublished commits/);
  assert.ok(existsSync(path));
  assert.ok(branches(f).includes("harness/unpushed"));
});

test("skips an occupied tree, never touches a referenced one, and never follows a symlink out", async () => {
  const f = fixture();
  const occupied = addWorktree(f, join(f.worktrees, "occupied"), "harness/occupied");
  const unknown = addWorktree(f, join(f.worktrees, "unknown"), "harness/unknown");
  const referenced = join(f.checks, "referenced");
  mkdirSync(join(referenced, "empty"), { recursive: true });
  // A husk outside the inspected directories, reachable only through a symlink inside one.
  const outside = join(f.root, "outside-husk");
  mkdirSync(join(outside, "empty"), { recursive: true });
  symlinkSync(outside, join(f.worktrees, "link"));

  const result = await inventory(f, {
    referencedPaths: () => [referenced],
    occupancy: async (paths) => new Map<string, Occupancy>(paths.map((path) => [path,
      path === occupied
        ? { status: "known", occupants: [{ pid: 1, ppid: 0, startRaw: "", startMs: 0, command: "vim", cwd: path, knownOwner: null }] }
        : path === unknown
          ? { status: "unknown", reason: "lsof timed out" }
          : { status: "known", occupants: [] },
    ])),
  }).inspect();

  assert.deepEqual(result.kept, []);
  assert.deepEqual(
    result.skipped.map((each) => [each.path, each.reason]).sort(),
    [[occupied, "occupied"], [unknown, "lsof timed out"]],
  );
  assert.ok(existsSync(occupied) && existsSync(unknown));
  assert.ok(existsSync(join(referenced, "empty")), "a referenced husk is never touched");
  assert.ok(existsSync(join(outside, "empty")), "the symlink's target is never touched");
  assert.ok(existsSync(join(f.worktrees, "link")), "nor the symlink itself");
});

test("a folder holding any file outside git's leftovers is listed, not removed", async () => {
  const f = fixture();
  // A tree whose `.git` file was lost but whose source files remain.
  const lost = addWorktree(f, join(f.worktrees, "lost-git"), "harness/lost");
  rmSync(join(lost, ".git"));
  // A husk shape, but with one stray regular file deep inside.
  const stray = join(f.worktrees, "stray");
  mkdirSync(join(stray, "a", "b"), { recursive: true });
  writeFileSync(join(stray, "a", "b", ".env"), "TOKEN=1\n");
  // A husk shape whose only entry is a symlink, which is not git's own either.
  const linked = join(f.checks, "linked");
  mkdirSync(linked);
  symlinkSync("/etc/hosts", join(linked, "hosts"));

  const result = await inventory(f).inspect();
  assert.deepEqual(result.kept.map((tree) => tree.path).sort(), [linked, lost, stray].sort());
  for (const tree of result.kept) assert.equal(tree.reason, "folder is not a Git worktree but still holds files");
  assert.ok(existsSync(join(lost, "README.md")));
  assert.ok(existsSync(join(stray, "a", "b", ".env")));
});

test("a tree registered in flight or younger than the grace is not listed; an unregistered older one is", async () => {
  const f = fixture();
  const inFlight = new InFlightTrees();
  const registered = join(f.worktrees, "registered");
  // Registered before it exists, as a creation path does before `git worktree add`.
  inFlight.add(registered);
  dirty(addWorktree(f, registered, "harness/registered"));
  const old = dirty(addWorktree(f, join(f.checks, "old"), "harness/old"));

  const past = await inventory(f, { inFlight }).inspect();
  assert.deepEqual(past.kept.map((tree) => tree.path), [old], "an unregistered tree past the grace is listed");
  assert.deepEqual(past.skipped, [{ path: registered, reason: "being created" }]);

  const young = dirty(addWorktree(f, join(f.checks, "young"), "harness/young"));
  const now = await inventory(f, { inFlight, now: Date.now }).inspect();
  assert.deepEqual(now.kept, []);
  assert.deepEqual(now.skipped.map((each) => each.path).sort(), [old, registered, young].sort());

  inFlight.delete(registered);
  const released = await inventory(f, { inFlight }).inspect();
  assert.deepEqual(released.kept.map((tree) => tree.path).sort(), [old, registered, young].sort(), "released and past the grace, all are listed");
  assert.ok(existsSync(registered) && existsSync(young) && existsSync(old));
});

test("a kept folder stays listed while skipped, and leaves the list once it is gone", async () => {
  const f = fixture();
  const kept = addWorktree(f, join(f.worktrees, "dirty"), "harness/dirty");
  writeFileSync(join(kept, "work.txt"), "x");
  let occupied = false;
  let changes = 0;
  const unowned = inventory(f, {
    occupancy: async (paths) => new Map<string, Occupancy>(paths.map((path) => [path, {
      status: "known",
      occupants: occupied ? [{ pid: 1, ppid: 0, startRaw: "", startMs: 0, command: "sh", cwd: path, knownOwner: null }] : [],
    }])),
    changed: () => { changes += 1; },
  });
  await unowned.inspect();
  assert.deepEqual(unowned.kept().map((tree) => tree.path), [kept]);
  assert.equal(changes, 1, "a new kept tree is a change");

  occupied = true;
  await unowned.inspect();
  assert.deepEqual(unowned.kept().map((tree) => tree.path), [kept], "an occupied pass keeps it");
  assert.equal(changes, 1, "an unchanged list is not a change");

  rmSync(kept, { recursive: true });
  await unowned.inspect();
  assert.deepEqual(unowned.kept(), []);
  assert.equal(changes, 2);
});

test("a kept folder whose work is published, or that a row later references, leaves the list and stays on disk", async () => {
  const f = fixture();
  const fixed = addWorktree(f, join(f.worktrees, "fixed"), "harness/fixed");
  writeFileSync(join(fixed, "work.txt"), "x");
  const claimed = addWorktree(f, join(f.checks, "claimed"), "harness/claimed");
  writeFileSync(join(claimed, "work.txt"), "x");
  let referenced: string[] = [];
  const unowned = inventory(f, { referencedPaths: () => referenced });
  await unowned.inspect();
  assert.deepEqual(unowned.kept().map((tree) => tree.path).sort(), [claimed, fixed].sort());

  // The operator commits and pushes the work, and a row starts naming the other one.
  git(fixed, "add", ".");
  git(fixed, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "done");
  git(fixed, "push", "-q", "origin", "harness/fixed");
  referenced = [claimed];
  const result = await unowned.inspect();
  assert.deepEqual(result.kept, []);
  assert.deepEqual(unowned.kept(), []);
  assert.ok(existsSync(join(fixed, "work.txt")), "a clean tree is left for automatic worktree cleanup");
  assert.ok(existsSync(join(claimed, "work.txt")));
});

test("referenced paths are every task and task repository path and every live check lease", () => {
  const db = openDb();
  const now = Date.now();
  upsertTask(mkTask({
    id: "t1",
    repoRoot: "/repo",
    worktreePath: "/state/worktrees/t1",
    extraRepos: [{ repoRoot: "/other", worktreePath: "/state/worktrees/t1-1", branch: null, provider: "git", worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }],
  }));
  const leases = new CheckLeaseStore(db);
  for (const [attemptId, path] of [
    ["held", "/state/check-worktrees/held"],
    ["returning", "/state/check-worktrees/returning"],
    ["returned", "/state/check-worktrees/returned"],
  ]) {
    leases.insertHeld({
      attemptId: attemptId!, submissionId: "s", nodeId: attemptId!, repoRoot: "/repo",
      leasePath: path!, holderToken: "h", provider: "git", now,
    });
  }
  leases.setState("returning", "returning", now);
  leases.setState("returned", "returned", now);
  assert.deepEqual(referencedTreePaths(db).sort(), [
    "/state/check-worktrees/held",
    "/state/check-worktrees/returning",
    "/state/worktrees/t1",
    "/state/worktrees/t1-1",
  ]);
});

test("an in-flight path registered before it exists still matches once created through a symlinked parent", () => {
  const parent = tempDir("mission-in-flight-");
  try {
    const inFlight = new InFlightTrees();
    const path = join(parent, "tree");
    inFlight.add(path);
    mkdirSync(path);
    assert.ok(inFlight.has(realpathSync(path)));
    assert.ok(inFlight.has(path));
    inFlight.delete(realpathSync(path));
    assert.equal(inFlight.has(path), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// Retired with the fork's orphan tree sweep (2026-12-29 sync): its scoped prune removed the
// registrations of missing worktrees under the state home. Upstream's automatic cleanup owns that
// now, so an inspection leaves a missing tree's registration exactly where it found it.
test("an inspection never prunes the registration of a worktree whose folder is gone", async () => {
  const f = fixture();
  const gone = addWorktree(f, join(f.worktrees, "gone"), "harness/gone");
  rmSync(gone, { recursive: true, force: true });
  assert.match(git(f.repo, "worktree", "list", "--porcelain"), /prunable/);

  await inventory(f).inspect();

  const listed = git(f.repo, "worktree", "list", "--porcelain");
  assert.ok(listed.includes(`worktree ${gone}`), "the missing tree is still registered");
  assert.match(listed, /prunable/);
  assert.ok(branches(f).includes("harness/gone"));
});

// Retired with the sweep too: its `dirty-orphan-folder` and `quarantined-slot` Storage banners,
// which upstream's Inbox cleanup cards replace. A kept tree is listed in Worktrees only.
test("a kept tree raises no storage problem, and the retired banner kinds are gone", async () => {
  const { STORAGE_PROBLEM_KINDS, StorageProblemSchema } = await import("../src/shared/storage-health.ts");
  for (const retired of ["dirty-orphan-folder", "quarantined-slot"]) {
    assert.ok(!(STORAGE_PROBLEM_KINDS as readonly string[]).includes(retired), retired);
  }
  assert.equal(StorageProblemSchema.safeParse({
    id: "dirty-orphan-folder:/x:1", kind: "dirty-orphan-folder", severity: "warning", bannered: true,
    message: "kept", subject: "/x", link: { target: "unowned-tree", path: "/x" },
  }).success, false);
  const f = fixture();
  const kept = dirty(addWorktree(f, join(f.worktrees, "kept"), "harness/kept"));
  const result = await inventory(f).inspect();
  assert.deepEqual(result.kept.map((tree) => tree.path), [kept]);
  assert.ok(!("problems" in result), "an inspection reports no storage problems");
});
