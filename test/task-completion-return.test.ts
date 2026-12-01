// Fork-only (Disk reclaim, Slot resilience, Unit test hang fixes): the immediate worktree return
// on Complete, with its refusal backoff, refusal records and pending-return listing. Upstream
// rewrote test/task-worktree-return.test.ts around background retention (#1778); these tests
// moved here, with the fixture they were written against, in the 2026-11-28 sync, so that file
// stays upstream's.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkTask, mkSession } from "./helpers/session-fixture.ts";
import { mkLinkedWorktree, mkOriginAndClone } from "./helpers/git-fixture.ts";
import type { Session, Task } from "../src/shared/types.ts";
import type { TaskManagerStartupDeps } from "../src/server/tasks.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-task-completion-return-");
process.env.MISSION_HOME = home;
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { WorktreeTeardownError, teardownWorktree } = await import("../src/server/dispatcher.ts");
const { getTaskSessionClosure, openTaskSessionClosure, openDb, closeDb, taskOwesWorktreeReturn,
  CURRENT_DATABASE_SCHEMA_VERSION, listTaskWorktreeReturnRefusals } =
  await import("../src/server/db.ts");
after(() => rmSync(home, { recursive: true, force: true }));

function world(over: Partial<Task> = {}, observed = true, deps: TaskManagerStartupDeps = {}) {
  const registry = new Registry();
  for (const stale of registry.listTasks()) registry.removeTask(stale.id);
  const sessions = (registry as unknown as { sessions: Map<string, Session> }).sessions;
  const state = {
    occupancy: { status: "known", occupants: [] } as WorktreeOccupancy,
    unsafe: null as string | null,
    released: [] as string[],
    stopped: [] as string[],
    probed: [] as string[],
    duringProbe: null as (() => void) | null,
    partial: false,
    runtimeLive: false,
    archiveRefused: false,
    archived: false,
  };
  const manager = new TaskManager(registry, {
    resetWouldDestroyWork: async () => null,
    kill: async (session) => { state.stopped.push(session.id); return { ok: true }; },
  }, { handleFor: () => state.runtimeLive ? {} : null, taskLiveness: () => null } as never, undefined, {
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async () => {
      state.archived = true;
      return state.archiveRefused ? { ok: false, error: "archive unavailable" } : { ok: true };
    },
  }, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, state.occupancy])),
    returnBlocker: async (path) => {
      state.probed.push(path);
      state.duringProbe?.();
      return state.unsafe;
    },
    teardown: async (task, _legacy, _priority, _worktrees, guard) => {
      assert.ok(state.archived, "archives precede teardown");
      const paths = [task.worktreePath, ...(task.extraRepos ?? []).map((ref) => ref.worktreePath)].filter((path): path is string => Boolean(path));
      for (const path of paths) {
        const blocked = await guard?.(path);
        if (blocked) throw new Error(blocked);
        state.released.push(path);
        if (state.partial) throw new WorktreeTeardownError("second provider refused", [path]);
      }
    },
    ...deps,
  });
  if (observed) registry.applyDiscovery([]);
  const task = mkTask({ id: "return-task", status: "running", sessionId: "return-session",
    worktreePath: "/pool/one", provider: "mission", worktreeLeaseId: "lease-one", ...over });
  registry.upsertTask(task);
  const session = mkSession({ id: "return-session", cwd: "/pool/one", pid: undefined, terminals: [] });
  sessions.set(session.id, session);
  const remove = async () => {
    sessions.delete(session.id);
    registry.emit("event", { type: "session_remove", id: session.id });
    await manager.settleWorktreeReturns();
  };
  return { registry, manager, state, task, session, sessions, remove };
}

const extra = { repoRoot: "/repo/two", worktreePath: "/pool/two", branch: "task", provider: "mission" as const,
  worktreeLeaseId: "lease-two", baseSha: null, prUrl: null, prState: null, mergedAt: null };

