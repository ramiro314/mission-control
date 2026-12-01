import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { cp, lstat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { WorktreeClaimSchema, WorktreesConfigPatchSchema, type WorktreeClaim } from "../src/shared/protocol.ts";
import { openDb } from "../src/server/db.ts";
import {
  WorktreeManager,
  type WorktreeAcquireResult,
  type WorktreeManagerDeps,
} from "../src/server/worktrees/manager.ts";
import { buildClaimEnvironment, claimFingerprint, readTreeBlobs } from "../src/server/worktrees/claim.ts";
import { nativeWorktreeOwnerReferenced } from "../src/server/worktrees/owners.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import { LegacyTreehouseService } from "../src/server/worktrees/legacy-treehouse.ts";
import { CheckLeaseManager } from "../src/server/workflows/check-lease.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import {
  copyOnWriteArgv,
  copyOnWriteClone,
  expandSeedPaths,
  placeSeed,
  removeLeftoverStaging,
  seedStagingRoot,
  stageSeed,
  wipeSeedPaths,
  type CloneRequest,
  type CloneResult,
  type CloneTree,
} from "../src/server/worktrees/seed.ts";
import { WORKTREE_POOL_MARKER } from "../src/server/worktrees/marker.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import { cachedGitTree, gitIn, originAndCloneAt } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Seeding through the real manager, real Git and real files. Only the clone itself is faked:
// the test copies a tree where production asks `cp` for copy-on-write, so the suite behaves the
// same on a disk that can clone and on one that cannot. The fake that refuses reflink is a real
// `cp`-shaped executable driven through the production clone.

const db = openDb();
const ROOT_SKIP = process.getuid?.() === 0 ? "root bypasses directory permissions" : false;

afterEach(() => {
  db.exec(
    "DELETE FROM worktree_slots; DELETE FROM worktree_pools; " +
      "DELETE FROM app_config WHERE key = 'worktrees';",
  );
});

function emptyOccupancy(paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> {
  return Promise.resolve(new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])));
}

/**
 * The claim's one step: install `deps/marker` naming the slot it ran in, unless a seed already
 * put one there, and count every run in `logs/runs`. `deps/cache` and `deps/x.tmp` are what the
 * seed's exclusions must keep out of a clone.
 */
const INSTALL = [
  process.execPath,
  "-e",
  `const fs=require("fs");fs.mkdirSync("deps/cache",{recursive:true});fs.mkdirSync("logs",{recursive:true});` +
    `if(!fs.existsSync("deps/marker"))fs.writeFileSync("deps/marker",process.cwd());` +
    `fs.writeFileSync("deps/cache/blob","cache");fs.writeFileSync("deps/x.tmp","tmp");` +
    `fs.mkdirSync("more",{recursive:true});fs.writeFileSync("more/marker",process.cwd());` +
    `fs.appendFileSync("logs/runs","run\\n");`,
];

function claimWith(seed: WorktreeClaim["seed"] | null): WorktreeClaim {
  return WorktreeClaimSchema.parse({
    steps: [{ argv: INSTALL }],
    fingerprintPaths: ["lock.txt"],
    ...(seed ? { seed } : {}),
  });
}

const SEED = { paths: ["deps", "more"], exclude: ["deps/cache", "**/*.tmp"] };

/** A repository whose `deps/`, `more/` and `logs/` are ignored, with a tracked `tracked/`. */
function repository(prefix: string): { origin: string; clone: string; sha: string } {
  return cachedGitTree("seed-repository", tempDir(prefix), (root) => {
    const { origin, clone } = originAndCloneAt(root);
    writeFileSync(join(origin, ".gitignore"), "deps/\nmore/\nlogs/\n");
    writeFileSync(join(origin, "lock.txt"), "v1\n");
    mkdirSync(join(origin, "tracked"));
    writeFileSync(join(origin, "tracked", "file"), "tracked\n");
    gitIn(origin, "add", "-A");
    gitIn(origin, "commit", "-qm", "lockfile");
    gitIn(clone, "fetch", "-q", "origin");
    gitIn(clone, "reset", "-q", "--hard", "origin/main");
    return { origin, clone, sha: gitIn(clone, "rev-parse", "HEAD") };
  });
}

function advance(fixture: { origin: string; clone: string }, file: string, content: string): string {
  writeFileSync(join(fixture.origin, file), content);
  gitIn(fixture.origin, "add", "-A");
  gitIn(fixture.origin, "commit", "-qm", `change ${file}`);
  gitIn(fixture.clone, "fetch", "-q", "origin");
  return gitIn(fixture.clone, "rev-parse", "origin/main");
}

/** A clone that copies the tree and records each source, as copy-on-write would place it. */
function recordingClone(sources: string[]): CloneTree {
  return async (request) => {
    sources.push(request.source);
    await cp(request.source, request.destination, { recursive: true, verbatimSymlinks: true });
    return { outcome: "cloned" };
  };
}

function manager(claim: WorktreeClaim | null, deps: Partial<WorktreeManagerDeps> = {}, maxSlots = 3): WorktreeManager {
  return new WorktreeManager(db, {
    occupancy: emptyOccupancy,
    resolvePolicy: () => ({ enabled: true, maxSlots, setupArgv: null, claim }),
    claimEnvironment: async (names) =>
      buildClaimEnvironment({ names, daemonEnv: process.env, daemonToken: "seed-daemon-token", loginShell: {} }),
    ...deps,
  });
}

function acquire(m: WorktreeManager, clone: string, sha: string, key: string) {
  return m.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key }, runClaim: true });
}

function leased(result: WorktreeAcquireResult): Extract<WorktreeAcquireResult, { outcome: "acquired" }> {
  assert.equal(result.outcome, "acquired", JSON.stringify(result));
  return result as Extract<WorktreeAcquireResult, { outcome: "acquired" }>;
}

