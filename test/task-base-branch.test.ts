import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkMuxHandle, mkSession, mkTask } from "./helpers/session-fixture.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import type { Session, Task } from "../src/shared/types.ts";
// Pure and browser-safe, so static imports cannot open the DB ahead of the home below.
import {
  DispatchSchema,
  McpCreateTaskV3Schema,
  McpPushTaskSchema,
  UpdateTaskSchema,
} from "../src/shared/protocol.ts";
import { TaskSourcesConfigSchema } from "../src/shared/task-source.ts";
import { tempDir } from "./temp-root.mjs";

// A task's optional base branch: stored on the row, accepted by the task API and MCP, checked
// against origin, followed by the worktree start point at dispatch and at reset, and named to
// the agent wherever it is asked to open a pull request. Every fixture repository has a
// second branch on its origin, `release/2.0`, one commit apart from `main`, so a start
// point on the wrong branch is a different commit rather than an accident of equal tips.

const home = tempDir("mission-base-branch-home-");
const repos = tempDir("mission-base-branch-repos-");
process.env.HARNESS_HOME = home;
process.env.HARNESS_WORKSPACE_DIRS = repos;
process.env.HARNESS_REPOS_CACHE_MS = "0";
// A binary that exists, so bin resolution is not what a dispatch below fails on.
process.env.MISSION_PI_BIN = "/bin/echo";

const { ensureToken } = await import("../src/server/auth.ts");
const { openDb, getTask } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
// MCP task creation checks the resolved workflow is selectable, and a ship task resolves to
// the kind's built-in default. These routes need nothing else from the manager.
const SELECTABLE_WORKFLOWS = {
  workflowSelectionBlock: () => null,
  localPlanPublication: () => null,
} as unknown as import("../src/server/workflows/manager.ts").WorkflowManager;
const { Dispatcher, resolveTaskBases } = await import("../src/server/dispatcher.ts");
const { resolveBaseBranch, freshRemoteBranchSha, parseLsRemoteBranchSha } =
  await import("../src/server/git/remote-default.ts");
const { resetPreview, resetToOrigin } = await import("../src/server/actions.ts");
const { clearStoredDefaultBaseBranches } = await import("../src/server/base-branch-backfill.ts");
const { withTaskKindContract } = await import("../src/server/task-contract.ts");
const { renderPrHandoff, renderSessionAction } = await import("../src/server/workflows/feedback.ts");
const { prBaseBranchFor } = await import("../src/server/workflows/context.ts");
const { setTaskSourcesConfig } = await import("../src/server/task-sources/config.ts");

const bin = tempDir("mission-base-branch-bin-");

after(() => {
  for (const dir of [home, repos, bin]) rmSync(dir, { recursive: true, force: true });
  delete process.env.MISSION_PI_BIN;
});