test("partial completion return resets backed-off retries while retaining the secondary tree obligation", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const completed: Array<{ outcome: string; retryAt?: number }> = [];
  t.mock.method(console, "info", (message: string) => {
    if (!message.startsWith("[tasks] {")) return;
    const record = JSON.parse(message.slice("[tasks] ".length));
    if (record.event === "worktree_return_completed") completed.push(record);
  });
  const w = world({ sessionId: null, extraRepos: [extra] });
  w.sessions.clear();
  w.state.occupancy = { status: "unknown", reason: "scan unavailable" };
  await w.manager.complete(w.task.id, "finished");
  await w.manager.settleWorktreeReturns();
  assert.equal(completed.at(-1)?.retryAt, now + 30_000);
  now += 30_000;
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.equal(completed.length, 2);
  assert.equal(completed.at(-1)?.retryAt, now + 60_000);

  now += 60_000;
  w.state.occupancy = { status: "known", occupants: [] };
  w.state.partial = true;
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.equal(completed.length, 3);
  assert.equal(completed.at(-1)?.outcome, "retained");
  assert.equal(completed.at(-1)?.retryAt, now + 30_000, "partial progress resets the next delay, rather than doubling it to 120 seconds");
  assert.deepEqual(w.state.released, ["/pool/one"]);
  assert.equal(w.registry.getTask(w.task.id)?.worktreePath, null);
  assert.equal(w.registry.getTask(w.task.id)?.extraRepos[0]?.worktreePath, "/pool/two");
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), true);
  w.state.partial = false;
  now += 29_999;
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.equal(completed.length, 3, "no return before the reset delay expires");
  now++;
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.equal(completed.length, 4);
  assert.equal(completed.at(-1)?.outcome, "returned");
  assert.deepEqual(w.state.released, ["/pool/one", "/pool/two"]);
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), false);
});

test("a completion return that keeps being refused backs off instead of retrying every 30 seconds", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const info = t.mock.method(console, "info", () => {});
  const attempts = () => info.mock.calls
    .filter((call) => String(call.arguments[0]).includes("worktree_return_started")).length;
  const sweepAfter = async (ms: number) => {
    now += ms;
    await w.manager.sweepMissionSessionClosures();
    await w.manager.settleWorktreeReturns();
  };
  const w = world({ sessionId: null });
  w.sessions.clear();
  w.state.archiveRefused = true;
  await w.manager.complete(w.task.id, "finished");
  await w.manager.settleWorktreeReturns();
  assert.equal(attempts(), 1);
  await sweepAfter(30_001);
  assert.equal(attempts(), 2, "the first refusal retries after 30 seconds");
  await sweepAfter(30_001);
  assert.equal(attempts(), 2, "the second refusal doubles the wait");
  await sweepAfter(30_000);
  assert.equal(attempts(), 3);
  w.state.archiveRefused = false;
  await sweepAfter(120_001);
  assert.equal(attempts(), 4);
  assert.deepEqual(w.state.released, ["/pool/one"]);
});

test("a refused completion return records its first refusal and latest reason, and success clears them", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "info", () => {});
  const w = world({ sessionId: null });
  w.sessions.clear();
  const outcomes: number[] = [];
  w.manager.onWorktreeReturnOutcome(() => outcomes.push(now));
  const occupant = { pid: 4242, ppid: 1, startRaw: "", startMs: 0, command: "node vite", cwd: "/pool/one", knownOwner: null };
  w.state.occupancy = { status: "known", occupants: [occupant] };
  await w.manager.complete(w.task.id, "finished");
  await w.manager.settleWorktreeReturns();
  const first = now;
  assert.deepEqual(listTaskWorktreeReturnRefusals(), [{
    taskId: w.task.id,
    firstRefusedAt: first,
    refusal: { reason: "a process still uses a checkout: PID 4242 node vite", processes: [{ pid: 4242, command: "node vite" }] },
  }]);

  w.state.occupancy = { status: "unknown", reason: "ps timed out" };
  now += 30_001;
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.deepEqual(listTaskWorktreeReturnRefusals(), [{
    taskId: w.task.id,
    firstRefusedAt: first,
    refusal: { reason: "checkout occupancy is unknown: ps timed out", processes: [] },
  }], "a later refusal keeps the first time and replaces the reason");

  w.state.occupancy = { status: "known", occupants: [] };
  now += 60_001;
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.deepEqual(w.state.released, ["/pool/one"]);
  assert.deepEqual(listTaskWorktreeReturnRefusals(), [], "a successful return clears the refusal");
  assert.equal(outcomes.length, 3, "every outcome is announced");
});