async function waitFor(predicate: () => boolean, label: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function runCount(path: string): number {
  const file = join(path, "logs", "runs");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
}

function slotAt(m: WorktreeManager, ordinal: number) {
  const slot = m.store.slots().find((candidate) => candidate.ordinal === ordinal);
  assert.ok(slot, `slot ${ordinal} exists`);
  return slot;
}

/**
 * `count` slots, each claimed for real at `sha` and returned to the pool, so every one is an
 * idle sibling with a current fingerprint. Leased together, so each lease makes a new slot.
 */
async function warmPool(m: WorktreeManager, clone: string, sha: string, count: number, prefix: string): Promise<void> {
  const held = [];
  for (let index = 0; index < count; index += 1) {
    held.push(leased(await acquire(m, clone, sha, `${prefix}:${index}`)));
  }
  for (const lease of held) assert.equal((await m.release(lease.lease)).outcome, "released");
  for (let ordinal = 1; ordinal <= count; ordinal += 1) assert.equal(slotAt(m, ordinal).depsState, "current");
}

/** Make a slot cold, the way a failed claim leaves it: no fingerprint to trust. */
function makeCold(slotId: string, state: "failed" | null = "failed"): void {
  db.prepare("UPDATE worktree_slots SET deps_state = ?, deps_fingerprint = NULL, deps_fingerprint_sha = NULL WHERE id = ?")
    .run(state, slotId);
}

function setDeps(slotId: string, fingerprint: string, claimedAt: number): void {
  db.prepare("UPDATE worktree_slots SET deps_state = 'current', deps_fingerprint = ?, deps_claimed_at = ? WHERE id = ?")
    .run(fingerprint, claimedAt, slotId);
}

async function fingerprintAt(clone: string, claim: WorktreeClaim, sha: string): Promise<string> {
  const blobs = await readTreeBlobs(clone, sha);
  assert.ok(blobs.ok);
  return claimFingerprint(claim, blobs.value)!;
}

// ---- settings ----

test("the claim's seed is strict, bounded, and refuses ** in a seed path but not in an exclusion", () => {
  const parsed = WorktreeClaimSchema.parse({
    steps: [{ argv: ["yarn", "install"] }],
    seed: { paths: ["node_modules", "apps/*/node_modules", ".yarn/install-state.gz"] },
  });
  assert.deepEqual(parsed.seed, {
    paths: ["node_modules", "apps/*/node_modules", ".yarn/install-state.gz"],
    exclude: [],
  });
  assert.deepEqual(
    WorktreeClaimSchema.parse({ steps: [{ argv: ["x"] }], seed: { paths: ["a"], exclude: ["**/node_modules/.cache"] } }).seed?.exclude,
    ["**/node_modules/.cache"],
  );
  for (const seed of [
    { paths: [] },
    { paths: ["**/node_modules"] },
    { paths: ["apps/**"] },
    { paths: ["/abs"] },
    { paths: ["../up"] },
    { paths: ["a//b"] },
    { paths: ["a\\b"] },
    { paths: ["a"], exclude: ["/abs"] },
    { paths: ["a"], extra: true },
    { paths: Array.from({ length: 65 }, (_, index) => `p${index}`) },
    { paths: ["a"], exclude: Array.from({ length: 65 }, (_, index) => `e${index}`) },
    // The checkout's Git administrative path, in any letter case and at any depth.
    { paths: [".git"] },
    { paths: [".Git"] },
    { paths: ["apps/web/.GIT"] },
  ]) {
    assert.throws(() => WorktreeClaimSchema.parse({ steps: [{ argv: ["x"] }], seed }), JSON.stringify(seed).slice(0, 60));
  }
  // Exactly the documented maximum is accepted on each list, one past it (above) is refused.
  const atMost = WorktreeClaimSchema.parse({
    steps: [{ argv: ["x"] }],
    seed: {
      paths: Array.from({ length: 64 }, (_, index) => `p${index}`),
      exclude: Array.from({ length: 64 }, (_, index) => `e${index}`),
    },
  });
  assert.equal(atMost.seed?.paths.length, 64);
  assert.equal(atMost.seed?.exclude.length, 64);
  // The patch route takes the seed with the rest of the claim, and backups carry it with no new domain.
  assert.equal(
    WorktreesConfigPatchSchema.safeParse({
      repositories: { "/repo/.git": { claim: { steps: [{ argv: ["x"] }], seed: { paths: ["node_modules"] } } } },
    }).success,
    true,
  );
});

test("a seed is not a fingerprint input", () => {
  const plain = claimWith(null);
  const seeded = claimWith(SEED);
  const blobs = [{ path: "lock.txt", object: "a".repeat(40) }];
  assert.equal(claimFingerprint(plain, blobs), claimFingerprint(seeded, blobs));
});

// ---- the pieces ----

test("seed globs expand level by level, keep the outermost match, and never name .git", async () => {
  const root = tempDir("mission-seed-expand-");
  for (const directory of ["node_modules/a", "apps/web/node_modules", "apps/api/node_modules", "apps/.hidden/node_modules", ".git/x", "packages/p"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  mkdirSync(join(root, ".yarn"));
  writeFileSync(join(root, ".yarn", "install-state.gz"), "state");
  const entries = await expandSeedPaths(root, [
    "node_modules",
    "node_modules/a",
    "apps/*/node_modules",
    "packages/*/node_modules",
    ".yarn/install-state.gz",
    ".git",
  ]);
  assert.deepEqual(entries, [
    { path: ".yarn/install-state.gz", directory: false },
    { path: "apps/api/node_modules", directory: true },
    { path: "apps/web/node_modules", directory: true },
    { path: "node_modules", directory: true },
  ]);
});

test("expansion never yields .git, whatever its letter case or however it is matched", async () => {
  const root = tempDir("mission-seed-dotgit-");
  mkdirSync(join(root, ".git", "objects"), { recursive: true });
  mkdirSync(join(root, ".github"));
  mkdirSync(join(root, "apps", "web", ".git"), { recursive: true });
  // Expansion is also handed globs the schema refuses, because an older or hand-edited setting
  // never went through it. On a case-insensitive disk `.Git` names the real `.git`; the name
  // is refused before the disk is asked, so this holds on every platform.
  const entries = await expandSeedPaths(root, [".Git", ".GIT/objects", ".g*", ".[gG][iI][tT]", "apps/*/.git", "apps/web/.Git"]);
  assert.deepEqual(entries, [{ path: ".github", directory: true }]);
});

/** A source with `deps/{keep,x.tmp}` beside a target clone that ignores `deps/`. */
function stagingFixture(prefix: string) {
  const { clone } = repository(prefix);
  const source = tempDir(`${prefix}source-`);
  mkdirSync(join(source, "deps"));
  writeFileSync(join(source, "deps", "keep"), "keep");
  writeFileSync(join(source, "deps", "x.tmp"), "excluded");
  const staging = tempDir(`${prefix}staging-`);
  return { source, target: clone, staging };
}

test("an exclusion walk that cannot read a directory abandons the seed instead of passing it", { skip: ROOT_SKIP }, async () => {
  const { source, target, staging } = stagingFixture("mission-seed-exclude-unreadable-");
  let locked = "";
  const result = await stageSeed({
    sourceRoot: source,
    targetRoot: target,
    seed: { paths: ["deps"], exclude: ["**/*.tmp"] },
    stagingDirectory: staging,
    // The clone succeeds, but a directory inside it cannot be listed, so the walk cannot tell
    // what excluded content it holds.
    clone: async (request) => {
      await cp(request.source, request.destination, { recursive: true });
      locked = join(request.destination, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      return { outcome: "cloned" };
    },
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    now: Date.now,
  });
  chmodSync(locked, 0o700);
  assert.equal(result.kind, "abandoned");
  assert.match(result.kind === "abandoned" ? result.reason : "", /staging failed: .*(EACCES|permission denied)/i);
});

test("a staged root whose lookup fails before the exclusion walk abandons the seed, never places it", async () => {
  const { source, target, staging } = stagingFixture("mission-seed-exclude-root-lookup-");
  const looked: string[] = [];
  let failed = false;
  const result = await stageSeed({
    sourceRoot: source,
    targetRoot: target,
    seed: { paths: ["deps"], exclude: ["**/*.tmp"] },
    stagingDirectory: staging,
    clone: async (request) => {
      await cp(request.source, request.destination, { recursive: true });
      return { outcome: "cloned" };
    },
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    now: Date.now,
    // The staged root's first lookup fails the way a disk can, transiently; every later
    // lookup of it succeeds. Skipping the walk on that failure would place `deps/x.tmp`, which
    // the operator excluded, in a seed the next lookup then finds whole.
    lstat: async (path) => {
      looked.push(path);
      if (!failed && path.endsWith(join("0", "deps"))) {
        failed = true;
        throw Object.assign(new Error(`EIO: i/o error, lstat '${path}'`), { code: "EIO" });
      }
      return lstat(path);
    },
  });
  assert.ok(failed, "the staged root was looked up through the injected seam");
  assert.equal(result.kind, "abandoned");
  assert.match(result.kind === "abandoned" ? result.reason : "", /staging failed: EIO/);
});

test("a Stop or the deadline landing during exclusion work ends the seed, not the next clone", async () => {
  for (const ending of ["stopped", "timedOut"] as const) {
    const { source, target, staging } = stagingFixture(`mission-seed-exclude-${ending}-`);
    const control = new AbortController();
    let offset = 0;
    const result = await stageSeed({
      sourceRoot: source,
      targetRoot: target,
      seed: { paths: ["deps"], exclude: ["**/*.tmp"] },
      stagingDirectory: staging,
      // The only path's clone finishes just as the Stop or the deadline lands, so only the
      // exclusion work that follows it can notice.
      clone: async (request) => {
        await cp(request.source, request.destination, { recursive: true });
        if (ending === "stopped") control.abort("stopped");
        else offset += 11 * 60_000;
        return { outcome: "cloned" };
      },
      signal: control.signal,
      deadline: Date.now() + 10 * 60_000,
      now: () => Date.now() + offset,
    });
    assert.deepEqual(result, { kind: ending }, `a seed ${ending} after its last clone is never staged`);
  }
});

test("expansion fails closed when it cannot inspect the tree, and only real absence is no match", { skip: ROOT_SKIP }, async () => {
  const root = tempDir("mission-seed-expand-unreadable-");
  mkdirSync(join(root, "pkgs", "a", "node_modules"), { recursive: true });
  mkdirSync(join(root, "locked"));
  writeFileSync(join(root, "locked", "x"), "x");
  writeFileSync(join(root, "plain-file"), "not a directory");
  // Genuinely absent, or under a file rather than a directory: simply no match.
  assert.deepEqual(await expandSeedPaths(root, ["absent/*/node_modules", "plain-file/x", "absent"]), []);
  chmodSync(join(root, "pkgs"), 0o000); // cannot be listed
  chmodSync(join(root, "locked"), 0o600); // can be listed, but nothing inside can be looked up
  try {
    await assert.rejects(expandSeedPaths(root, ["pkgs/*/node_modules"]), /EACCES|permission denied/i);
    await assert.rejects(expandSeedPaths(root, ["locked/x"]), /EACCES|permission denied/i);
  } finally {
    chmodSync(join(root, "pkgs"), 0o700);
    chmodSync(join(root, "locked"), 0o700);
  }
});

test("a source branch that cannot be read abandons the seed before any clone", { skip: ROOT_SKIP }, async () => {
  const { source, target, staging } = stagingFixture("mission-seed-source-unreadable-");
  mkdirSync(join(source, "pkgs", "a", "node_modules"), { recursive: true });
  chmodSync(join(source, "pkgs"), 0o000);
  let cloned = 0;
  let result;
  try {
    result = await stageSeed({
      sourceRoot: source,
      targetRoot: target,
      seed: { paths: ["deps", "pkgs/*/node_modules"], exclude: [] },
      stagingDirectory: staging,
      clone: async () => {
        cloned += 1;
        return { outcome: "cloned" };
      },
      signal: new AbortController().signal,
      deadline: Date.now() + 60_000,
      now: Date.now,
    });
  } finally {
    chmodSync(join(source, "pkgs"), 0o700);
  }
  // Not a seed of `deps` alone that the target could inherit a fingerprint from.
  assert.equal(result.kind, "abandoned");
  assert.match(result.kind === "abandoned" ? result.reason : "", /staging failed: .*(EACCES|permission denied)/i);
  assert.equal(cloned, 0);
});

test("a Stop before preparation clones nothing", async () => {
  const { source, target, staging } = stagingFixture("mission-seed-prepare-stopped-");
  const control = new AbortController();
  control.abort("stopped");
  let cloned = 0;
  const result = await stageSeed({
    sourceRoot: source,
    targetRoot: target,
    seed: { paths: ["deps"], exclude: [] },
    stagingDirectory: staging,
    clone: async () => {
      cloned += 1;
      return { outcome: "cloned" };
    },
    signal: control.signal,
    deadline: Date.now() + 60_000,
    now: Date.now,
  });
  assert.deepEqual(result, { kind: "stopped" });
  assert.equal(cloned, 0);
});

test("copy-on-write is the only copy: the argv clones or refuses, and a refusal is never a byte copy", async () => {
  assert.deepEqual(copyOnWriteArgv("darwin", "/s", "/d"), ["-c", "-R", "/s", "/d"]);
  assert.deepEqual(copyOnWriteArgv("linux", "/s", "/d"), ["-R", "--reflink=always", "/s", "/d"]);
  assert.equal(copyOnWriteArgv("win32", "/s", "/d"), null);

  // A `cp` that, like GNU cp on ext4, refuses --reflink=always rather than falling back.
  const bin = tempDir("mission-seed-fake-cp-");
  const fakeCp = join(bin, "cp");
  writeFileSync(
    fakeCp,
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = "--reflink=always" ] && { echo "cp: failed to clone: Operation not supported" >&2; exit 1; }; done\nexit 0\n`,
  );
  chmodSync(fakeCp, 0o755);
  const source = tempDir("mission-seed-source-");
  writeFileSync(join(source, "file"), "data");
  const destination = join(tempDir("mission-seed-dest-"), "copy");
  const refused = await copyOnWriteClone({ platform: "linux", cp: fakeCp })({
    source,
    destination,
    signal: new AbortController().signal,
    timeoutMs: 10_000,
  });
  assert.equal(refused.outcome, "failed");
  assert.match(refused.outcome === "failed" ? refused.reason : "", /Operation not supported/);
  assert.equal(existsSync(destination), false, "nothing was copied byte by byte instead");
  const unsupported = await copyOnWriteClone({ platform: "win32" })({
    source,
    destination,
    signal: new AbortController().signal,
    timeoutMs: 10_000,
  });
  assert.equal(unsupported.outcome, "failed");
});

/** A `cp`-shaped fake that records its argv to `log` and creates its destination. */
function recordingCp(prefix: string): { cp: string; log: string } {
  const bin = tempDir(prefix);
  const cp = join(bin, "cp");
  const log = join(bin, "argv");
  writeFileSync(cp, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${log}"\nfor last; do :; done\nmkdir -p "$last"\n`);
  chmodSync(cp, 0o755);
  return { cp, log };
}

/** A clonefile refusal shaped like the addon's: an Error carrying the positive errno. */
function refusal(code: "ENOTSUP" | "EXDEV"): Error {
  return Object.assign(new Error(`clonefile failed: ${code}`), { errno: osConstants.errno[code] });
}

function cloneRequest(source: string, destination: string, overrides: Partial<CloneRequest> = {}): CloneRequest {
  return { source, destination, signal: new AbortController().signal, timeoutMs: 10_000, ...overrides };
}

test("on macOS a seed path is one native clone, and a refusal is never retried as cp or a byte copy", async () => {
  const fake = recordingCp("mission-seed-native-cp-");
  const source = tempDir("mission-seed-native-source-");
  const destination = join(tempDir("mission-seed-native-dest-"), "copy");
  const calls: Array<[string, string]> = [];
  let answer: () => Promise<void> = async () => {};
  const clone = copyOnWriteClone({
    platform: "darwin",
    cp: fake.cp,
    loadNativeClone: () => ({
      clone: (from, to) => {
        calls.push([from, to]);
        return answer();
      },
    }),
  });

  assert.deepEqual(await clone(cloneRequest(source, destination)), { outcome: "cloned" });
  assert.deepEqual(calls, [[source, destination]], "one call for the whole path");

  for (const code of ["ENOTSUP", "EXDEV"] as const) {
    answer = () => Promise.reject(refusal(code));
    const refused = await clone(cloneRequest(source, destination));
    assert.equal(refused.outcome, "failed");
    assert.match(refused.outcome === "failed" ? refused.reason : "", new RegExp(`clonefile ${code} refused`));
  }
  answer = () => {
    throw new TypeError("clone paths must be non-empty strings without NUL");
  };
  const thrown = await clone(cloneRequest(source, destination));
  assert.equal(thrown.outcome, "failed");
  assert.equal(existsSync(fake.log), false, "cp never ran: a refusal is no seed, not a cp fallback");
  assert.equal(existsSync(destination), false, "nothing was copied byte by byte instead");
});

test("a Stop or the deadline during a native clone is answered only once the uninterruptible call returns", async () => {
  const source = tempDir("mission-seed-native-stop-");
  const destination = join(tempDir("mission-seed-native-stop-dest-"), "copy");
  let open!: () => void;
  let calls = 0;
  const clone = copyOnWriteClone({
    platform: "darwin",
    loadNativeClone: () => ({
      clone: () => {
        calls += 1;
        return new Promise<void>((resolve) => {
          open = resolve;
        });
      },
    }),
  });
  const settled = (work: Promise<CloneResult>) => {
    let done = false;
    void work.then(() => {
      done = true;
    });
    return () => done;
  };

  const control = new AbortController();
  const stopping = clone(cloneRequest(source, destination, { signal: control.signal }));
  control.abort("stopped");
  const stopped = settled(stopping);
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(stopped(), false, "the Stop waits while the call may still be writing into staging");
  } finally {
    open();
  }
  assert.deepEqual(await stopping, { outcome: "stopped" });

  const late = clone(cloneRequest(source, destination, { timeoutMs: 10 }));
  const timedOut = settled(late);
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(timedOut(), false, "the deadline waits the same way");
  } finally {
    open();
  }
  assert.deepEqual(await late, { outcome: "timedOut" });

  const aborted = new AbortController();
  aborted.abort("stopped");
  assert.deepEqual(await clone(cloneRequest(source, destination, { signal: aborted.signal })), { outcome: "stopped" });
  assert.deepEqual(await clone(cloneRequest(source, destination, { timeoutMs: 0 })), { outcome: "timedOut" });
  assert.equal(calls, 2, "a clone that is already stopped or out of time never starts");
});

test("on macOS without the native clone, a seed falls back to cp -c -R, and the addon is tried once", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const fake = recordingCp("mission-seed-fallback-cp-");
  const source = tempDir("mission-seed-fallback-source-");
  const holder = tempDir("mission-seed-fallback-dest-");
  let loads = 0;
  const clone = copyOnWriteClone({
    platform: "darwin",
    cp: fake.cp,
    loadNativeClone: () => {
      loads += 1;
      throw new Error("Cannot find module dist/native/clone-tree.node");
    },
  });
  assert.equal(loads, 0, "nothing is loaded before the first clone");
  assert.deepEqual(await clone(cloneRequest(source, join(holder, "a"))), { outcome: "cloned" });
  assert.deepEqual(await clone(cloneRequest(source, join(holder, "b"))), { outcome: "cloned" });
  assert.equal(loads, 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /native tree clone unavailable, seeding with cp -c -R: Cannot find module/);
  assert.deepEqual(readFileSync(fake.log, "utf8").trim().split("\n"), [
    "-c", "-R", source, join(holder, "a"),
    "-c", "-R", source, join(holder, "b"),
  ]);
});

test("the interrupted wipe removes only paths Git confirms are ignored, and refuses anything else whole", async () => {
  const { clone } = repository("mission-seed-wipe-");
  mkdirSync(join(clone, "deps"), { recursive: true });
  writeFileSync(join(clone, "deps", "half"), "half-renamed");
  // Ignored and untracked: removed.
  const removed = await wipeSeedPaths(clone, { paths: ["deps", "absent"], exclude: [] });
  assert.deepEqual(removed, { ok: true, removed: ["deps"] });
  assert.equal(existsSync(join(clone, "deps")), false);

  // A tracked match refuses, and nothing at all is removed, the ignored path included.
  mkdirSync(join(clone, "deps"));
  writeFileSync(join(clone, "deps", "half"), "half-renamed");
  const tracked = await wipeSeedPaths(clone, { paths: ["deps", "tracked"], exclude: [] });
  assert.equal(tracked.ok, false);
  assert.match("reason" in tracked ? tracked.reason : "", /tracked holds tracked files/);
  assert.equal(existsSync(join(clone, "deps", "half")), true);
  assert.equal(existsSync(join(clone, "tracked", "file")), true);

  // An untracked path Git does not ignore refuses the same way.
  mkdirSync(join(clone, "loose"));
  writeFileSync(join(clone, "loose", "work"), "somebody's work");
  const loose = await wipeSeedPaths(clone, { paths: ["deps", "loose"], exclude: [] });
  assert.equal(loose.ok, false);
  assert.match("reason" in loose ? loose.reason : "", /loose is not ignored by Git/);
  assert.equal(existsSync(join(clone, "loose", "work")), true);
  assert.equal(existsSync(join(clone, "deps", "half")), true);
});

test("leftover staging is removed unless a live seed owns it", async () => {
  const pool = tempDir("mission-seed-staging-");
  for (const name of ["dead", "live"]) mkdirSync(join(seedStagingRoot(pool), name, "0"), { recursive: true });
  assert.deepEqual(await removeLeftoverStaging(pool, new Set(["live"])), ["dead"]);
  assert.deepEqual(readdirSync(seedStagingRoot(pool)), ["live"]);
});

// ---- seeding in a claim ----

test("a cold slot seeds from an exact-match sibling before the most recently claimed one, and skips its steps", async () => {
  const fixture = repository("mission-seed-order-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) });
  await warmPool(m, fixture.clone, fixture.sha, 3, "order");
  assert.equal(sources.length, 0, "a claim with no idle sibling seeds nothing: every slot installed itself");
  const exactFingerprint = slotAt(m, 3).depsFingerprint!;
  // Slot 2 was claimed most recently, but at other inputs; slot 3 matches this commit exactly.
  setDeps(slotAt(m, 2).id, "f".repeat(64), Date.now() + 60_000);
  setDeps(slotAt(m, 3).id, exactFingerprint, 1);
  makeCold(slotAt(m, 1).id);
  const runsBefore = runCount(slotAt(m, 1).path);

  const seeded = leased(await acquire(m, fixture.clone, fixture.sha, "order:seeded"));
  assert.equal(seeded.lease.path, slotAt(m, 1).path, "acquisition takes the lowest available slot");
  assert.equal(seeded.claimWarning, undefined);
  assert.deepEqual(sources, [join(slotAt(m, 3).path, "deps"), join(slotAt(m, 3).path, "more")]);
  for (const source of sources) assert.ok(source.startsWith(m.store.pools()[0]!.poolPath), "only slots are sources");
  const target = slotAt(m, 1);
  assert.equal(target.depsState, "current");
  assert.equal(target.depsFingerprint, exactFingerprint, "the target inherits the source's fingerprint");
  assert.equal(target.depsFingerprintSha, fixture.sha);
  assert.equal(runCount(target.path), runsBefore, "the inherited fingerprint matched, so no step ran");
  assert.equal(readFileSync(join(target.path, "deps", "marker"), "utf8"), slotAt(m, 3).path);
  // Exclusions were removed from the clone before it was placed.
  assert.equal(existsSync(join(target.path, "deps", "cache")), false);
  assert.equal(existsSync(join(target.path, "deps", "x.tmp")), false);
  // The source went back to the pool through the ordinary release, its fingerprint untouched.
  const source = slotAt(m, 3);
  assert.equal(source.state, "available");
  assert.equal(source.lastReleasedOwnerKind, "warm");
  assert.equal(source.depsFingerprint, exactFingerprint);
  assert.deepEqual(readdirSync(seedStagingRoot(m.store.pools()[0]!.poolPath)), [], "staging is gone");
  assert.equal(gitIn(target.path, "status", "--porcelain"), "", "the seed changed nothing the final proof sees");
  await m.release(seeded.lease);

  // With no exact match, the most recently claimed idle sibling is the source, and the steps
  // then run on top of the seeded tree because its fingerprint is not this commit's.
  sources.length = 0;
  makeCold(slotAt(m, 1).id);
  setDeps(slotAt(m, 3).id, "e".repeat(64), 1);
  const fallback = leased(await acquire(m, fixture.clone, fixture.sha, "order:recent"));
  assert.equal(fallback.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, [join(slotAt(m, 2).path, "deps"), join(slotAt(m, 2).path, "more")]);
  assert.equal(slotAt(m, 1).depsState, "current");
  assert.equal(slotAt(m, 1).depsFingerprint, exactFingerprint, "the steps recorded this commit's own fingerprint");
  assert.equal(runCount(slotAt(m, 1).path), runsBefore + 1);
  await m.release(fallback.lease);
});

test("a stale slot seeds only from a sibling that matches its commit exactly", async () => {
  const fixture = repository("mission-seed-stale-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "stale");
  const next = advance(fixture, "lock.txt", "v2\n");
  const nextFingerprint = await fingerprintAt(fixture.clone, claim, next);

  // Both slots hold the old commit's fingerprint, so no sibling matches the new one: slot 1
  // claims in place, which keeps a small lockfile change an incremental install.
  const before = runCount(slotAt(m, 1).path);
  const inPlace = leased(await acquire(m, fixture.clone, next, "stale:in-place"));
  assert.equal(inPlace.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, []);
  assert.equal(runCount(inPlace.lease.path), before + 1);
  assert.equal(slotAt(m, 1).depsFingerprint, nextFingerprint);
  await m.release(inPlace.lease);

  // Now slot 1 is stale and slot 2 matches the new commit exactly: slot 1 seeds from slot 2
  // and inherits its fingerprint, so the steps are skipped.
  setDeps(slotAt(m, 1).id, "c".repeat(64), 1);
  setDeps(slotAt(m, 2).id, nextFingerprint, 1);
  const runs = runCount(slotAt(m, 1).path);
  const seeded = leased(await acquire(m, fixture.clone, next, "stale:seeded"));
  assert.equal(seeded.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, [join(slotAt(m, 2).path, "deps"), join(slotAt(m, 2).path, "more")]);
  assert.equal(slotAt(m, 1).depsFingerprint, nextFingerprint);
  assert.equal(runCount(seeded.lease.path), runs, "no step ran");
  await m.release(seeded.lease);
});

test("with no idle sibling, or where the disk cannot clone, there is no seed and the steps run", async () => {
  const fixture = repository("mission-seed-none-");
  const claim = claimWith(SEED);
  const bin = tempDir("mission-seed-fake-cp-");
  const fakeCp = join(bin, "cp");
  writeFileSync(fakeCp, `#!/bin/sh\necho "cp: failed to clone: Operation not supported" >&2\nexit 1\n`);
  chmodSync(fakeCp, 0o755);
  const m = manager(claim, { cloneTree: copyOnWriteClone({ platform: "linux", cp: fakeCp }) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "none");
  makeCold(slotAt(m, 1).id);
  rmrf(join(slotAt(m, 1).path, "deps"));
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "none:refused"));
  assert.equal(result.claimWarning, undefined, "an abandoned seed is not a failed claim");
  assert.equal(runCount(slotAt(m, 1).path), before + 1, "the steps ran instead");
  assert.equal(readFileSync(join(slotAt(m, 1).path, "deps", "marker"), "utf8"), slotAt(m, 1).path, "nothing came from the sibling");
  assert.equal(slotAt(m, 2).state, "available", "the source went back to the pool");
  assert.deepEqual(readdirSync(seedStagingRoot(m.store.pools()[0]!.poolPath)), []);
  await m.release(result.lease);
});

test("on macOS a native clone refusal is no seed: the steps run, cp never runs, and staging is removed", async () => {
  const fixture = repository("mission-seed-native-refused-");
  const fake = recordingCp("mission-seed-native-refused-cp-");
  const tried: string[] = [];
  const cloneTree = copyOnWriteClone({
    platform: "darwin",
    cp: fake.cp,
    loadNativeClone: () => ({
      clone: async (source) => {
        tried.push(source);
        throw refusal("EXDEV");
      },
    }),
  });
  const m = manager(claimWith(SEED), { cloneTree }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "native-refused");
  makeCold(slotAt(m, 1).id);
  rmrf(join(slotAt(m, 1).path, "deps"));
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "native-refused:target"));
  assert.equal(tried.length, 1, "the first refusal abandons the seed");
  assert.equal(result.claimWarning, undefined, "an abandoned seed is not a failed claim");
  assert.equal(runCount(slotAt(m, 1).path), before + 1, "the steps ran instead");
  assert.equal(readFileSync(join(slotAt(m, 1).path, "deps", "marker"), "utf8"), slotAt(m, 1).path);
  assert.equal(existsSync(fake.log), false, "no cp, and so no byte copy, after the refusal");
  assert.deepEqual(readdirSync(seedStagingRoot(m.store.pools()[0]!.poolPath)), []);
  await m.release(result.lease);
});