beforeEach(() => {
  openDb().exec("DELETE FROM tasks; DELETE FROM task_source_seen; DELETE FROM app_config;");
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" }).toString().trim();

interface Fixture {
  repo: string;
  mainTip: string;
  releaseTip: string;
}

/**
 * A checkout with a bare origin carrying `main` and `release/2.0`, the checkout itself
 * on `main`. Lives under the workspace dir so the task routes accept it as a repository.
 * `release: false` leaves `release/2.0` off origin, for a repository that lacks the base.
 */
function mkRepo(name: string, { release = true }: { release?: boolean } = {}): Fixture {
  const repo = join(repos, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "t@test");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "file.txt"), "main\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "main");
  const origin = join(repos, `${name}.git`);
  execFileSync("git", ["init", "-q", "--bare", origin]);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-qu", "origin", "main");
  git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  if (release) {
    git(repo, "checkout", "-qb", "release/2.0");
    writeFileSync(join(repo, "file.txt"), "windows\n");
    git(repo, "commit", "-qam", "windows");
    git(repo, "push", "-q", "origin", "release/2.0");
    git(repo, "checkout", "-q", "main");
  }
  return {
    repo: realpathSync(repo),
    mainTip: git(repo, "rev-parse", "main"),
    releaseTip: release ? git(repo, "rev-parse", "release/2.0") : "",
  };
}

// --- schemas ---

test("the task API and MCP schemas accept a base branch and refuse a malformed one", () => {
  const dispatch = { repoRoot: "/r", intent: "do it" };
  assert.equal(DispatchSchema.parse({ ...dispatch, baseBranch: " release/2.0 " }).baseBranch, "release/2.0");
  assert.equal(DispatchSchema.parse(dispatch).baseBranch, undefined, "omitted stays omitted");
  assert.equal(UpdateTaskSchema.parse({ baseBranch: null }).baseBranch, null, "null clears it");
  for (const bad of ["-delete", "refs/heads/main", "a..b", "has space", "x.lock", "a/", "feat:x", ""]) {
    assert.equal(DispatchSchema.safeParse({ ...dispatch, baseBranch: bad }).success, false, bad);
    assert.equal(UpdateTaskSchema.safeParse({ baseBranch: bad }).success, false, bad);
  }

  const mcp = { env: {}, cwd: "/r", repoRoot: "/r" };
  const ticket = McpCreateTaskV3Schema.parse({ ...mcp, title: "T", intent: "I", baseBranch: "release/2.0" });
  assert.equal("baseBranch" in ticket && ticket.baseBranch, "release/2.0");
  // The adoption half is strict and creates nothing, so a base branch beside it is refused.
  assert.equal(McpCreateTaskV3Schema.safeParse({ ...mcp, adoptTaskId: "t", baseBranch: "release/2.0" }).success, false);
  const push = { env: {}, cwd: "/r", taskId: "t" };
  assert.equal(McpPushTaskSchema.parse({ ...push, baseBranch: "release/2.0" }).baseBranch, "release/2.0");
});

// --- origin probes ---

test("a base branch is accepted only when it exists on the repository's origin", async () => {
  const { repo, releaseTip } = mkRepo("probe");
  assert.deepEqual(await resolveBaseBranch(repo, "release/2.0"), { ok: true, baseBranch: "release/2.0" });
  // Origin's own default is stored as null, so a set base always means a non-default one.
  assert.deepEqual(await resolveBaseBranch(repo, "main"), { ok: true, baseBranch: null });
  const gone = await resolveBaseBranch(repo, "release/gone");
  assert.match(gone.ok ? "" : gone.error, /base branch release\/gone does not exist on .*'s origin/);
  const local = join(repos, "local-only");
  execFileSync("git", ["init", "-q", local]);
  const originless = await resolveBaseBranch(local, "main");
  assert.match(originless.ok ? "" : originless.error, /needs an origin remote/);

  const fresh = await freshRemoteBranchSha(repo, "release/2.0");
  assert.deepEqual(fresh, { ok: true, value: releaseTip });
  const freshGone = await freshRemoteBranchSha(repo, "release/gone");
  assert.equal(freshGone.ok, false);
});

test("ls-remote parsing takes the exact branch, not one that merely ends with its name", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const out = `${a}\trefs/heads/x/refs/heads/next\n${b}\trefs/heads/next\n`;
  assert.equal(parseLsRemoteBranchSha(out, "next"), b);
  assert.equal(parseLsRemoteBranchSha(out, "other"), null);
});

test("resolveTaskBases starts the primary from its base branch and leaves attached repos on their default", async () => {
  const branchCalls: Array<[string, string]> = [];
  const bases = await resolveTaskBases(
    { primary: "/a", primaryBranch: "release/2.0", extras: ["/b"] },
    null,
    async (root) => `default:${root}`,
    async (root, branch) => {
      branchCalls.push([root, branch]);
      return `branch:${root}:${branch}`;
    },
  );
  assert.deepEqual(bases, { primary: "branch:/a:release/2.0", extras: ["default:/b"] });
  assert.deepEqual(branchCalls, [["/a", "release/2.0"]]);
  // No base branch: exactly the default, as before.
  const plain = await resolveTaskBases({ primary: "/a", extras: [] }, null, async (root) => `default:${root}`);
  assert.deepEqual(plain, { primary: "default:/a", extras: [] });
});

test("a pinned base commit outranks the task's base branch, which is then never resolved", async () => {
  const resolved: string[] = [];
  const bases = await resolveTaskBases(
    { primary: "/a", primaryBranch: "release/2.0", extras: [] },
    "f".repeat(40),
    async (root) => {
      resolved.push(`default:${root}`);
      return `default:${root}`;
    },
    async (root, branch) => {
      resolved.push(`branch:${root}:${branch}`);
      return `branch:${root}:${branch}`;
    },
  );
  assert.deepEqual(bases, { primary: "f".repeat(40), extras: [] });
  assert.deepEqual(resolved, [], "neither the branch nor the default is consulted for a pinned primary");
});

// --- dispatch ---

function dispatchingTask(id: string, repoRoot: string, baseBranch: string | null): Task {
  return mkTask({
    id, status: "dispatching", agent: "pi", kind: "ship", repoRoot, baseBranch,
    title: id, intent: "Build it",
  });
}

function piDispatcher(registry: InstanceType<typeof Registry>, launched: { cwd: string; argv: string[] }[]) {
  return new Dispatcher(registry, undefined, {
    resolveRuntime: () => "terminal",
    // Every dispatch needs Mission's operator-input tools since upstream #1924, and Pi carries
    // them through its installed extension, as upstream's own Pi fixtures declare.
    piExtensionInstalled: () => true,
    missionMcpDescriptor: async () => null,
    // The fork's intent tools still ride the Mission MCP bundle, and a unit shard has no built
    // dist/, so answer the bundle check the way upstream's dispatcher fixtures do.
    verifyMissionMcpTools: async () => ({ ok: true }),
    spawn: async (label, _short, cwd, _bin, args) => {
      launched.push({ cwd, argv: [...(args ?? [])] });
      registry.applyDiscovery([{
        syntheticId: `${label}-session`, agent: "pi", name: label, nameSource: "process",
        cwd, gitBranch: null, gitRoot: cwd, repoRoot: cwd, pid: 4000 + launched.length,
        tty: `tty-${label}`, startedAt: Date.now(),
        terminals: [mkMuxHandle({ session: label, paneId: `%${4000 + launched.length}` })],
      }]);
      // Upstream binds only the worker its spawn names, so the home carries the pane's resource.
      return { homeName: label, homeBackend: "tmux", terminalResourceId: `multiplexer:tmux:${label}` };
    },
  });
}

test("dispatch starts a task with a base branch from origin/<base>, and tells the agent where to open its PR", async () => {
  const { repo, mainTip, releaseTip } = mkRepo("dispatch-base");
  const registry = new Registry();
  registry.upsertTask(dispatchingTask("based", repo, "release/2.0"));
  const launched: { cwd: string; argv: string[] }[] = [];
  await piDispatcher(registry, launched).dispatch("based");

  const task = registry.getTask("based")!;
  assert.equal(task.status, "running", task.error ?? "dispatch failed");
  assert.equal(task.baseSha, releaseTip);
  assert.equal(git(task.worktreePath!, "rev-parse", "HEAD"), releaseTip);
  assert.notEqual(releaseTip, mainTip);
  const prompt = launched[0]!.argv.join("\n");
  assert.match(prompt, /## Base branch/);
  assert.match(prompt, /-f base=release\/2\.0 /);
});

test("dispatch refuses a base branch origin no longer has, before anything is provisioned", async () => {
  const { repo } = mkRepo("dispatch-gone");
  const registry = new Registry();
  registry.upsertTask(dispatchingTask("gone", repo, "release/gone"));
  const launched: { cwd: string; argv: string[] }[] = [];
  await piDispatcher(registry, launched).dispatch("gone");

  const task = registry.getTask("gone")!;
  assert.equal(task.status, "backlog", "a ship task goes back to the backlog with the reason");
  assert.match(task.error ?? "", /base branch release\/gone does not exist on origin/);
  assert.equal(task.worktreePath, null);
  assert.equal(launched.length, 0);
});

// --- reset ---

function sessionAt(cwd: string, id = "s1"): Session {
  // No pane: these resets never clear context, so nothing here may be typed anywhere.
  return mkSession({ id, cwd, gitBranch: null, terminals: [], tty: null });
}

test("a reset for a task with a base branch lands on origin/<base>; without one, on origin's default", async () => {
  const { repo, mainTip, releaseTip } = mkRepo("reset-base");
  const wt = join(repos, "reset-base-wt");
  git(repo, "worktree", "add", "-q", "--detach", wt, mainTip);

  const preview = await resetPreview(sessionAt(wt), "release/2.0");
  assert.equal(preview.ok, true, preview.error ?? "");
  assert.equal(preview.target, "origin/release/2.0");

  const based = await resetToOrigin(sessionAt(wt), false, undefined, undefined, undefined, "release/2.0");
  assert.equal(based.ok, true, based.error ?? "");
  assert.equal(git(wt, "rev-parse", "HEAD"), releaseTip);

  const plain = await resetToOrigin(sessionAt(wt), false);
  assert.equal(plain.ok, true, plain.error ?? "");
  assert.equal(git(wt, "rev-parse", "HEAD"), mainTip);

  const gone = await resetToOrigin(sessionAt(wt), false, undefined, undefined, undefined, "release/gone");
  assert.equal(gone.ok, false);
  assert.match(gone.error ?? "", /base branch release\/gone does not exist on origin/);
  assert.equal(git(wt, "rev-parse", "HEAD"), mainTip, "a refused reset moves nothing");
});

// --- routes ---

function appFor(registry = new Registry()) {
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, reviews: {} as ReviewManager, tasks, queues: {} as QueueManager, workflows: SELECTABLE_WORKFLOWS });
  const api = (path: string, body: Record<string, unknown>) => app.request(path, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const mcp = (path: string, body: Record<string, unknown>) => app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": ensureToken() },
    body: JSON.stringify({ env: {}, ...body }),
  });
  return { app, api, mcp, registry, tasks };
}

