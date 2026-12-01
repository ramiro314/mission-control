// Fork-only (Disk reclaim): what the orphan-process report reads from a completed task. A
// completed task's trees go to upstream's retention (#1778): `worktrees.taskRetentionDays`, 30 days
// by default, or seven with the Seven-day worktree cleanup preview on. The fork dropped its
// immediate return on Complete in the 2026-11-28 sync, decision D1. Until retention adopts the
// return on an owner-free observation, `pendingWorktreeReturns` lists the task, so a process
// left in its trees is reported as an orphan.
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
const { teardownWorktree } = await import("../src/server/dispatcher.ts");
const { getTaskSessionClosure, openTaskSessionClosure, openDb, closeDb, taskOwesWorktreeReturn,
  CURRENT_DATABASE_SCHEMA_VERSION } =
  await import("../src/server/db.ts");
after(() => rmSync(home, { recursive: true, force: true }));

function world(over: Partial<Task> = {}, observed = true, deps: TaskManagerStartupDeps = {}) {
  const registry = new Registry();
  for (const stale of registry.listTasks()) registry.removeTask(stale.id);
  const sessions = (registry as unknown as { sessions: Map<string, Session> }).sessions;
  const state = {
    occupancy: { status: "known", occupants: [] } as WorktreeOccupancy,
    released: [] as string[],
  };
  const manager = new TaskManager(registry, {
    resetWouldDestroyWork: async () => null,
    kill: async () => ({ ok: true }),
  }, { handleFor: () => null, taskLiveness: () => null } as never, undefined, {
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async () => ({ ok: true }),
  }, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, state.occupancy])),
    returnBlocker: async () => null,
    // Records any release, so a test can show Complete returned nothing.
    teardown: async (task) => {
      for (const ref of [task.worktreePath, ...(task.extraRepos ?? []).map((extra) => extra.worktreePath)]) {
        if (ref) state.released.push(ref);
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

test("a completed task whose session closure is still open is not listed as a pending return", async () => {
  const w = world();
  await w.manager.complete(w.task.id, "shipped");
  assert.ok(getTaskSessionClosure(w.task.id), "the agent is still being taken down");
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), true);
  assert.deepEqual(w.manager.pendingWorktreeReturns(), [], "its processes are not orphans yet");

  // Once the closure settles, the return stays owed for retention and the task is listed.
  // Occupancy stays owner-free, so a return on Complete would release the checkout here.
  await w.remove();
  await w.manager.sweepMissionSessionClosures();
  await w.manager.settleWorktreeReturns();
  assert.equal(getTaskSessionClosure(w.task.id), null);
  assert.deepEqual(w.state.released, [], "Complete returns nothing; retention adopts the checkout");
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), true);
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