test("a Stop during a native clone keeps staging until the call returns, then records interrupted", async () => {
  const fixture = repository("mission-seed-native-stop-");
  let open!: () => void;
  let cloning = false;
  const cloneTree = copyOnWriteClone({
    platform: "darwin",
    loadNativeClone: () => ({
      // Like clonefile, it writes the whole tree and returns, whatever happened meanwhile.
      clone: async (source, destination) => {
        cloning = true;
        await new Promise<void>((resolve) => {
          open = resolve;
        });
        await cp(source, destination, { recursive: true, verbatimSymlinks: true });
      },
    }),
  });
  const m = manager(claimWith(SEED), { cloneTree }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "native-stop");
  makeCold(slotAt(m, 1).id);
  const pending = acquire(m, fixture.clone, fixture.sha, "native-stop:target");
  await waitFor(() => cloning, "the native clone to start");
  const running = m.claims.get(slotAt(m, 1).id);
  assert.ok(running);
  const staging = seedStagingRoot(m.store.pools()[0]!.poolPath);
  try {
    assert.ok(m.stopClaim(slotAt(m, 1).id, running.id));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readdirSync(staging).length, 1, "staging stays while the clone may still write into it");
  } finally {
    open();
  }
  const stopped = leased(await pending);
  assert.match(stopped.claimWarning?.reason ?? "", /dependency seed was stopped/);
  assert.equal(slotAt(m, 1).depsState, "interrupted");
  assert.deepEqual(readdirSync(staging), [], "staging is removed once the call returned");
  await m.release(stopped.lease);
});

/** Real Git, except that inspecting a listed slot times out on both attempts. */
class UnreadableSlotsGit extends NativeWorktreeGit {
  readonly unreadable = new Set<string>();
  override async inspect(path: string) {
    return this.unreadable.has(path)
      ? { ok: false as const, reason: "git status timed out after 15 s, and after 30 s on retry", outcomeUnknown: true }
      : super.inspect(path);
  }
}

test("seed-source selection with a failed read quarantines no sibling, and the steps run instead", async () => {
  const fixture = repository("mission-seed-unreadable-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const git = new UnreadableSlotsGit();
  const m = manager(claim, { cloneTree: recordingClone(sources), git }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "unreadable");
  makeCold(slotAt(m, 1).id);
  const sibling = slotAt(m, 2);
  git.unreadable.add(sibling.path);
  const runsBefore = runCount(slotAt(m, 1).path);

  const result = leased(await acquire(m, fixture.clone, fixture.sha, "unreadable:target"));
  assert.equal(result.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, [], "a sibling that could not be read is never a source");
  assert.equal(runCount(slotAt(m, 1).path), runsBefore + 1, "the steps ran instead");
  const after = slotAt(m, 2);
  assert.equal(after.state, "available", "the sibling is not quarantined");
  assert.equal(after.quarantineReason, null);
  assert.equal(after.version, sibling.version);
  assert.equal(after.lastError, sibling.lastError, "an unanswered read is not recorded against the slot");
  await m.release(result.lease);
});

function rmrf(path: string): void {
  execFileSync("rm", ["-rf", path]);
}

test("the warm lease keeps an occupied source from quarantine, and its owner is referenced exactly while it runs", async () => {
  const fixture = repository("mission-seed-warm-");
  const claim = claimWith(SEED);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let copying = false;
  const occupied = new Set<string>();
  const m = manager(claim, {
    // Only the concurrent task lease is still referenced by its task; every other owner is gone.
    ownerReferenced: async (reference) => reference.owner.key === "warm:other",
    occupancy: async (paths) => new Map(paths.map((path) => [path, {
      status: "known" as const,
      occupants: occupied.has(path) ? [{ pid: 4242, command: "cp" }] : [],
    } as WorktreeOccupancy])),
    cloneTree: async (request) => {
      copying = true;
      await gate;
      await cp(request.source, request.destination, { recursive: true, verbatimSymlinks: true });
      return { outcome: "cloned" };
    },
  }, 3);
  await warmPool(m, fixture.clone, fixture.sha, 2, "warm");
  makeCold(slotAt(m, 1).id);
  const pending = acquire(m, fixture.clone, fixture.sha, "warm:target");
  await waitFor(() => copying, "the seed to start copying");
  const source = slotAt(m, 2);
  assert.equal(source.state, "leased");
  assert.equal(source.activeOwnerKind, "warm");
  assert.equal(m.warmOwnerLive(source.activeOwnerKey!), true);
  assert.equal(slotAt(m, 1).depsState, "seeding", "the target's seed write-ahead is down");

  // Settings shows the source as held by maintenance, never as a task, and offers nothing to
  // do to it: the seed returns it the moment its copy ends.
  const operations = new WorktreeOperationsService(m, {
    legacy: new LegacyTreehouseService(db),
    tasks: { get: () => null, reclaim: async () => ({ ok: false, error: "unexpected task" }) },
    checks: new CheckLeaseManager(db, { manager: m, legacy: new LegacyTreehouseService(db) }),
    checkRecovery: async () => "unknown",
    notifyChanged: () => {},
    claimVariablePresence: async () => [],
  });
  const card = (await operations.inventory()).repositories
    .flatMap((repository) => repository.slots)
    .find((slot) => slot.id === source.id);
  assert.equal(card?.owner?.kind, "warm");
  assert.equal(card?.owner?.label, "Seeding another slot's dependencies");
  assert.deepEqual(card?.actions, []);
  // A Destroy that reaches the source, as a pool-wide one does, is refused at preview, before
  // execution could reclaim any other owner and then stop at this one.
  const destroy = await operations.preview({ action: "destroy", target: { kind: "slot", slotId: source.id } });
  assert.equal(destroy.allowed, false);
  assert.ok(destroy.blockers.some((blocker) => /dependency seed holds slot 2/.test(blocker)), JSON.stringify(destroy.blockers));

  // Something now runs inside the source. Neither another acquisition nor maintenance may
  // quarantine it: it is leased to a live warm owner, not available.
  occupied.add(source.path);
  const other = leased(await acquire(m, fixture.clone, fixture.sha, "warm:other"));
  assert.equal(other.lease.path, slotAt(m, 3).path, "a new slot, since the source is not available");
  await m.reconcile();
  assert.equal(slotAt(m, 2).state, "leased");
  assert.equal(slotAt(m, 2).quarantineReason, null);
  occupied.delete(source.path);

  release();
  const seeded = leased(await pending);
  assert.equal(seeded.lease.path, slotAt(m, 1).path);
  assert.equal(slotAt(m, 2).state, "available");
  assert.equal(m.warmOwnerLive(source.activeOwnerKey!), false, "referenced only while its seed ran");
  // The durable resolver never claims a warm owner: no Warm or seed outlives its daemon.
  assert.equal(
    nativeWorktreeOwnerReferenced({ slotId: source.id, leaseId: source.activeLeaseId!, owner: { kind: "warm", key: source.activeOwnerKey! } }, db),
    false,
  );
  await m.release(seeded.lease);
  await m.release(other.lease);
});

test("recovering an interrupted seed runs every step even after the operator narrows the seed paths", async () => {
  const fixture = repository("mission-seed-narrowed-");
  const claim = claimWith(SEED);
  let targetId = "";
  let m!: WorktreeManager;
  m = manager(claim, {
    cloneTree: recordingClone([]),
    // Stopped once both `deps` and `more` were renamed into the target.
    afterSeedRename: (path) => {
      if (path !== "more") return;
      const running = m.claims.get(targetId);
      assert.ok(running);
      m.stopClaim(targetId, running.id);
    },
  }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "narrowed");
  targetId = slotAt(m, 1).id;
  makeCold(targetId);
  const stopped = leased(await acquire(m, fixture.clone, fixture.sha, "narrowed:stopped"));
  assert.equal(slotAt(m, 1).depsState, "interrupted");
  await m.release(stopped.lease);
  // What the cut-off seed left in `more`, which the narrowed configuration no longer names.
  writeFileSync(join(slotAt(m, 1).path, "more", "marker"), "half-renamed by the cut-off seed");

  // The operator narrows the seed to `deps`. The wipe and the seed now cover `deps` alone, and
  // the source matches this commit exactly, yet the steps must still run to repair `more`.
  const sources: string[] = [];
  const narrowed = manager(claimWith({ paths: ["deps"], exclude: [] }), { cloneTree: recordingClone(sources) }, 2);
  const before = runCount(slotAt(narrowed, 1).path);
  const recovered = leased(await acquire(narrowed, fixture.clone, fixture.sha, "narrowed:recovered"));
  assert.equal(recovered.lease.path, slotAt(narrowed, 1).path);
  assert.deepEqual(sources, [join(slotAt(narrowed, 2).path, "deps")], "the recovery still seeds");
  assert.equal(runCount(recovered.lease.path), before + 1, "but never skips the steps on the inherited fingerprint");
  assert.equal(readFileSync(join(recovered.lease.path, "more", "marker"), "utf8"), recovered.lease.path, "the steps repaired `more`");
  assert.equal(slotAt(narrowed, 1).depsState, "current");
  await narrowed.release(recovered.lease);
});

test("a stop during a seed records interrupted, and the next claim wipes the seed paths and starts cold", async () => {
  const fixture = repository("mission-seed-stop-");
  const claim = claimWith(SEED);
  let copying = false;
  const m = manager(claim, {
    cloneTree: (request) => new Promise((resolve) => {
      copying = true;
      request.signal.addEventListener("abort", () => resolve({ outcome: "stopped" }), { once: true });
    }),
  }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "stop");
  makeCold(slotAt(m, 1).id);
  writeFileSync(join(slotAt(m, 1).path, "deps", "stray"), "left by a cut-off seed");
  const pending = acquire(m, fixture.clone, fixture.sha, "stop:target");
  await waitFor(() => copying, "the seed to start copying");
  const running = m.claims.get(slotAt(m, 1).id);
  assert.ok(running);
  assert.ok(m.stopClaim(slotAt(m, 1).id, running.id));
  const stopped = leased(await pending);
  assert.match(stopped.claimWarning?.reason ?? "", /dependency seed was stopped/);
  assert.equal(slotAt(m, 1).depsState, "interrupted", "a stop during a seed is not an ordinary failure");
  assert.equal(slotAt(m, 1).depsFingerprint, null);
  assert.equal(slotAt(m, 2).state, "available", "the source went back to the pool");
  await m.release(stopped.lease);

  // The next claim removes the seed paths, finds no sibling willing to copy, and installs.
  const next = manager(claim, { cloneTree: async () => ({ outcome: "failed", reason: "no reflink here" }) }, 2);
  const before = runCount(slotAt(next, 1).path);
  const again = leased(await acquire(next, fixture.clone, fixture.sha, "stop:again"));
  assert.equal(again.lease.path, slotAt(next, 1).path);
  assert.equal(existsSync(join(again.lease.path, "deps", "stray")), false, "the interrupted seed's paths were removed");
  assert.equal(runCount(again.lease.path), before + 1);
  assert.equal(slotAt(next, 1).depsState, "current");
  await next.release(again.lease);
});

test("an interrupted slot whose seed paths match a tracked file fails its claim with a warning and stays interrupted", async () => {
  const fixture = repository("mission-seed-refuse-");
  const claim = claimWith({ paths: ["deps", "tracked"], exclude: [] });
  const m = manager(claim, { cloneTree: recordingClone([]) }, 1);
  await warmPool(m, fixture.clone, fixture.sha, 1, "refuse");
  db.prepare("UPDATE worktree_slots SET deps_state = 'interrupted', deps_fingerprint = NULL WHERE id = ?").run(slotAt(m, 1).id);
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "refuse:target"));
  assert.match(result.claimWarning?.reason ?? "", /interrupted seed paths could not be removed: tracked holds tracked files/);
  assert.equal(result.claimWarning?.step, 1);
  // Not `failed`: that would let the next claim run its steps over the cut-off seed's paths.
  assert.equal(slotAt(m, 1).depsState, "interrupted");
  assert.equal(slotAt(m, 1).depsFingerprint, null);
  assert.equal(existsSync(join(result.lease.path, "deps", "marker")), true, "nothing was removed");
  assert.equal(runCount(result.lease.path), before, "no step ran");
  await m.release(result.lease);

  // The obligation stays: the next claim tries the wipe again before anything else.
  const again = leased(await acquire(m, fixture.clone, fixture.sha, "refuse:again"));
  assert.match(again.claimWarning?.reason ?? "", /interrupted seed paths could not be removed/);
  assert.equal(slotAt(m, 1).depsState, "interrupted");
  assert.equal(runCount(again.lease.path), before, "still no step ran");
  await m.release(again.lease);
});