test("creating a task stores its base branch, and one origin lacks is refused with nothing created", async () => {
  const { repo } = mkRepo("route-create");
  const { api } = appFor();
  const ok = await api("/api/tasks", { repoRoot: repo, title: "Port it", intent: "Port it", backlog: true, workflowId: null, baseBranch: "release/2.0" });
  assert.equal(ok.status, 200, await ok.clone().text());
  const created = (await ok.json()) as Task;
  assert.equal(created.baseBranch, "release/2.0");
  assert.equal(getTask(created.id)?.baseBranch, "release/2.0", "persisted on the row");

  const plain = (await (await api("/api/tasks", { repoRoot: repo, title: "Plain", intent: "Plain", backlog: true, workflowId: null })).json()) as Task;
  assert.equal(plain.baseBranch, null, "no base branch means origin's default");
  const named = (await (await api("/api/tasks", { repoRoot: repo, title: "Named", intent: "Named", backlog: true, workflowId: null, baseBranch: "main" })).json()) as Task;
  assert.equal(named.baseBranch, null, "naming origin's default stores the default");

  const before = openDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
  const refused = await api("/api/tasks", { repoRoot: repo, title: "Port it", intent: "Port it", backlog: true, workflowId: null, baseBranch: "release/gone" });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /base branch release\/gone does not exist/);
  const afterCount = openDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
  assert.equal(afterCount.n, before.n);
});