test("a return refused by an occupant is listed as pending, and retryWorktreeReturn skips its backoff", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "info", () => {});
  const w = world({ sessionId: null });
  w.sessions.clear();
  w.state.occupancy = { status: "known", occupants: [{} as never] };
  await w.manager.complete(w.task.id, "finished");
  await w.manager.settleWorktreeReturns();
  assert.deepEqual(w.state.released, [], "the orphan process blocks the return");
  assert.deepEqual(w.manager.pendingWorktreeReturns(), [{ taskId: w.task.id, trees: [{ path: "/pool/one", leaseId: "lease-one" }] }]);

  // The clock has not moved, so the ordinary sweep is still inside the refusal backoff.
  w.state.occupancy = { status: "known", occupants: [] };
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.deepEqual(w.state.released, []);

  assert.equal(w.manager.retryWorktreeReturn(w.task.id), true);
  await w.manager.settleWorktreeReturns();
  assert.deepEqual(w.state.released, ["/pool/one"]);
  assert.deepEqual(w.manager.pendingWorktreeReturns(), []);
  assert.equal(w.manager.retryWorktreeReturn(w.task.id), false, "nothing is owed any more");
});

test("a completed task whose session closure is still open is not listed as a pending return", async () => {
  const w = world();
  await w.manager.complete(w.task.id, "shipped");
  assert.ok(getTaskSessionClosure(w.task.id), "the agent is still being taken down");
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), true);
  assert.deepEqual(w.manager.pendingWorktreeReturns(), [], "its processes are not orphans yet");
  assert.equal(w.manager.retryWorktreeReturn(w.task.id), false, "listing and retry agree");

  // Once the closure settles, an occupied checkout keeps the return owed and the task is listed.
  w.state.occupancy = { status: "known", occupants: [{} as never] };
  await w.remove();
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.equal(getTaskSessionClosure(w.task.id), null);
  assert.deepEqual(w.manager.pendingWorktreeReturns(), [{ taskId: w.task.id, trees: [{ path: "/pool/one", leaseId: "lease-one" }] }]);
});

test("reopening an attempt clears its completion-return obligation", async () => {
  const w = world({ sessionId: null }, false);
  w.sessions.clear();
  await w.manager.complete(w.task.id, "finished");
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), true);
  w.registry.upsertTask({ ...w.registry.getTask(w.task.id)!, status: "backlog", completedAt: null });
  assert.equal(openDb().prepare("SELECT count(*) AS n FROM task_worktree_returns").get()?.n, 0);
  w.registry.applyDiscovery([]);
  await w.manager.settleWorktreeReturns();
  assert.deepEqual(w.state.released, []);
});