test("the interrupted wipe honours its budget: an expired deadline or a Stop removes nothing more", async () => {
  const { clone } = repository("mission-seed-wipe-budget-");
  mkdirSync(join(clone, "deps", "pkg"), { recursive: true });
  writeFileSync(join(clone, "deps", "pkg", "file"), "installed");
  const expired = await wipeSeedPaths(clone, { paths: ["deps"], exclude: [] }, {
    signal: new AbortController().signal,
    deadline: Date.now() - 1,
    now: Date.now,
  });
  assert.deepEqual(expired, { ok: false, ended: "timedOut" });
  const stopped = new AbortController();
  stopped.abort("stopped");
  assert.deepEqual(
    await wipeSeedPaths(clone, { paths: ["deps"], exclude: [] }, { signal: stopped.signal, deadline: Date.now() + 60_000, now: Date.now }),
    { ok: false, ended: "stopped" },
  );
  assert.equal(existsSync(join(clone, "deps", "pkg", "file")), true, "nothing was removed");
});

test("a Stop or the deadline that lands while a seed path is being deleted ends the wipe as stopped or out of time", async () => {
  // The delete is one killable child now, not one `fs.rm` per entry, so the budget has to reach
  // into it. A stand-in `rm` that announces itself and never finishes is interrupted mid-delete.
  const { clone } = repository("mission-seed-wipe-interrupted-");
  const bin = realpathSync(tempDir("mission-seed-rm-"));
  const started = join(bin, "started");
  const rm = join(bin, "rm");
  writeFileSync(rm, `#!/bin/sh\n: > ${JSON.stringify(started)}\nexec /bin/sleep 60\n`, { mode: 0o755 });
  try {
    mkdirSync(join(clone, "deps", "pkg"), { recursive: true });
    writeFileSync(join(clone, "deps", "pkg", "file"), "installed");
    const whenStarted = async () => {
      const until = Date.now() + 30_000;
      while (!existsSync(started) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(existsSync(started), "the delete started before it was interrupted");
    };

    const stop = new AbortController();
    const stopping = wipeSeedPaths(clone, { paths: ["deps"], exclude: [] },
      { signal: stop.signal, deadline: Date.now() + 60_000, now: Date.now }, { rm });
    await whenStarted();
    stop.abort("stopped");
    assert.deepEqual(await stopping, { ok: false, ended: "stopped" });

    rmSync(started, { force: true });
    const budgetMs = 3_000;
    const begun = Date.now();
    const expiring = await wipeSeedPaths(clone, { paths: ["deps"], exclude: [] },
      { signal: new AbortController().signal, deadline: begun + budgetMs, now: Date.now }, { rm });
    assert.ok(existsSync(started), "the delete was running when the deadline landed");
    assert.deepEqual(expiring, { ok: false, ended: "timedOut" });
    assert.ok(Date.now() - begun < budgetMs + 10_000, "the deadline bounds the wipe");
    assert.equal(existsSync(join(clone, "deps", "pkg", "file")), true, "the stand-in deleted nothing");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a Stop that lands before an interrupted slot's wipe stops the wipe and keeps the cleanup owed", async () => {
  const fixture = repository("mission-seed-wipe-stopped-");
  const claim = claimWith(SEED);
  const m = manager(claim, { cloneTree: recordingClone([]) }, 1);
  await warmPool(m, fixture.clone, fixture.sha, 1, "wipe-stopped");
  const slot = slotAt(m, 1);
  db.prepare("UPDATE worktree_slots SET deps_state = 'interrupted', deps_fingerprint = NULL WHERE id = ?").run(slot.id);
  writeFileSync(join(slot.path, "deps", "half"), "half-renamed");
  const before = runCount(slot.path);
  const result = leased(await m.acquire({
    repositoryPath: fixture.clone,
    baseSha: fixture.sha,
    owner: { kind: "task", key: "wipe-stopped:target" },
    runClaim: true,
    // The claim's own start: the Stop lands after its deadline is set and before the wipe.
    onClaimStart: () => {
      const running = m.claims.get(slot.id);
      assert.ok(running);
      m.stopClaim(slot.id, running.id);
    },
  }));
  assert.match(result.claimWarning?.reason ?? "", /removing the interrupted seed paths was stopped/);
  assert.equal(existsSync(join(slot.path, "deps", "half")), true, "the wipe saw the Stop before removing anything");
  assert.equal(slotAt(m, 1).depsState, "interrupted", "the cleanup is still owed");
  assert.equal(runCount(slot.path), before, "no step ran");
  await m.release(result.lease);
});

test("an interrupted wipe that cannot inspect a seed path removes nothing and stays interrupted", { skip: ROOT_SKIP }, async () => {
  const fixture = repository("mission-seed-wipe-uninspectable-");
  const claim = claimWith({ paths: ["deps", "more/*/x"], exclude: [] });
  const m = manager(claim, { cloneTree: async () => ({ outcome: "failed", reason: "no reflink here" }) }, 1);
  await warmPool(m, fixture.clone, fixture.sha, 1, "wipe-uninspectable");
  const slot = slotAt(m, 1);
  db.prepare("UPDATE worktree_slots SET deps_state = 'interrupted', deps_fingerprint = NULL WHERE id = ?").run(slot.id);
  mkdirSync(join(slot.path, "more", "pkg", "x"), { recursive: true });
  writeFileSync(join(slot.path, "deps", "half"), "half-renamed");
  chmodSync(join(slot.path, "more"), 0o000);
  const before = runCount(slot.path);
  let result: Extract<WorktreeAcquireResult, { outcome: "acquired" }>;
  try {
    result = leased(await acquire(m, fixture.clone, fixture.sha, "wipe-uninspectable:target"));
  } finally {
    chmodSync(join(slot.path, "more"), 0o700);
  }
  assert.match(result.claimWarning?.reason ?? "", /interrupted seed paths could not be removed: seed paths could not be inspected/);
  assert.equal(existsSync(join(slot.path, "deps", "half")), true, "nothing was removed on a partial view");
  assert.equal(slotAt(m, 1).depsState, "interrupted", "the cleanup is still owed");
  assert.equal(runCount(slot.path), before, "no step ran over the uninspected tree");
  await m.release(result.lease);

  // Readable again: the next claim removes every seed path, then installs cold.
  const again = leased(await acquire(m, fixture.clone, fixture.sha, "wipe-uninspectable:again"));
  assert.equal(again.claimWarning, undefined);
  assert.equal(existsSync(join(slot.path, "deps", "half")), false);
  assert.equal(existsSync(join(slot.path, "more", "pkg", "x")), false);
  assert.equal(runCount(slot.path), before + 1);
  assert.equal(slotAt(m, 1).depsState, "current");
  await m.release(again.lease);
});

test("a wipe that fails after removing some seed paths keeps the slot interrupted, and the next claim finishes it", { skip: ROOT_SKIP }, async () => {
  const fixture = repository("mission-seed-wipe-partial-");
  const claim = claimWith(SEED);
  // No sibling can be cloned from, so every claim here runs its own steps after the wipe.
  const m = manager(claim, { cloneTree: async () => ({ outcome: "failed", reason: "no reflink here" }) }, 1);
  await warmPool(m, fixture.clone, fixture.sha, 1, "wipe-partial");
  const slot = slotAt(m, 1);
  db.prepare("UPDATE worktree_slots SET deps_state = 'interrupted', deps_fingerprint = NULL WHERE id = ?").run(slot.id);
  // `deps` is removed first; `more` cannot be, because a directory inside it refuses writes.
  writeFileSync(join(slot.path, "deps", "half"), "half-renamed");
  const locked = join(slot.path, "more", "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "file"), "cannot be removed");
  chmodSync(locked, 0o500);
  const before = runCount(slot.path);
  let result: Extract<WorktreeAcquireResult, { outcome: "acquired" }>;
  try {
    result = leased(await acquire(m, fixture.clone, fixture.sha, "wipe-partial:target"));
  } finally {
    chmodSync(locked, 0o700);
  }
  assert.match(result.claimWarning?.reason ?? "", /interrupted seed paths could not be removed: seed paths could not be removed/);
  assert.equal(existsSync(join(slot.path, "deps")), false, "the wipe had removed `deps` before it failed");
  assert.equal(existsSync(join(locked, "file")), true);
  assert.equal(slotAt(m, 1).depsState, "interrupted", "the half-finished cleanup is still owed");
  assert.equal(runCount(slot.path), before, "no step ran over the half-wiped tree");
  await m.release(result.lease);

  // With the obstacle gone, the next claim removes what is left and then starts cold.
  const again = leased(await acquire(m, fixture.clone, fixture.sha, "wipe-partial:again"));
  assert.equal(again.claimWarning, undefined);
  assert.equal(existsSync(join(slot.path, "more", "locked")), false, "the rest of the seed paths were removed");
  assert.equal(runCount(slot.path), before + 1);
  assert.equal(readFileSync(join(slot.path, "deps", "marker"), "utf8"), slot.path, "installed by its own step");
  assert.equal(slotAt(m, 1).depsState, "current");
  await m.release(again.lease);
});

test("an interrupted slot with no seed paths configured reruns every step and removes nothing", async () => {
  const fixture = repository("mission-seed-noseed-");
  const claim = claimWith(null);
  const m = manager(claim, {}, 1);
  await warmPool(m, fixture.clone, fixture.sha, 1, "noseed");
  db.prepare("UPDATE worktree_slots SET deps_state = 'interrupted', deps_fingerprint = NULL WHERE id = ?").run(slotAt(m, 1).id);
  writeFileSync(join(slotAt(m, 1).path, "deps", "kept"), "kept");
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "noseed:target"));
  assert.equal(result.claimWarning, undefined);
  assert.equal(runCount(result.lease.path), before + 1);
  assert.equal(existsSync(join(result.lease.path, "deps", "kept")), true);
  await m.release(result.lease);
});

test("each path is staged whole and renamed into place, so the checkout never holds a half tree", async () => {
  const fixture = repository("mission-seed-rename-");
  const claim = claimWith(SEED);
  const observed: Array<{ path: string; deps: string | null; more: string | null; staging: string[] }> = [];
  let poolPath = "";
  let target = "";
  const m = manager(claim, {
    cloneTree: recordingClone([]),
    afterSeedRename: (path) => {
      const read = (file: string) => (existsSync(join(target, file)) ? readFileSync(join(target, file), "utf8") : null);
      observed.push({
        path,
        deps: read("deps/marker"),
        more: read("more/marker"),
        staging: readdirSync(seedStagingRoot(poolPath)),
      });
    },
  }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "rename");
  poolPath = m.store.pools()[0]!.poolPath;
  target = slotAt(m, 1).path;
  makeCold(slotAt(m, 1).id);
  const source = slotAt(m, 2).path;
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "rename:target"));
  assert.deepEqual(observed.map((entry) => entry.path), ["deps", "more"]);
  // After the first rename, `deps` is the source's whole tree and `more` is still the target's.
  assert.equal(observed[0]!.deps, source);
  assert.equal(observed[0]!.more, target);
  assert.equal(observed[1]!.more, source);
  assert.equal(observed[0]!.staging.length, 1, "staging lives in the pool directory, outside the checkout");
  assert.deepEqual(readdirSync(seedStagingRoot(poolPath)), []);
  await m.release(result.lease);
});