test("editing a task sets, refuses, and clears its base branch", async () => {
  const { repo } = mkRepo("route-update");
  const { api } = appFor();
  const task = (await (await api("/api/tasks", { repoRoot: repo, title: "Edit me", intent: "Edit me", backlog: true, workflowId: null })).json()) as Task;

  const set = await api(`/api/tasks/${task.id}/update`, { baseBranch: "release/2.0" });
  assert.equal(set.status, 200, await set.clone().text());
  assert.equal(getTask(task.id)?.baseBranch, "release/2.0");

  const refused = await api(`/api/tasks/${task.id}/update`, { baseBranch: "release/gone" });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /does not exist/);
  assert.equal(getTask(task.id)?.baseBranch, "release/2.0", "a refused edit changes nothing");

  const cleared = await api(`/api/tasks/${task.id}/update`, { baseBranch: null });
  assert.equal(cleared.status, 200);
  assert.equal(getTask(task.id)?.baseBranch, null);

  await api(`/api/tasks/${task.id}/update`, { baseBranch: "release/2.0" });
  const toDefault = await api(`/api/tasks/${task.id}/update`, { baseBranch: "main" });
  assert.equal(toDefault.status, 200, await toDefault.clone().text());
  assert.equal(getTask(task.id)?.baseBranch, null, "editing it to origin's default clears it");
});