for (const legacyClosure of [false, true]) {
  test(`upgrade preserves a legacy completed checkout${legacyClosure ? " with an old session-closure obligation" : ""}`, async (t) => {
    const { root, clone } = mkOriginAndClone("mission-legacy-complete-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = mkLinkedWorktree(clone, "harness/legacy", join(root, "task"));
    writeFileSync(join(path, "keep.txt"), "uncommitted legacy work\n");
    const w = world({ status: "done", completedAt: 123, repoRoot: clone, worktreePath: path,
      branch: "harness/legacy", provider: "git", worktreeLeaseId: null }, false, { teardown: teardownWorktree });
    w.sessions.clear();
    if (legacyClosure) openTaskSessionClosure(w.task.id, w.session.id, 123, 456);
    // Reopen a pre-feature schema: upgrading creates an empty obligation table, never
    // inferring destructive authorization from historical task status or session closure.
    openDb().exec("DROP TABLE IF EXISTS task_worktree_returns");
    openDb().exec(`PRAGMA user_version = ${CURRENT_DATABASE_SCHEMA_VERSION - 1}`);
    closeDb();
    openDb();
    assert.equal(taskOwesWorktreeReturn(w.task), false);
    w.registry.applyDiscovery([]);
    await w.manager.sweepMissionSessionClosures();
    await w.manager.settleWorktreeReturns();
    assert.equal(readFileSync(join(path, "keep.txt"), "utf8"), "uncommitted legacy work\n");
    assert.equal(w.registry.getTask(w.task.id)?.worktreePath, path);
    assert.equal(getTaskSessionClosure(w.task.id), null, "an old closure may settle without authorizing return");
  });
}

test("read-only Kill eligibility never reserves a dirty checkout against manual cleanup", async () => {
  const w = world();
  w.state.duringProbe = () => {
    assert.equal(w.manager.taskCleanupIsReserved(w.task.id), false);
    w.state.unsafe = "dirty checkout";
  };
  w.manager.prepareKilledSessionReturn(w.session)();
  await w.remove();
  assert.deepEqual(w.state.released, []);
});

for (const outcome of ["returned", "retained", "failed"] as const) {
  test(`worktree return records start and completion when ${outcome}`, async (t) => {
    const records: Array<Record<string, unknown>> = [];
    t.mock.method(console, "info", (message: string) => {
      if (message.startsWith("[tasks] {")) records.push(JSON.parse(message.slice("[tasks] ".length)));
    });
    const w = world({}, true, outcome === "failed" ? {
      occupancy: async () => { throw new Error("probe crashed"); },
    } : {});
    if (outcome === "retained") w.state.unsafe = "local work";
    w.manager.prepareKilledSessionReturn(w.session)();
    await w.remove();
    assert.deepEqual(records.map(({ event, taskId, reason, outcome: result }) => ({ event, taskId, reason, outcome: result })), [
      { event: "worktree_return_started", taskId: w.task.id, reason: "kill", outcome: undefined },
      { event: "worktree_return_completed", taskId: w.task.id, reason: "kill", outcome },
    ]);
    if (outcome !== "returned") assert.equal(typeof records[1]?.detail, "string");
  });
}

for (const observation of ["unknown", "occupied"] as const) {
 test(`${observation} completion returns back off from completion time, cap at thirty minutes, and recover`, async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let scans = 0;
  let blocked = true;
  const records: Array<Record<string, unknown>> = [];
  t.mock.method(console, "info", (message: string) => {
    if (message.startsWith("[tasks] {")) records.push(JSON.parse(message.slice("[tasks] ".length)));
  });
  const w = world({ sessionId: null }, true, {
    occupancy: async (paths) => {
      scans++;
      now += 1_000; // A slow observation must not spend its own retry delay.
      return new Map(paths.map((path) => [path, blocked
        ? observation === "unknown"
          ? { status: "unknown" as const, reason: "lsof timed out" }
          : { status: "known" as const, occupants: [{ pid: 99, ppid: 1, startRaw: "now", startMs: 1,
              command: "node dev-server", cwd: path, knownOwner: null }] }
        : { status: "known" as const, occupants: [] }]));
    },
  });
  w.sessions.clear();
  await w.manager.complete(w.task.id, "finished");
  await w.manager.settleWorktreeReturns();
  assert.match(String(records[1]?.detail), observation === "unknown" ? /lsof timed out/ : /PID 99 node dev-server/);
  assert.equal(records[1]?.retryAt, now + 30_000);
  for (const delay of [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]) {
    const before = scans;
    now += delay - 1;
    await w.manager.sweepMissionSessionClosures();
    await w.manager.settleWorktreeReturns();
    assert.equal(scans, before, `no scan before ${delay} ms`);
    now++;
    await w.manager.sweepMissionSessionClosures();
    await w.manager.settleWorktreeReturns();
    assert.equal(scans, before + 1);
  }
  blocked = false;
  now += 1_800_000;
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.deepEqual(w.state.released, ["/pool/one"]);
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), false);
});

}