test("an exclusion that removes a whole seed path makes the seed incomplete, so the steps still run", async () => {
  const fixture = repository("mission-seed-exclude-whole-");
  const claim = claimWith({ paths: ["deps", "more"], exclude: ["more"] });
  const m = manager(claim, { cloneTree: recordingClone([]) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "exclude-whole");
  makeCold(slotAt(m, 1).id);
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "exclude-whole:target"));
  assert.equal(result.claimWarning, undefined, "nothing to place is not a failed placement");
  // The source matched this commit exactly, but `more` was not placed, so the target did not get
  // the source's tree and must not inherit its fingerprint: the steps ran on top of the seed.
  assert.equal(runCount(result.lease.path), before + 1);
  assert.equal(slotAt(m, 1).depsState, "current");
  assert.equal(readFileSync(join(result.lease.path, "deps", "marker"), "utf8"), slotAt(m, 2).path);
  assert.equal(readFileSync(join(result.lease.path, "more", "marker"), "utf8"), result.lease.path, "the target's own copy stayed");
  await m.release(result.lease);
});

test("a cold target holding a seed path the exact source lacks is not trusted: the steps run", async () => {
  const fixture = repository("mission-seed-target-extra-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "target-extra");
  // The source matches this commit exactly but has no `more`; the cold target keeps a stale one.
  rmrf(join(slotAt(m, 2).path, "more"));
  makeCold(slotAt(m, 1).id);
  writeFileSync(join(slotAt(m, 1).path, "more", "marker"), "stale");
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "target-extra:target"));
  assert.deepEqual(sources, [join(slotAt(m, 2).path, "deps")], "only what the source has was cloned");
  assert.equal(readFileSync(join(result.lease.path, "deps", "marker"), "utf8"), slotAt(m, 2).path);
  assert.equal(runCount(result.lease.path), before + 1, "the stale `more` was not replaced, so the steps ran");
  assert.equal(slotAt(m, 1).depsState, "current");
  await m.release(result.lease);
});

test("a source path left out because the target lacks its parent makes the seed incomplete", async () => {
  const fixture = repository("mission-seed-parent-missing-");
  const claim = claimWith({ paths: ["deps", "more/pkg"], exclude: [] });
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "parent-missing");
  mkdirSync(join(slotAt(m, 2).path, "more", "pkg"), { recursive: true });
  makeCold(slotAt(m, 1).id);
  rmrf(join(slotAt(m, 1).path, "more"));
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "parent-missing:target"));
  assert.deepEqual(sources, [join(slotAt(m, 2).path, "deps")], "`more/pkg` had nowhere to go in the target");
  assert.equal(runCount(result.lease.path), before + 1, "so the target did not inherit the source's fingerprint");
  await m.release(result.lease);
});

test("a seed whose exclusions remove every path is no seed: the cold target installs itself", async () => {
  const fixture = repository("mission-seed-exclude-all-");
  const claim = claimWith({ paths: ["deps"], exclude: ["deps"] });
  const m = manager(claim, { cloneTree: recordingClone([]) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "exclude-all");
  makeCold(slotAt(m, 1).id);
  rmrf(join(slotAt(m, 1).path, "deps"));
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "exclude-all:target"));
  assert.equal(result.claimWarning, undefined);
  assert.equal(runCount(result.lease.path), before + 1, "never recorded current on the source's fingerprint alone");
  assert.equal(readFileSync(join(result.lease.path, "deps", "marker"), "utf8"), result.lease.path, "installed by its own step");
  assert.equal(slotAt(m, 1).depsState, "current");
  assert.equal(slotAt(m, 2).state, "available");
  await m.release(result.lease);
});

test("a slot claimed before fingerprint paths were configured is stale, and seeds from an exact match", async () => {
  const fixture = repository("mission-seed-fingerprint-added-");
  const unfingerprinted = WorktreeClaimSchema.parse({ steps: [{ argv: INSTALL }], seed: SEED });
  const before = manager(unfingerprinted, { cloneTree: recordingClone([]) }, 2);
  await warmPool(before, fixture.clone, fixture.sha, 2, "fingerprint-added");
  assert.equal(slotAt(before, 1).depsFingerprint, null);

  // The operator adds fingerprint paths. Slot 2 has since been claimed under them; slot 1 still
  // holds its earlier, fingerprint-less claim, which is current but not this commit's.
  const claim = claimWith(SEED);
  const exact = await fingerprintAt(fixture.clone, claim, fixture.sha);
  setDeps(slotAt(before, 2).id, exact, Date.now());
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) }, 2);
  const runs = runCount(slotAt(m, 1).path);
  const seeded = leased(await acquire(m, fixture.clone, fixture.sha, "fingerprint-added:target"));
  assert.equal(seeded.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, [join(slotAt(m, 2).path, "deps"), join(slotAt(m, 2).path, "more")]);
  assert.equal(slotAt(m, 1).depsFingerprint, exact, "the target inherited the exact match's fingerprint");
  assert.equal(runCount(seeded.lease.path), runs, "so no step ran");
  await m.release(seeded.lease);
});

test("with no fingerprint paths a settled slot never re-seeds, and a cold one seeds from the most recent sibling", async () => {
  const fixture = repository("mission-seed-no-fingerprint-");
  const claim = WorktreeClaimSchema.parse({ steps: [{ argv: INSTALL }], seed: SEED });
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "no-fingerprint");
  assert.equal(slotAt(m, 2).depsFingerprint, null, "a claim with no fingerprint paths records none");

  // Settled slot: the claim runs in place, as it does on every lease, and nothing is copied over
  // the slot's own fresh install.
  const before = runCount(slotAt(m, 1).path);
  const settled = leased(await acquire(m, fixture.clone, fixture.sha, "no-fingerprint:settled"));
  assert.equal(sources.length, 0);
  assert.equal(runCount(settled.lease.path), before + 1);
  await m.release(settled.lease);

  // Cold slot: the idle sibling is a source even with no fingerprint, and since there is nothing
  // to inherit the steps run on top of the seed.
  makeCold(slotAt(m, 1).id);
  rmrf(join(slotAt(m, 1).path, "deps"));
  const cold = leased(await acquire(m, fixture.clone, fixture.sha, "no-fingerprint:cold"));
  assert.equal(cold.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, [join(slotAt(m, 2).path, "deps"), join(slotAt(m, 2).path, "more")]);
  assert.equal(readFileSync(join(cold.lease.path, "deps", "marker"), "utf8"), slotAt(m, 2).path, "the seed placed the sibling's tree");
  assert.equal(runCount(cold.lease.path), before + 2, "and every step still ran");
  assert.equal(slotAt(m, 1).depsState, "current");
  assert.equal(slotAt(m, 1).depsFingerprint, null);
  await m.release(cold.lease);
});

test("a seed that reaches the claim's time limit records interrupted, returns its source and runs no step", async () => {
  const fixture = repository("mission-seed-timeout-");
  const claim = claimWith(SEED);
  // The clock jumps past the claim's 10-minute limit while the first path is cloned. The
  // deadline the seed and the steps share is noticed right after, before the second path is
  // ever handed to a clone.
  let offset = 0;
  const remaining: number[] = [];
  const m = manager(claim, {
    now: () => Date.now() + offset,
    cloneTree: async (request) => {
      remaining.push(request.timeoutMs);
      // The production clone's own guard: no time left is a timeout, never a copy.
      if (request.timeoutMs <= 0) return { outcome: "timedOut" };
      await cp(request.source, request.destination, { recursive: true, verbatimSymlinks: true });
      offset += 11 * 60_000;
      return { outcome: "cloned" };
    },
  }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "timeout");
  makeCold(slotAt(m, 1).id);
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "timeout:target"));
  assert.equal(remaining.length, 1, "no clone started past the limit");
  assert.ok(remaining[0]! > 0 && remaining[0]! <= claim.timeoutMinutes * 60_000, "the seed spends the claim's deadline");
  assert.match(result.claimWarning?.reason ?? "", /dependency seed reached the claim's time limit/);
  assert.equal(result.claimWarning?.step, 1);
  const target = slotAt(m, 1);
  assert.equal(target.depsState, "interrupted", "a timeout during a seed is not an ordinary failure");
  assert.equal(target.depsFingerprint, null);
  assert.equal(runCount(result.lease.path), before, "no step ran after the timed-out seed");
  assert.equal(slotAt(m, 2).state, "available", "the source went back to the pool");
  assert.equal(slotAt(m, 2).activeOwnerKind, null);
  assert.deepEqual(readdirSync(seedStagingRoot(m.store.pools()[0]!.poolPath)), [], "staging is gone");
  await m.release(result.lease);
});

test("a seed whose staged path cannot be placed records interrupted and runs no step", async () => {
  const fixture = repository("mission-seed-unplaced-");
  const claim = claimWith(SEED);
  let poolPath = "";
  const m = manager(claim, {
    cloneTree: recordingClone([]),
    // After `deps` is placed, the staged `more` vanishes, so its rename fails.
    afterSeedRename: (path) => {
      if (path !== "deps") return;
      for (const id of readdirSync(seedStagingRoot(poolPath))) rmrf(join(seedStagingRoot(poolPath), id, "1"));
    },
  }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, "unplaced");
  poolPath = m.store.pools()[0]!.poolPath;
  makeCold(slotAt(m, 1).id);
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, "unplaced:target"));
  assert.match(result.claimWarning?.reason ?? "", /dependency seed failed: more could not be placed/);
  const target = slotAt(m, 1);
  assert.equal(target.depsState, "interrupted", "a half-placed seed is never trusted, nor abandoned");
  assert.equal(target.depsFingerprint, null);
  assert.equal(runCount(result.lease.path), before, "no step ran on the half-placed tree");
  assert.equal(slotAt(m, 2).state, "available", "the source was returned before placement began");
  assert.deepEqual(readdirSync(seedStagingRoot(poolPath)), [], "staging is gone");
  await m.release(result.lease);
});

// ---- a Stop or the deadline while the seed is being placed ----

/**
 * A seed of an exact-match source, interrupted from `afterSeedRename` once `at` is renamed into
 * the target: the moment the checkout is already changing. Placement must notice before the
 * next rename, or after the last one, and the seed must be recorded interrupted, never current.
 */
async function interruptedPlacement(
  prefix: string,
  at: "deps" | "more",
  interrupt: (m: WorktreeManager, targetId: string, clock: { offset: number }) => void,
) {
  const fixture = repository(prefix);
  const claim = claimWith(SEED);
  const clock = { offset: 0 };
  let targetId = "";
  let m!: WorktreeManager;
  const renamed: string[] = [];
  m = manager(claim, {
    now: () => Date.now() + clock.offset,
    cloneTree: recordingClone([]),
    afterSeedRename: (path) => {
      renamed.push(path);
      if (path === at) interrupt(m, targetId, clock);
    },
  }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 2, prefix);
  targetId = slotAt(m, 1).id;
  makeCold(targetId);
  const before = runCount(slotAt(m, 1).path);
  const result = leased(await acquire(m, fixture.clone, fixture.sha, `${prefix}:target`));
  const target = slotAt(m, 1);
  assert.equal(target.depsState, "interrupted", "a seed ended while it was being placed is never trusted");
  assert.equal(target.depsFingerprint, null, "not even when its source matched this commit exactly");
  assert.equal(runCount(result.lease.path), before, "no step ran on the half-placed tree");
  assert.equal(slotAt(m, 2).state, "available", "the source had already gone back to the pool");
  assert.deepEqual(readdirSync(seedStagingRoot(m.store.pools()[0]!.poolPath)), [], "staging is gone");
  await m.release(result.lease);
  return { warning: result.claimWarning, renamed };
}

function stop(m: WorktreeManager, targetId: string): void {
  const running = m.claims.get(targetId);
  assert.ok(running, "the claim is still running while its seed is placed");
  assert.ok(m.stopClaim(targetId, running.id));
}

test("a Stop between seed renames is noticed before the next rename and records interrupted", async () => {
  const { warning, renamed } = await interruptedPlacement("mission-seed-stop-placing-", "deps", (m, id) => stop(m, id));
  assert.deepEqual(renamed, ["deps"], "the second path was never renamed in");
  assert.match(warning?.reason ?? "", /dependency seed was stopped/);
});

test("a Stop after the last seed rename still records interrupted, never current", async () => {
  const { warning, renamed } = await interruptedPlacement("mission-seed-stop-placed-", "more", (m, id) => stop(m, id));
  assert.deepEqual(renamed, ["deps", "more"]);
  assert.match(warning?.reason ?? "", /dependency seed was stopped/);
});