test("the startup pass returns a legacy row stored with origin's default to the default", async () => {
  const { repo } = mkRepo("route-backfill");
  const { api, tasks } = appFor();
  const filed = async (title: string, baseBranch: string) =>
    (await (await api("/api/tasks", { repoRoot: repo, title, intent: title, backlog: true, workflowId: null, baseBranch })).json()) as Task;
  const legacy = await filed("Legacy", "release/2.0");
  const kept = await filed("Kept", "release/2.0");
  // Written past the route, the way a row from before the normalization reads.
  assert.equal((await tasks.update(legacy.id, { baseBranch: "main" })).ok, true);
  assert.equal(getTask(legacy.id)?.baseBranch, "main");

  assert.deepEqual(await clearStoredDefaultBaseBranches(tasks), [legacy.id]);
  assert.equal(getTask(legacy.id)?.baseBranch, null);
  assert.equal(getTask(kept.id)?.baseBranch, "release/2.0");
});

test("moving a task that keeps a base branch to a repository whose origin lacks it is refused", async () => {
  const { repo } = mkRepo("route-move-from");
  const { repo: bare } = mkRepo("route-move-to", { release: false });
  const { repo: also } = mkRepo("route-move-ok");
  const { api } = appFor();
  const task = (await (await api("/api/tasks", {
    repoRoot: repo, title: "Move me", intent: "Move me", backlog: true, workflowId: null,
    baseBranch: "release/2.0",
  })).json()) as Task;

  // The patch names only the repository; the base it keeps is what has to exist there.
  const refused = await api(`/api/tasks/${task.id}/update`, { repoRoot: bare });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /base branch release\/2\.0 does not exist/);
  assert.equal(getTask(task.id)?.repoRoot, repo, "a refused move changes nothing");
  assert.equal(getTask(task.id)?.baseBranch, "release/2.0");

  const moved = await api(`/api/tasks/${task.id}/update`, { repoRoot: also });
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.equal(getTask(task.id)?.repoRoot, also);
});

test("MCP create_task files a task with a base branch through the v3 route, and refuses one origin lacks", async () => {
  const { repo } = mkRepo("route-mcp");
  const { mcp } = appFor();
  const body = { cwd: repo, repoRoot: repo, title: "Windows ticket", intent: "Port it" };
  const ok = await mcp("/mcp/v3/tasks", { ...body, baseBranch: "release/2.0" });
  assert.equal(ok.status, 200, await ok.clone().text());
  const created = (await ok.json()) as Task;
  assert.equal(created.baseBranch, "release/2.0");
  assert.equal(created.status, "backlog");

  const refused = await mcp("/mcp/v3/tasks", { ...body, baseBranch: "release/gone" });
  assert.equal(refused.status, 400);

  const named = await mcp("/mcp/v3/tasks", { ...body, title: "Default ticket", baseBranch: "main" });
  assert.equal(named.status, 200, await named.clone().text());
  const onDefault = (await named.json()) as Task;
  assert.equal(onDefault.baseBranch, null, "naming origin's default stores the default");
  assert.equal(getTask(onDefault.id)?.baseBranch, null);
});

test("the MCP client sends a base branch only to the routes that refuse what they do not know", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url)), "utf8");
  const create = source.slice(
    source.indexOf('server.registerTool(\n  "create_task"'),
    source.indexOf('server.registerTool(\n  "list_backlog_tasks"'),
  );
  // v2 would strip it and file the task on the default branch; v3 is strict. The base branch
  // is one of the configuration fields, and any of them routes the call to v3.
  assert.match(create, /\.\.\.McpTaskConfigurationSchema\.shape/);
  assert.match(create, /Object\.keys\(configuration\)\.length > 0\s*\? "\/mcp\/v3\/tasks"/);
  assert.match(create, /\.\.\.configuration,\n\s+adoptTaskId,\n\s+\}\);/);
  const push = source.slice(source.indexOf('server.registerTool(\n  "push_task"'));
  assert.match(push, /sourceId,\n\s+baseBranch,\n\s+\}\);/);
});

test("MCP push_task sets the task's base branch before mirroring it, and refuses one origin lacks", async () => {
  const { repo } = mkRepo("route-push");
  const gh = join(bin, "gh");
  writeFileSync(gh, "#!/bin/sh\necho https://github.com/acme/demo/issues/7\n");
  chmodSync(gh, 0o755);
  process.env.MISSION_GH_BIN = gh;
  setTaskSourcesConfig(TaskSourcesConfigSchema.parse({
    // Named, because this checkout's origin is a local bare repository (the base-branch probes
    // need one), so a blank Repository has no GitHub remote to resolve through.
    sources: [{ id: "src-gh", kind: "github-issues", label: "demo issues", repoRoot: repo, config: { repo: "acme/demo" } }],
  }));
  try {
    const registry = new Registry();
    registry.applyDiscovery([{
      syntheticId: "filer", agent: "claude", name: "filer", nameSource: "process", cwd: repo,
      gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 101, tty: null, terminals: [], startedAt: Date.now(),
    }]);
    registry.applyHook({
      agent: "claude", event: "Stop", sessionId: "filer-agent", cwd: repo, transcriptPath: null, env: {},
    });
    const session = registry.snapshot().sessions.find((s) => s.name === "filer")!;
    const { mcp } = appFor(registry);
    const filed = await mcp("/mcp/v3/tasks", {
      sessionId: "filer-agent", cwd: repo, repoRoot: repo, title: "Ticket", intent: "Port it",
      dependsOnCurrentSession: true,
    });
    assert.equal(filed.status, 200, await filed.clone().text());
    const ticket = (await filed.json()) as Task;
    assert.ok(ticket.dependencies.some((edge) => edge.type === "session" && edge.sessionId === session.id));

    const push = (baseBranch: string) =>
      mcp("/mcp/push-task", { sessionId: "filer-agent", cwd: repo, taskId: ticket.id, baseBranch });
    const refused = await push("release/gone");
    assert.equal(refused.status, 400);
    assert.equal(getTask(ticket.id)?.source, null, "a refused base publishes nothing");

    const ok = await push("release/2.0");
    assert.equal(ok.status, 200, await ok.clone().text());
    const pushed = getTask(ticket.id)!;
    assert.equal(pushed.baseBranch, "release/2.0");
    assert.equal(pushed.source?.sourceId, "src-gh");

    // Naming origin's default returns the task to it: stored as null, not as "main".
    const toDefault = await push("main");
    assert.equal(toDefault.status, 200, await toDefault.clone().text());
    const onDefault = getTask(ticket.id)!;
    assert.equal(onDefault.baseBranch, null, "naming origin's default stores the default");
    // Already on the default, so naming it again writes nothing.
    const again = await push("main");
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(getTask(ticket.id)?.baseBranch, null);
    assert.equal(getTask(ticket.id)?.updatedAt, onDefault.updatedAt, "an unchanged base is not rewritten");
  } finally {
    delete process.env.MISSION_GH_BIN;
    setTaskSourcesConfig(TaskSourcesConfigSchema.parse({ sources: [] }));
  }
});