test("the claim's deadline passing between seed renames records interrupted", async () => {
  const { warning, renamed } = await interruptedPlacement("mission-seed-late-placing-", "deps", (_m, _id, clock) => {
    clock.offset += 11 * 60_000;
  });
  assert.deepEqual(renamed, ["deps"]);
  assert.match(warning?.reason ?? "", /dependency seed reached the claim's time limit/);
});

// ---- crash and restart ----

test("a crash mid-copy with the source held: startup returns the source and records the target interrupted", async () => {
  const fixture = repository("mission-seed-crash-copy-");
  const claim = claimWith(SEED);
  let copying = false;
  const crashing = manager(claim, {
    cloneTree: async () => {
      copying = true;
      return new Promise(() => {});
    },
  }, 2);
  await warmPool(crashing, fixture.clone, fixture.sha, 2, "crash-copy");
  const sourceFingerprint = slotAt(crashing, 2).depsFingerprint;
  makeCold(slotAt(crashing, 1).id);
  void acquire(crashing, fixture.clone, fixture.sha, "crash-copy:target");
  await waitFor(() => copying, "the seed to start copying");
  const poolPath = crashing.store.pools()[0]!.poolPath;
  assert.equal(readdirSync(seedStagingRoot(poolPath)).length, 1);
  assert.equal(slotAt(crashing, 2).activeOwnerKind, "warm");

  // The next daemon: no seed runs in it, so the warm owner is definitely gone.
  const restarted = manager(claim, {}, 2);
  assert.equal(restarted.warmOwnerLive(slotAt(restarted, 2).activeOwnerKey!), false);
  await restarted.reconcile();
  const target = slotAt(restarted, 1);
  assert.equal(target.state, "quarantined");
  assert.equal(target.quarantineReason, "startup found an interrupted provisioning intent");
  assert.equal(target.depsState, "interrupted");
  const source = slotAt(restarted, 2);
  assert.equal(source.state, "available", "the source came back through the ordinary return path");
  assert.equal(source.activeOwnerKind, null);
  assert.equal(source.lastReleasedOwnerKind, "warm");
  assert.equal(source.depsState, "current");
  assert.equal(source.depsFingerprint, sourceFingerprint, "a source is only read, so its fingerprint stands");
  assert.deepEqual(readdirSync(seedStagingRoot(poolPath)), [], "leftover staging was removed");
});

test("leftover staging is removed even when a crash is followed by a pool marker that cannot be proven", async () => {
  const fixture = repository("mission-seed-crash-marker-");
  const claim = claimWith(SEED);
  let copying = false;
  const crashing = manager(claim, {
    cloneTree: async () => {
      copying = true;
      return new Promise(() => {});
    },
  }, 2);
  await warmPool(crashing, fixture.clone, fixture.sha, 2, "crash-marker");
  makeCold(slotAt(crashing, 1).id);
  void acquire(crashing, fixture.clone, fixture.sha, "crash-marker:target");
  await waitFor(() => copying, "the seed to start copying");
  const poolPath = crashing.store.pools()[0]!.poolPath;
  assert.equal(readdirSync(seedStagingRoot(poolPath)).length, 1);

  // The marker is gone, so the whole pool fails reconciliation, and staging still goes.
  rmSync(join(poolPath, WORKTREE_POOL_MARKER));
  const restarted = manager(claim, {}, 2);
  await restarted.reconcile();
  assert.deepEqual(readdirSync(seedStagingRoot(poolPath)), []);
  assert.match(restarted.store.pools()[0]!.reconciliationError ?? "", /pool marker/);
  const target = slotAt(restarted, 1);
  assert.equal(target.state, "quarantined");
  assert.equal(target.depsState, "interrupted");
  assert.equal(target.depsFingerprint, null);
});

test("a crash between seed renames leaves the target interrupted, never trusted", async () => {
  const fixture = repository("mission-seed-crash-rename-");
  const claim = claimWith(SEED);
  let renamed = 0;
  const crashing = manager(claim, {
    cloneTree: recordingClone([]),
    afterSeedRename: () => {
      renamed += 1;
      return new Promise(() => {});
    },
  }, 2);
  await warmPool(crashing, fixture.clone, fixture.sha, 2, "crash-rename");
  makeCold(slotAt(crashing, 1).id);
  void acquire(crashing, fixture.clone, fixture.sha, "crash-rename:target");
  await waitFor(() => renamed === 1, "the first rename");
  await waitFor(() => slotAt(crashing, 2).state === "available", "the source's return");
  assert.equal(slotAt(crashing, 1).depsState, "seeding");

  const restarted = manager(claim, {}, 2);
  await restarted.reconcile();
  const target = slotAt(restarted, 1);
  assert.equal(target.state, "quarantined");
  assert.equal(target.depsState, "interrupted");
  assert.equal(target.depsFingerprint, null);
  assert.equal(slotAt(restarted, 2).state, "available");
});

test("a seed source left leased by a crash and still occupied is quarantined, never handed out", async () => {
  const fixture = repository("mission-seed-crash-occupied-");
  const claim = claimWith(SEED);
  let copying = false;
  const crashing = manager(claim, {
    cloneTree: async () => {
      copying = true;
      return new Promise(() => {});
    },
  }, 2);
  await warmPool(crashing, fixture.clone, fixture.sha, 2, "crash-occupied");
  makeCold(slotAt(crashing, 1).id);
  void acquire(crashing, fixture.clone, fixture.sha, "crash-occupied:target");
  await waitFor(() => copying, "the seed to start copying");
  const sourcePath = slotAt(crashing, 2).path;
  // An orphaned process from the dead daemon is still inside the source.
  const restarted = manager(claim, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, {
      status: "known" as const,
      occupants: path === sourcePath ? [{ pid: 777, command: "cp" }] : [],
    } as WorktreeOccupancy])),
  }, 2);
  await restarted.reconcile();
  assert.equal(slotAt(restarted, 2).state, "quarantined");
  assert.equal(slotAt(restarted, 2).quarantineReason, "an interrupted warm lease could not be returned");
});

// ---- the cold check fallback ----

test("a placement failure says whether it changed the target", async () => {
  const target = tempDir("mission-seed-place-target-");
  const staging = tempDir("mission-seed-place-staging-");
  const staged = join(staging, "0", "deps");
  mkdirSync(staged, { recursive: true });
  const exdev = async () => {
    throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
  };
  const base = { stagingDirectory: staging, signal: new AbortController().signal, deadline: Date.now() + 60_000, now: Date.now };
  // Nothing at the target yet: the first rename is refused, and nothing changed.
  const untouched = await placeSeed({ ...base, targetRoot: target, staged: [{ path: "deps", staged }], rename: exdev });
  assert.equal(untouched.ok, false);
  assert.equal("touched" in untouched && untouched.touched, false);
  assert.match("reason" in untouched ? untouched.reason : "", /EXDEV/);
  // An existing target path renamed aside, then the clone refused: the target has changed.
  mkdirSync(join(target, "deps"));
  let renames = 0;
  const touched = await placeSeed({
    ...base,
    targetRoot: target,
    staged: [{ path: "deps", staged }],
    rename: async (from, to) => {
      renames += 1;
      if (renames === 2) await exdev();
      const { rename } = await import("node:fs/promises");
      await rename(from, to);
    },
  });
  assert.equal("touched" in touched && touched.touched, true);
});