test("the reset route and its preview land on the base branch of the task the session runs", async () => {
  const { repo, mainTip, releaseTip } = mkRepo("route-reset");
  const wt = join(repos, "route-reset-wt");
  git(repo, "worktree", "add", "-q", "--detach", wt, mainTip);
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "runner", agent: "claude", name: "runner", nameSource: "process", cwd: realpathSync(wt),
    gitBranch: null, gitRoot: realpathSync(wt), repoRoot: repo, pid: 202, tty: null, terminals: [], startedAt: Date.now(),
  }]);
  const session = registry.snapshot().sessions.find((s) => s.name === "runner")!;
  registry.upsertTask(mkTask({
    id: "running-based", status: "running", repoRoot: repo, baseBranch: "release/2.0",
    sessionId: session.id, worktreePath: realpathSync(wt),
  }));
  const { app } = appFor(registry);
  const res = await app.request(`/api/sessions/${session.id}/reset/preview`, {
    headers: { host: "127.0.0.1:7317" },
  });
  const preview = (await res.json()) as { ok: boolean; target: string | null; error: string | null };
  assert.equal(preview.ok, true, preview.error ?? "");
  assert.equal(preview.target, "origin/release/2.0");

  assert.equal(git(wt, "rev-parse", "HEAD"), mainTip);
  const reset = await app.request(`/api/sessions/${session.id}/reset`, {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ clear: false }),
  });
  assert.equal(reset.status, 200, await reset.clone().text());
  assert.equal(git(wt, "rev-parse", "HEAD"), releaseTip);
});

test("the Diff view measures a task's work from its base branch, and from origin's default without one", async () => {
  const { repo, releaseTip } = mkRepo("route-diff");
  const wt = join(repos, "route-diff-wt");
  git(repo, "worktree", "add", "-q", "-b", "feat/port", wt, releaseTip);
  writeFileSync(join(wt, "feature.txt"), "feature\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-qm", "feature");
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "differ", agent: "claude", name: "differ", nameSource: "process", cwd: realpathSync(wt),
    gitBranch: null, gitRoot: realpathSync(wt), repoRoot: repo, pid: 203, tty: null, terminals: [], startedAt: Date.now(),
  }]);
  const session = registry.snapshot().sessions.find((s) => s.name === "differ")!;
  const task = mkTask({
    id: "running-diff", status: "running", repoRoot: repo, baseBranch: "release/2.0",
    sessionId: session.id, worktreePath: realpathSync(wt),
  });
  registry.upsertTask(task);
  const { app } = appFor(registry);
  const diffOf = async () => (await (await app.request(`/api/sessions/${session.id}/diff`, {
    headers: { host: "127.0.0.1:7317" },
  })).json()) as { ok: boolean; base: string | null; filesChanged: number; patch: string; error: string | null };

  const based = await diffOf();
  assert.equal(based.ok, true, based.error ?? "");
  assert.equal(based.base, "release/2.0");
  assert.equal(based.filesChanged, 1);
  assert.match(based.patch, /feature\.txt/);
  assert.doesNotMatch(based.patch, /file\.txt/, "the base branch's own change is not this task's");

  // Unchanged without a base: origin's default, which counts the release branch's commit too.
  registry.upsertTask({ ...task, baseBranch: null });
  const plain = await diffOf();
  assert.equal(plain.ok, true, plain.error ?? "");
  assert.equal(plain.base, "main");
  assert.equal(plain.filesChanged, 2);
  assert.match(plain.patch, /file\.txt/);
});

test("handing a shelved task with a base branch to a running agent resets its checkout onto origin/<base>", async () => {
  const { repo, mainTip, releaseTip } = mkRepo("assign-reset");
  const registry = new Registry();
  registry.applyDiscovery([{
    syntheticId: "idle-agent", agent: "claude", name: "idle-agent", nameSource: "process", cwd: repo,
    gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 303, tty: "ttys3", terminals: [], startedAt: 0,
  }]);
  registry.applyHook({
    agent: "claude", event: "Stop", sessionId: "idle-agent-session", cwd: repo, transcriptPath: null, env: {},
  });
  const session = registry.snapshot().sessions.find((s) => s.name === "idle-agent")!;
  assert.equal(session.state, "idle");
  registry.upsertTask(mkTask({
    id: "assign-based", status: "backlog", repoRoot: repo, baseBranch: "release/2.0",
  }));
  assert.equal(git(repo, "rev-parse", "HEAD"), mainTip);

  // The REAL reset runs: no `reset` seam. The fixture has no pane, so the context clear cannot
  // be confirmed and the handover then stops - after the checkout has moved, which is what this
  // pins (`task-assign.test.ts` pins the same shape for a task with no base).
  const res = await new TaskManager(registry).assign("assign-based", session.id, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
  });
  assert.equal(git(repo, "rev-parse", "HEAD"), releaseTip);
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /clear/);
});

// --- what the agent is told ---

test("the delivered contract names the base branch only when the task has one", () => {
  const based = withTaskKindContract(mkTask({ kind: "ship", baseBranch: "release/2.0" }), "Build it");
  assert.match(based, /This task's base branch is `release\/2\.0`/);
  assert.match(based, /-f base=release\/2\.0 /);
  assert.doesNotMatch(based, /primary repository only/);
  const plain = withTaskKindContract(mkTask({ kind: "ship" }), "Build it");
  assert.doesNotMatch(plain, /Base branch/);
});

test("a workflow binding's PR base is the task's for its primary repository, and the default for an attached one", () => {
  const task = { baseBranch: "release/2.0", repoRoot: "/repo" };
  assert.equal(prBaseBranchFor(task, ""), "release/2.0", "an empty root is the session's own checkout");
  assert.equal(prBaseBranchFor(task, "/repo"), "release/2.0");
  assert.equal(prBaseBranchFor(task, "/attached"), null);
  assert.equal(prBaseBranchFor({ baseBranch: null, repoRoot: "/repo" }, ""), null);
  assert.equal(prBaseBranchFor(undefined, ""), null);
});

test("the workflow pull-request packets name the base branch the PR opens against", () => {
  const handoff = renderPrHandoff({
    workflowName: "Review", workflowVersion: 1, runId: "run-1", originalGoal: "Port it",
    skillCommand: "/mission-pull-request", workflowEvidence: false, repoRoot: null,
    baseBranch: "release/2.0",
  });
  assert.match(handoff.payload, /Base branch: release\/2\.0 - open the pull request against it \(repo=.* gh api "repos\/\$repo\/pulls" .* -f base=release\/2\.0 /);
  const plain = renderPrHandoff({
    workflowName: "Review", workflowVersion: 1, runId: "run-1", originalGoal: "Port it",
    skillCommand: "/mission-pull-request", workflowEvidence: false, repoRoot: null,
  });
  assert.doesNotMatch(plain.payload, /Base branch/);

  const action = renderSessionAction({
    origin: { kind: "run", workflowName: "Review", workflowVersion: 1, runId: "run-1", repoRoot: null },
    actionName: "Pull Request", promptMarkdown: "Open the PR.", skillCommand: null,
    workflowEvidence: false, pullRequestGrant: true, baseBranch: "release/2.0",
  });
  assert.ok(action.ok);
  assert.match(action.payload, /-f base=release\/2\.0 /);
  const other = renderSessionAction({
    origin: { kind: "run", workflowName: "Review", workflowVersion: 1, runId: "run-1", repoRoot: null },
    actionName: "Tidy", promptMarkdown: "Tidy up.", skillCommand: null,
    workflowEvidence: false, pullRequestGrant: false, baseBranch: "release/2.0",
  });
  assert.ok(other.ok);
  assert.doesNotMatch(other.payload, /Base branch/, "an action that opens no PR is not told where one goes");
});