test("a cold check tree on another volume gets no seed, so its steps run instead of failing the claim", async () => {
  const fixture = repository("mission-seed-cold-xdev-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  let tree = "";
  const m = manager(claim, {
    cloneTree: recordingClone(sources),
    // The pool's staging and the check tree are on different filesystems.
    seedRename: async (from, to) => {
      if (to.startsWith(tree)) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      const { rename } = await import("node:fs/promises");
      await rename(from, to);
    },
  }, 1);
  await warmPool(m, fixture.clone, fixture.sha, 1, "cold-xdev");
  // Physical, so it matches the working directory the steps report on a /var -> /private/var Mac.
  tree = join(realpathSync(tempDir("mission-seed-cold-xdev-tree-")), "check");
  gitIn(fixture.clone, "worktree", "add", "-q", "--detach", tree, fixture.sha);
  const result = await m.claimDisposableTree({
    repositoryPath: fixture.clone,
    path: tree,
    baseSha: fixture.sha,
    owner: { kind: "check", key: "cold-xdev-attempt" },
  });
  assert.deepEqual(result, { kind: "succeeded" }, "no seed is not a failed claim");
  assert.equal(sources.length, 2, "the clone into the pool's staging ran");
  assert.equal(runCount(tree), 1, "the steps installed the tree themselves");
  assert.equal(readFileSync(join(tree, "deps", "marker"), "utf8"), tree);
  assert.equal(slotAt(m, 1).state, "available");
});

test("the cold check fallback seeds its disposable tree from an idle slot and skips the steps on a match", async () => {
  const fixture = repository("mission-seed-cold-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) }, 1);
  await warmPool(m, fixture.clone, fixture.sha, 1, "cold");
  const tree = join(tempDir("mission-seed-cold-tree-"), "check");
  gitIn(fixture.clone, "worktree", "add", "-q", "--detach", tree, fixture.sha);
  const result = await m.claimDisposableTree({
    repositoryPath: fixture.clone,
    path: tree,
    baseSha: fixture.sha,
    owner: { kind: "check", key: "cold-attempt" },
  });
  assert.deepEqual(result, { kind: "succeeded" });
  assert.deepEqual(sources, [join(slotAt(m, 1).path, "deps"), join(slotAt(m, 1).path, "more")]);
  assert.equal(readFileSync(join(tree, "deps", "marker"), "utf8"), slotAt(m, 1).path);
  assert.equal(runCount(tree), 0, "the source matched this commit, so no step ran");
  assert.equal(slotAt(m, 1).state, "available");
});

// Seeding from a quarantined sibling. Every test below leaves no idle sibling to prefer, unless
// it says otherwise, and proves a source by the path the clone was handed.

const QUARANTINE = "return reset failed";

function quarantineSlot(m: WorktreeManager, ordinal: number, reason = QUARANTINE) {
  const slot = slotAt(m, ordinal);
  const quarantined = m.store.quarantine(slot.id, "transition", reason, null, Date.now(), slot.version);
  assert.ok(quarantined, `slot ${ordinal} is quarantined`);
  return quarantined;
}

/** Every file under `root` with what would show a change to it, `.git` left out. */
function snapshot(root: string): Array<[string, number, number, string]> {
  const listed = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path !== ".git" && !path.startsWith(".git/"))
    .sort();
  return listed.flatMap((path): Array<[string, number, number, string]> => {
    const stat = statSync(join(root, path));
    return stat.isFile() ? [[path, stat.ino, stat.mtimeMs, readFileSync(join(root, path), "utf8")]] : [];
  });
}

function quarantineFields(m: WorktreeManager, slotId: string) {
  const slot = m.store.slot(slotId)!;
  return [slot.state, slot.version, slot.quarantineReason, slot.lastError, slot.depsState, slot.depsFingerprint];
}

/** A clone that waits at `gate` before it copies, and says when it got there. */
function gatedClone(sources: string[]): { clone: CloneTree; reached: Promise<void>; open: () => void } {
  let open!: () => void;
  let reach!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const copy = recordingClone(sources);
  return {
    clone: async (request) => {
      reach();
      await gate;
      return copy(request);
    },
    reached,
    open,
  };
}

/** `work`, or a failure naming it, so a wait that should never happen fails instead of hanging. */
async function within<T>(work: Promise<T>, label: string, ms = 10_000): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Nothing still holds this sibling for a seed: Repair is neither refused for it nor kept waiting
 * on its slot lock. It reaches its own answer, which for these quarantines is a refusal of its own.
 */
async function assertNotHeld(m: WorktreeManager, slotId: string): Promise<void> {
  const repaired = await within(m.repairSlot({ slotId }), "a Repair after the seed");
  assert.equal(repaired.outcome, "refused");
  assert.match((repaired as { reason: string }).reason, /this quarantine is not about the slot's Git registration/);
}

/** Wait for the clone, failing rather than hanging when the lease ends without one. */
async function untilCloning(gated: { reached: Promise<void> }, acquiring: Promise<WorktreeAcquireResult>): Promise<void> {
  await Promise.race([
    gated.reached,
    acquiring.then((result) => assert.fail(`the lease ended without a clone: ${JSON.stringify(result)}`)),
  ]);
}

test("with no idle sibling, a qualifying quarantined sibling seeds a new slot and stays quarantined with its files unchanged", async () => {
  const fixture = repository("mission-seed-quarantined-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const gated = gatedClone(sources);
  const m = manager(claim, { cloneTree: gated.clone });
  await warmPool(m, fixture.clone, fixture.sha, 2, "quarantined");
  const older = quarantineSlot(m, 1);
  const source = quarantineSlot(m, 2);
  setDeps(older.id, older.depsFingerprint!, 1);
  setDeps(source.id, source.depsFingerprint!, 2);
  const filesBefore = snapshot(source.path);
  const fieldsBefore = quarantineFields(m, source.id);

  const acquiring = acquire(m, fixture.clone, fixture.sha, "quarantined:target");
  await untilCloning(gated, acquiring);

  // The seed holds the slot lock for the clone. Anything that takes that lock waits for it.
  let lockTaken = false;
  const queued = m.handBackAsIs({
    slotId: source.id,
    poolId: source.poolId,
    path: source.path,
    provider: "mission",
    leaseId: "not-a-lease",
    owner: { kind: "task", key: "not-an-owner" },
    baseSha: fixture.sha,
    slotVersion: 0,
  }).then(() => {
    lockTaken = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(lockTaken, false, "the source's slot lock is held while it is cloned");

  // Nothing can act on the source meanwhile, and none of it waits on a clone that can run for
  // minutes: this test would hang here if one did.
  const refusal = /a seed is copying from this slot/;
  const recovered = await m.recoverSlot({ slotId: source.id, allowDirty: true, automatic: false });
  assert.equal(recovered.outcome, "refused");
  assert.match((recovered as { reason: string }).reason, refusal);
  const repaired = await m.repairSlot({ slotId: source.id });
  assert.equal(repaired.outcome, "refused");
  assert.match((repaired as { reason: string }).reason, refusal);
  const removed = await m.removeSlot({ slotId: source.id, allowDirty: true, allowUnmerged: true });
  assert.equal(removed.outcome, "refused");
  assert.match((removed as { reason: string }).reason, refusal);
  const forgotten = await m.forgetSlot({ slotId: source.id });
  assert.equal(forgotten.outcome, "refused");
  assert.match((forgotten as { reason: string }).reason, refusal);
  await within(m.reconcile(), "a reconcile during the clone");
  await within(m.recoverQuarantines(), "an automatic recovery pass during the clone");
  assert.deepEqual(quarantineFields(m, source.id), fieldsBefore);

  gated.open();
  const target = leased(await acquiring);
  await queued;

  assert.equal(target.lease.path, slotAt(m, 3).path, "a new slot");
  assert.deepEqual(sources, [join(source.path, "deps"), join(source.path, "more")]);
  assert.equal(readFileSync(join(target.lease.path, "deps", "marker"), "utf8"), source.path, "the install came from the source");
  assert.equal(runCount(target.lease.path), 0, "a complete seed inherits the fingerprint, so the steps were skipped");
  assert.equal(slotAt(m, 3).depsFingerprint, source.depsFingerprint);

  assert.deepEqual(quarantineFields(m, source.id), fieldsBefore, "the source is still quarantined, untouched");
  assert.deepEqual(snapshot(source.path), filesBefore, "the source's files are unchanged");

  const timing = m.store.slotTimings(target.lease.slotId).seed!;
  assert.deepEqual([timing.outcome, timing.sourceOrdinal, timing.sourceQuarantined], ["placed", source.ordinal, true]);

  // The hold ended with the clone, so the source can be acted on again.
  assert.doesNotMatch(
    JSON.stringify(await m.recoverSlot({ slotId: source.id, allowDirty: true, automatic: false })),
    refusal,
  );
  await m.release(target.lease);
});

test("an idle available sibling is preferred to a quarantined one, even one that matches the commit", async () => {
  const fixture = repository("mission-seed-quarantined-preferred-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) });
  await warmPool(m, fixture.clone, fixture.sha, 3, "preferred");
  makeCold(slotAt(m, 1).id);
  const idle = slotAt(m, 2);
  // Nothing but coming first can choose it: it matches nothing, and the other one matches.
  setDeps(idle.id, "a-different-fingerprint", 1);
  quarantineSlot(m, 3);

  const target = leased(await acquire(m, fixture.clone, fixture.sha, "preferred:target"));
  assert.equal(target.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, [join(idle.path, "deps"), join(idle.path, "more")]);
  assert.equal(m.store.slotTimings(target.lease.slotId).seed!.sourceQuarantined, false);
  assert.equal(slotAt(m, 3).state, "quarantined");
  await m.release(target.lease);
});

test("an occupied idle sibling falls through to a quarantined one", async () => {
  const fixture = repository("mission-seed-quarantined-fallthrough-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const entered = new Set<string>();
  const m = manager(claim, {
    cloneTree: recordingClone(sources),
    occupancy: async (paths) => new Map(paths.map((path) => [path, {
      status: "known" as const,
      occupants: entered.has(path) ? [{ pid: 4242, command: "vim" }] : [],
    } as WorktreeOccupancy])),
  });
  await warmPool(m, fixture.clone, fixture.sha, 3, "fallthrough");
  makeCold(slotAt(m, 1).id);
  entered.add(slotAt(m, 2).path);
  const quarantined = quarantineSlot(m, 3);

  const target = leased(await acquire(m, fixture.clone, fixture.sha, "fallthrough:target"));
  assert.deepEqual(sources, [join(quarantined.path, "deps"), join(quarantined.path, "more")]);
  await m.release(target.lease);
});

test("an idle sibling a process enters after it was screened is quarantined, and the seed falls through to a quarantined one", async () => {
  const fixture = repository("mission-seed-quarantined-lease-fails-");
  const sources: string[] = [];
  const entered = new Set<string>();
  const m = manager(claimWith(SEED), {
    cloneTree: recordingClone(sources),
    occupancy: async (paths) => new Map(paths.map((path) => [path, {
      status: "known" as const,
      occupants: entered.has(path) ? [{ pid: 4242, command: "vim" }] : [],
    } as WorktreeOccupancy])),
  });
  await warmPool(m, fixture.clone, fixture.sha, 3, "lease-fails");
  makeCold(slotAt(m, 1).id);
  const idle = slotAt(m, 2);
  const quarantined = quarantineSlot(m, 3);
  // A process arrives right after the seed reserves the idle sibling, past its screening.
  const reserve = m.store.reserveAvailable.bind(m.store);
  m.store.reserveAvailable = (input) => {
    const reserved = reserve(input);
    if (reserved && input.ownerKind === "warm") entered.add(reserved.path);
    return reserved;
  };

  const target = leased(await acquire(m, fixture.clone, fixture.sha, "lease-fails:target"));
  assert.ok(entered.has(idle.path), "the idle sibling was reserved first");
  assert.deepEqual(sources, [join(quarantined.path, "deps"), join(quarantined.path, "more")]);
  const seed = m.store.slotTimings(target.lease.slotId).seed!;
  assert.deepEqual([seed.outcome, seed.sourceOrdinal, seed.sourceQuarantined], ["placed", quarantined.ordinal, true]);
  // A process in the reserved sibling is a positive fact, so since upstream #1475 it is
  // quarantined rather than handed back.
  assert.equal(slotAt(m, 2).state, "quarantined");
  assert.equal(slotAt(m, 2).quarantineCategory, "state");
  assert.equal(slotAt(m, 2).quarantineReason, "a process entered the available slot before it was seeded from");
  await m.release(target.lease);
});

/** A pool of `count` claimed slots, every one quarantined, for a new slot to seed beside. */
async function quarantinedPool(m: WorktreeManager, fixture: { clone: string; sha: string }, count: number, prefix: string) {
  await warmPool(m, fixture.clone, fixture.sha, count, prefix);
  for (let ordinal = 1; ordinal <= count; ordinal += 1) quarantineSlot(m, ordinal);
  return slotAt(m, count);
}

/** The manager of a pool whose one quarantined slot `refuse` disqualifies, and what followed. */
async function neverASource(
  prefix: string,
  refuse: (m: WorktreeManager, slot: ReturnType<typeof slotAt>) => void | Promise<void>,
  deps: (state: { slotPath: string | null; slotId: string | null }) => Partial<WorktreeManagerDeps> = () => ({}),
): Promise<string> {
  const fixture = repository(prefix);
  const sources: string[] = [];
  const state = { slotPath: null as string | null, slotId: null as string | null };
  const m = manager(claimWith(SEED), { cloneTree: recordingClone(sources), ...deps(state) }, 2);
  const slot = await quarantinedPool(m, fixture, 1, "never");
  state.slotPath = slot.path;
  state.slotId = slot.id;
  await refuse(m, slot);
  const fields = quarantineFields(m, slot.id);
  const target = leased(await acquire(m, fixture.clone, fixture.sha, "never:target"));
  assert.deepEqual(sources, [], "the sibling was not a source");
  assert.equal(runCount(target.lease.path), 1, "the steps ran instead");
  assert.deepEqual(quarantineFields(m, slot.id), fields);
  const seed = m.store.slotTimings(target.lease.slotId).seed!;
  assert.equal(seed.outcome, "none");
  assert.equal(seed.sourceOrdinal, null);
  await m.release(target.lease);
  // A sibling refused under its slot lock gives that lock back.
  await assertNotHeld(m, slot.id);
  return seed.reason ?? "";
}

test("a quarantined slot with an occupant is never a source", async () => {
  const reason = await neverASource("mission-seed-never-occupant-", () => {}, (state) => ({
    occupancy: async (paths) => new Map(paths.map((path) => [path, {
      status: "known" as const,
      occupants: path === state.slotPath ? [{ pid: 4242, command: "vim" }] : [],
    } as WorktreeOccupancy])),
  }));
  assert.match(reason, /slot 1: one or more processes still occupy the worktree/);
});

test("a quarantined slot whose occupancy is unknown is never a source", async () => {
  const reason = await neverASource("mission-seed-never-unknown-occupancy-", () => {}, (state) => ({
    occupancy: async (paths) => new Map(paths.map((path) => [path, path === state.slotPath
      ? { status: "unknown" as const, reason: "ps timed out after 15 s" }
      : { status: "known" as const, occupants: [] }] as [string, WorktreeOccupancy])),
  }));
  assert.match(reason, /slot 1: ps timed out after 15 s/);
});

test("occupancy that cannot be read at all is never a source, and ends the hold", async () => {
  const reason = await neverASource("mission-seed-never-occupancy-throws-", () => {}, (state) => ({
    occupancy: async (paths) => {
      if (state.slotPath && paths.includes(state.slotPath)) throw new Error("ps could not start");
      return new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }]));
    },
  }));
  assert.match(reason, /slot 1: slot occupancy query failed: Error: ps could not start/);
});

test("a proof that throws is a refusal, and ends the hold", async () => {
  const fixture = repository("mission-seed-never-proof-throws-");
  const sources: string[] = [];
  const m = manager(claimWith(SEED), { cloneTree: recordingClone(sources) }, 2);
  const slot = await quarantinedPool(m, fixture, 1, "throws");
  const read = m.store.slot.bind(m.store);
  m.store.slot = (id) => {
    if (id === slot.id) throw new Error("database is locked");
    return read(id);
  };
  let target;
  try {
    target = leased(await acquire(m, fixture.clone, fixture.sha, "throws:target"));
  } finally {
    m.store.slot = read;
  }
  assert.deepEqual(sources, []);
  assert.match(m.store.slotTimings(target.lease.slotId).seed!.reason ?? "", /slot 1: Error: database is locked/);
  assert.equal(runCount(target.lease.path), 1, "the steps ran instead");
  await assertNotHeld(m, slot.id);
  await m.release(target.lease);
});

test("a quarantined slot whose last-released owner is referenced is never a source", async () => {
  const reason = await neverASource("mission-seed-never-last-owner-", () => {}, (state) => ({
    ownerReferenced: async (reference) => reference.slotId === state.slotId,
  }));
  assert.match(reason, /a live task owner references this slot/);
});

test("a quarantined slot whose active owner is referenced is never a source", async () => {
  const reason = await neverASource("mission-seed-never-active-owner-", (_m, slot) => {
    db.prepare("UPDATE worktree_slots SET active_lease_id = 'active-lease', active_owner_kind = 'task', active_owner_key = 'live' WHERE id = ?")
      .run(slot.id);
  }, () => ({
    ownerReferenced: async (reference) => reference.leaseId === "active-lease",
  }));
  assert.match(reason, /a live task owner references this slot/);
});

test("a quarantined slot whose owner cannot be read is never a source", async () => {
  const reason = await neverASource("mission-seed-never-unknown-owner-", () => {}, (state) => ({
    pause: async () => {},
    ownerReferenced: async (reference) => {
      if (reference.slotId === state.slotId) throw new Error("the task row could not be read");
      return false;
    },
  }));
  assert.match(reason, /domain ownership is unknown/);
});

test("a quarantined slot with an incomplete identity is never a source", async () => {
  const reason = await neverASource("mission-seed-never-invalid-identity-", (_m, slot) => {
    db.prepare("UPDATE worktree_slots SET last_released_owner_key = NULL WHERE id = ?").run(slot.id);
  });
  assert.match(reason, /lease identity is incomplete/);
});

for (const state of ["failed", "interrupted", "claiming", "seeding", null]) {
  test(`a quarantined slot whose install is ${state ?? "unrecorded"}, not current, is never a source`, async () => {
    const reason = await neverASource(`mission-seed-never-deps-${state ?? "none"}-`, (_m, slot) => {
      db.prepare("UPDATE worktree_slots SET deps_state = ? WHERE id = ?").run(state, slot.id);
    });
    assert.equal(reason, "no idle sibling holds a current install");
  });
}

test("a quarantined slot whose path is not the exact one its pool owns is never a source", async () => {
  const reason = await neverASource("mission-seed-never-inexact-", (_m, slot) => {
    const elsewhere = tempDir("mission-seed-elsewhere-");
    db.prepare("UPDATE worktree_slots SET path = ? WHERE id = ?").run(elsewhere, slot.id);
  });
  assert.match(reason, /slot path is not the exact path owned by its native pool/);
});

test("a quarantined slot whose folder is a symlink out of the pool is never a source", async () => {
  const reason = await neverASource("mission-seed-never-symlink-", (_m, slot) => {
    const elsewhere = tempDir("mission-seed-elsewhere-");
    rmrf(elsewhere);
    renameSync(slot.path, elsewhere);
    symlinkSync(elsewhere, slot.path);
  });
  assert.match(reason, /slot path is not an exact physical directory/);
});

test("a quarantined slot whose folder is gone is never a source", async () => {
  const reason = await neverASource("mission-seed-never-gone-", (_m, slot) => rmrf(slot.path));
  assert.match(reason, /slot path could not be physically verified/);
});

// A row quarantined by an earlier build still reads `current`, so the reason alone must refuse it.
for (const reason of [
  "startup found an interrupted prune with filesystem state still present",
  "worktree removal could not be verified",
  "slot belongs to a different Git common directory",
  "a Forget was cut off before its folder was gone",
]) {
  test(`a quarantined slot whose tree cannot be trusted is never a source: ${reason}`, async () => {
    const seen = await neverASource(`mission-seed-never-tree-${reason.length}-`, (_m, slot) => {
      db.prepare("UPDATE worktree_slots SET quarantine_reason = ? WHERE id = ?").run(reason, slot.id);
      rmrf(join(slot.path, "deps", "marker"));
    });
    assert.match(seen, new RegExp(`slot 1: its tree cannot be trusted as an install: ${reason}`));
  });
}

/** Real Git, except that a removal reports success and leaves part of the tree behind. */
class PartialRemovalGit extends NativeWorktreeGit {
  override async remove(_identity: Parameters<NativeWorktreeGit["remove"]>[0], path: string) {
    rmrf(join(path, "more"));
    return { ok: true as const, value: undefined };
  }
}

test("a removal that left part of a slot behind clears its install, so it never seeds", async () => {
  const fixture = repository("mission-seed-never-partial-removal-");
  const sources: string[] = [];
  const m = manager(claimWith(SEED), { cloneTree: recordingClone(sources), git: new PartialRemovalGit() }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 1, "partial");
  const slot = slotAt(m, 1);

  const removed = await m.removeSlot({ slotId: slot.id, allowDirty: true, allowUnmerged: true });
  assert.equal(removed.outcome, "outcomeUnknown", JSON.stringify(removed));
  const left = m.store.slot(slot.id)!;
  assert.deepEqual([left.state, left.quarantineReason], ["quarantined", "worktree removal could not be verified"]);
  assert.deepEqual([left.depsState, left.depsFingerprint, left.depsFingerprintSha], [null, null, null]);

  // A later relabel can rewrite the reason, and the install stays untrusted: only the row says so.
  assert.ok(m.store.requarantine(slot.id, QUARANTINE, null, Date.now(), left.version));
  const target = leased(await acquire(m, fixture.clone, fixture.sha, "partial:target"));
  assert.deepEqual(sources, [], "the partial tree was not cloned");
  assert.equal(m.store.slotTimings(target.lease.slotId).seed!.reason, "no idle sibling holds a current install");
  assert.equal(runCount(target.lease.path), 1, "the steps ran instead");
  await m.release(target.lease);
});

test("an interrupted removal clears the install before reconcile quarantines it", async () => {
  const fixture = repository("mission-seed-never-interrupted-removal-");
  const m = manager(claimWith(SEED), {}, 2);
  await warmPool(m, fixture.clone, fixture.sha, 1, "interrupted");
  const slot = slotAt(m, 1);
  assert.ok(m.store.markPruning(slot.id, slot.version, Date.now(), []));
  await m.reconcile();
  const left = m.store.slot(slot.id)!;
  assert.deepEqual(
    [left.state, left.quarantineReason, left.depsState],
    ["quarantined", "startup found an interrupted prune with filesystem state still present", null],
  );
});

test("a quarantined slot with a running claim is never a source", async () => {
  const fixture = repository("mission-seed-never-claim-");
  const sources: string[] = [];
  const m = manager(claimWith(SEED), { cloneTree: recordingClone(sources) }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 1, "claim");
  const slot = quarantineSlot(m, 1);
  const running = m.claims.register(slot.id, { kind: "task", key: "claim:running" }, Date.now())!;
  const target = leased(await acquire(m, fixture.clone, fixture.sha, "claim:target"));
  m.claims.unregister(slot.id, running);
  assert.deepEqual(sources, []);
  assert.equal(m.store.slotTimings(target.lease.slotId).seed!.outcome, "none");
  await m.release(target.lease);
});

test("a refused quarantined sibling gives way to the next one", async () => {
  const fixture = repository("mission-seed-quarantined-next-");
  const sources: string[] = [];
  const refused = { slotId: "" };
  const m = manager(claimWith(SEED), {
    cloneTree: recordingClone(sources),
    ownerReferenced: async (reference) => reference.slotId === refused.slotId,
  });
  await warmPool(m, fixture.clone, fixture.sha, 2, "next");
  const lower = quarantineSlot(m, 1);
  const best = quarantineSlot(m, 2);
  setDeps(lower.id, lower.depsFingerprint!, 1);
  setDeps(best.id, best.depsFingerprint!, 2);
  refused.slotId = best.id;

  const target = leased(await acquire(m, fixture.clone, fixture.sha, "next:target"));
  assert.deepEqual(sources, [join(lower.path, "deps"), join(lower.path, "more")]);
  const seed = m.store.slotTimings(target.lease.slotId).seed!;
  assert.deepEqual([seed.outcome, seed.sourceOrdinal, seed.sourceQuarantined], ["placed", lower.ordinal, true]);
  await assertNotHeld(m, best.id);
  await m.release(target.lease);
});

/**
 * Every condition is proven again under the lock, because the slots can change after they were
 * selected: `change` lands on the lower-ranked sibling while the best one is being proven.
 */
async function changedAfterSelection(
  prefix: string,
  change: (m: WorktreeManager, slot: ReturnType<typeof slotAt>) => void,
  expected: string,
): Promise<void> {
  const fixture = repository(prefix);
  const sources: string[] = [];
  let landing: (() => void) | null = null;
  const m = manager(claimWith(SEED), {
    cloneTree: recordingClone(sources),
    ownerReferenced: async () => {
      if (!landing) return false;
      landing();
      landing = null;
      return true;
    },
  });
  await warmPool(m, fixture.clone, fixture.sha, 2, "changed");
  const lower = quarantineSlot(m, 1);
  const best = quarantineSlot(m, 2);
  setDeps(lower.id, lower.depsFingerprint!, 1);
  setDeps(best.id, best.depsFingerprint!, 2);
  landing = () => change(m, lower);

  const target = leased(await acquire(m, fixture.clone, fixture.sha, "changed:target"));
  assert.deepEqual(sources, [], "the changed sibling was not cloned");
  const seed = m.store.slotTimings(target.lease.slotId).seed!;
  assert.equal(seed.outcome, "none");
  assert.equal(seed.reason, `no sibling could be held: slot 2: a live task owner references this slot; slot 1: ${expected}`);
  await m.release(target.lease);
}

test("a sibling that leaves its quarantine after selection is refused under its lock", async () => {
  await changedAfterSelection("mission-seed-changed-state-", (_m, slot) => {
    db.prepare("UPDATE worktree_slots SET state = 'available', quarantine_reason = NULL WHERE id = ?").run(slot.id);
  }, "it is no longer quarantined");
});

test("a sibling whose install changes after selection is refused under its lock", async () => {
  await changedAfterSelection("mission-seed-changed-install-", (_m, slot) => makeCold(slot.id), "its install no longer qualifies");
});

test("a sibling whose claim starts after selection is refused under its lock", async () => {
  await changedAfterSelection("mission-seed-changed-claim-", (m, slot) => {
    m.claims.register(slot.id, { kind: "task", key: "changed:claim" }, Date.now());
  }, "a dependency claim is running in it");
});

test("a seed passes over a sibling another operation has locked, without waiting for it", async () => {
  const fixture = repository("mission-seed-quarantined-busy-");
  const sources: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let inRecover!: () => void;
  const recovering = new Promise<void>((resolve) => {
    inRecover = resolve;
  });
  let holding = false;
  const m = manager(claimWith(SEED), {
    cloneTree: recordingClone(sources),
    ownerReferenced: async () => {
      if (holding) {
        inRecover();
        await gate;
      }
      return false;
    },
  }, 2);
  const slot = await quarantinedPool(m, fixture, 1, "busy");

  // A Recover stops at its owner read, holding the slot lock, and it is no seed.
  holding = true;
  let recoverEnded = false;
  const recover = m.recoverSlot({ slotId: slot.id, allowDirty: false, automatic: false }).then((result) => {
    recoverEnded = true;
    return result;
  });
  await recovering;
  holding = false;

  const target = leased(await within(acquire(m, fixture.clone, fixture.sha, "busy:target"), "the lease beside a locked sibling"));
  assert.equal(recoverEnded, false, "the Recover still holds the lock");
  assert.deepEqual(sources, [], "the locked sibling was not cloned");
  const seed = m.store.slotTimings(target.lease.slotId).seed!;
  assert.deepEqual([seed.outcome, seed.sourceOrdinal], ["none", null]);
  assert.equal(seed.reason, "no sibling could be held: slot 1: another operation holds its slot lock");
  assert.equal(runCount(target.lease.path), 1, "the steps ran instead");

  finish();
  await recover;
  await m.release(target.lease);
});

/** Real Git, except that listing registrations fails on both attempts while `failing` is set. */
class UnlistableGit extends NativeWorktreeGit {
  failing = false;
  override async list(identity: Parameters<NativeWorktreeGit["list"]>[0]) {
    return this.failing
      ? { ok: false as const, reason: "git worktree list timed out after 15 s, and after 30 s on retry", outcomeUnknown: true }
      : super.list(identity);
  }
}

test("every reconcile path skips a held source, and the pool's record names it", async () => {
  const fixture = repository("mission-seed-quarantined-reconcile-");
  const sources: string[] = [];
  const gated = gatedClone(sources);
  const git = new UnlistableGit();
  const m = manager(claimWith(SEED), { cloneTree: gated.clone, git }, 2);
  const source = await quarantinedPool(m, fixture, 1, "reconcile");
  const fields = quarantineFields(m, source.id);
  const pool = m.store.pools()[0]!;
  const acquiring = acquire(m, fixture.clone, fixture.sha, "reconcile:target");
  await untilCloning(gated, acquiring);

  const pass = async (label: string, record: RegExp): Promise<void> => {
    await within(m.reconcile(), label);
    const recorded = m.store.pool(pool.id)!.reconciliationError ?? "";
    assert.match(recorded, record, label);
    assert.match(recorded, /slot 1: skipped while a seed copies from it/, label);
    assert.deepEqual(quarantineFields(m, source.id), fields, label);
  };

  await pass("the ordinary pass", /slot 2: skipped while its dependency claim runs/);

  git.failing = true;
  await pass("a pass whose listing failed", /Git worktree registrations are unknown/);
  git.failing = false;

  const marker = join(pool.poolPath, WORKTREE_POOL_MARKER);
  const aside = `${marker}.aside`;
  renameSync(marker, aside);
  try {
    await pass("a pass whose marker is gone", /pool marker is missing, malformed, or belongs to another pool/);
  } finally {
    renameSync(aside, marker);
  }

  gated.open();
  await m.release(leased(await acquiring).lease);
});

test("automatic recovery leaves a held source alone, and clears it once the seed has ended", async () => {
  const fixture = repository("mission-seed-quarantined-recovery-");
  const sources: string[] = [];
  const gated = gatedClone(sources);
  const m = manager(claimWith(SEED), { cloneTree: gated.clone }, 2);
  await warmPool(m, fixture.clone, fixture.sha, 1, "recovery");
  // A reason automatic recovery clears, so only the hold keeps this pass away from it.
  const source = quarantineSlot(m, 1, "slot Git state is unknown");
  const fields = quarantineFields(m, source.id);
  const acquiring = acquire(m, fixture.clone, fixture.sha, "recovery:target");
  await untilCloning(gated, acquiring);

  await within(m.recoverQuarantines(), "an automatic recovery pass during the clone");
  assert.deepEqual(quarantineFields(m, source.id), fields);
  assert.equal(m.recoveryRefusal(m.store.slot(source.id)!), null, "the pass never tried it, so the card has no refusal to show");

  gated.open();
  const target = leased(await acquiring);
  await m.recoverQuarantines();
  assert.equal(slotAt(m, 1).state, "available", "the same pass clears it once nothing holds it");
  await m.release(target.lease);
});

test("a second seed never takes or waits on a source another seed holds", async () => {
  const fixture = repository("mission-seed-quarantined-second-");
  const sources: string[] = [];
  const gated = gatedClone(sources);
  const m = manager(claimWith(SEED), { cloneTree: gated.clone }, 3);
  const source = await quarantinedPool(m, fixture, 1, "second");

  const first = acquire(m, fixture.clone, fixture.sha, "second:first");
  await untilCloning(gated, first);
  // This one finishes while the first is held at its clone, so it cannot have waited for it.
  const second = leased(await acquire(m, fixture.clone, fixture.sha, "second:second"));
  const seed = m.store.slotTimings(second.lease.slotId).seed!;
  assert.deepEqual([seed.outcome, seed.sourceOrdinal], ["none", null]);
  assert.match(seed.reason ?? "", /slot 1: another seed is copying from it/);

  gated.open();
  const placed = leased(await first);
  assert.equal(m.store.slotTimings(placed.lease.slotId).seed!.sourceOrdinal, source.ordinal);
  await m.release(placed.lease);
  await m.release(second.lease);
});

test("a stale slot seeds from a quarantined sibling only on an exact match", async () => {
  const fixture = repository("mission-seed-quarantined-stale-");
  const claim = claimWith(SEED);
  const sources: string[] = [];
  const m = manager(claim, { cloneTree: recordingClone(sources) });
  await warmPool(m, fixture.clone, fixture.sha, 2, "stale");
  const next = advance(fixture, "lock.txt", "v2\n");
  const quarantined = quarantineSlot(m, 2);

  // The quarantined sibling holds the old commit's fingerprint, so it is no source.
  const inPlace = leased(await acquire(m, fixture.clone, next, "stale:in-place"));
  assert.equal(inPlace.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, []);
  assert.equal((await m.release(inPlace.lease)).outcome, "released");

  // Once it matches the new commit exactly, a stale slot takes it.
  const nextFingerprint = await fingerprintAt(fixture.clone, claim, next);
  setDeps(slotAt(m, 1).id, "c".repeat(64), 1);
  setDeps(quarantined.id, nextFingerprint, 1);
  const seeded = leased(await acquire(m, fixture.clone, next, "stale:seeded"));
  assert.equal(seeded.lease.path, slotAt(m, 1).path);
  assert.deepEqual(sources, [join(quarantined.path, "deps"), join(quarantined.path, "more")]);
  assert.equal(slotAt(m, 2).state, "quarantined");
  await m.release(seeded.lease);
});

test("a failed clone ends the hold, and the source is still quarantined", async () => {
  const fixture = repository("mission-seed-quarantined-failed-");
  const m = manager(claimWith(SEED), {
    cloneTree: async () => ({ outcome: "failed", reason: "this disk cannot clone" }),
  }, 2);
  const source = await quarantinedPool(m, fixture, 1, "failed");
  const fields = quarantineFields(m, source.id);

  const target = leased(await acquire(m, fixture.clone, fixture.sha, "failed:target"));
  const seed = m.store.slotTimings(target.lease.slotId).seed!;
  assert.deepEqual([seed.outcome, seed.sourceOrdinal, seed.sourceQuarantined], ["abandoned", source.ordinal, true]);
  assert.equal(runCount(target.lease.path), 1, "the steps ran");
  assert.deepEqual(quarantineFields(m, source.id), fields);
  assert.doesNotMatch(
    JSON.stringify(await m.repairSlot({ slotId: source.id })),
    /a seed is copying from this slot/,
    "the hold ended with the seed",
  );
  await m.release(target.lease);
});

test("a cold check tree can seed from a quarantined sibling too", async () => {
  const fixture = repository("mission-seed-quarantined-disposable-");
  const sources: string[] = [];
  const m = manager(claimWith(SEED), { cloneTree: recordingClone(sources) }, 2);
  const source = await quarantinedPool(m, fixture, 1, "disposable");
  const tree = tempDir("mission-seed-disposable-");
  rmrf(tree);
  gitIn(fixture.clone, "worktree", "add", "-q", "--detach", tree, fixture.sha);
  const claimed = await m.claimDisposableTree({
    repositoryPath: fixture.clone,
    path: tree,
    baseSha: fixture.sha,
    owner: { kind: "check", key: "disposable:check" },
  });
  assert.equal(claimed.kind, "succeeded", JSON.stringify(claimed));
  assert.deepEqual(sources, [join(source.path, "deps"), join(source.path, "more")]);
  assert.equal(slotAt(m, 1).state, "quarantined");
});
