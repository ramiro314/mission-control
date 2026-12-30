import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { claudeSdkSpec } from "../src/server/harness/claude/sdk.ts";
import { createClaudeSdkQuery, defaultClaudeSdkDeps, startClaudeQuery } from "../src/server/harness/claude/sdk-deps.ts";
import type { SessionScope } from "../src/server/platform/session-scope.ts";
import { reapSessionLeftovers } from "../src/server/sdk/session-leftovers.ts";
import { tempDir } from "./temp-root.mjs";

test("the real Claude SDK transport exposes its child lifetime and still drains on stop", { timeout: 15_000 }, async (t) => {
  const root = tempDir("mission-sdk-process-");
  let childPid: number | null = null;
  t.after(() => {
    if (childPid) { try { process.kill(childPid, "SIGKILL"); } catch { /* Already reaped. */ } }
    rmSync(root, { recursive: true, force: true });
  });
  const executable = join(root, "fake-claude.mjs");
  writeFileSync(executable, `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("pid", String(process.pid));
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") emit({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: {}
  } });
  if (frame.type === "user") {
    emit({ type: "system", subtype: "init", session_id: "process-proof", model: "fake" });
    emit({ type: "result", subtype: "success", session_id: "process-proof", is_error: false });
  }
});
lines.on("close", () => { writeFileSync("drained", "stdin closed"); process.exit(0); });
`);
  const handle = await claudeSdkSpec({ ...defaultClaudeSdkDeps, executable: async () => executable,
    env: () => ({ PATH: process.env.PATH }) }).launch({ sessionId: "sdk:process-proof", cwd: root, stateHome: root,
    prompt: "fixture only", model: null, effort: null, permissionMode: null,
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null });
  childPid = handle.recoveryProcessId ?? null;
  for await (const event of handle.events) {
    if (event.kind === "bound") break;
    assert.notEqual(event.kind, "exited");
  }
  assert.equal(childPid, Number(readFileSync(join(root, "pid"), "utf8")));
  assert.ok(childPid);
  assert.equal(handle.recoveryProcessId, childPid);
  assert.notEqual(childPid, process.pid, "the daemon is not proof of a subprocess lifetime");
  process.kill(childPid, 0);
  await handle.stop();
  for await (const event of handle.events) if (event.kind === "exited") break;
  assert.equal(readFileSync(join(root, "drained"), "utf8"), "stdin closed");
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});

test("the Claude spawn hook runs the scope-wrapped argv, awaits ready first, and reads outcome on exit", { timeout: 15_000 }, async (t) => {
  const root = tempDir("mission-sdk-scope-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, "fake-claude.mjs");
  writeFileSync(executable, `
import { createInterface } from "node:readline";
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") emit({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: {}
  } });
  if (frame.type === "user") {
    emit({ type: "system", subtype: "init", session_id: "scope-proof", model: "fake" });
    emit({ type: "result", subtype: "success", session_id: "scope-proof", is_error: false });
  }
});
lines.on("close", () => process.exit(0));
`);
  // Stands in for systemd-run: records what it was handed, then execs it in place.
  const wrapper = join(root, "fake-scope.sh");
  writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(root, "wrapped-argv")}"\nexec "$@"\n`);
  chmodSync(wrapper, 0o755);
  let ready = false;
  const wraps: { bin: string; args: readonly string[]; label: string; readyFirst: boolean }[] = [];
  const outcomes: string[] = [];
  const scope: SessionScope = {
    ready: () => new Promise((resolve) => setTimeout(() => { ready = true; resolve(); }, 50)),
    wrap(bin, args, _env, label) {
      wraps.push({ bin, args, label, readyFirst: ready });
      return { bin: wrapper, args: [bin, ...args], unit: "mission-control-test-scope.scope" };
    },
    async outcome(unit) {
      outcomes.push(unit);
      return { oomKilled: false, peakBytes: null };
    },
    commands: () => (bin, args) => ({ bin, args: [...args], unit: null }),
  };
  const handle = await claudeSdkSpec({ ...defaultClaudeSdkDeps, query: createClaudeSdkQuery(scope),
    executable: async () => executable, env: () => ({ PATH: process.env.PATH }) }).launch({
    sessionId: "sdk:scope-session", cwd: root, stateHome: root, prompt: "fixture only", model: null,
    effort: null, permissionMode: null, extraDirs: [], standingInstructions: "",
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    standingInstructionsPrompt: "", resume: null });
  for await (const event of handle.events) if (event.kind === "bound") break;
  assert.equal(wraps.length, 1);
  assert.equal(wraps[0]!.label, "sdk:scope-session");
  assert.ok(wraps[0]!.readyFirst, "startQuery awaited ready() before the vendor spawned");
  const recorded = readFileSync(join(root, "wrapped-argv"), "utf8").trimEnd().split("\n");
  assert.deepEqual(recorded, [wraps[0]!.bin, ...wraps[0]!.args], "the hook spawned exactly the wrapped argv");
  assert.ok(recorded.includes(executable));
  assert.ok(handle.recoveryProcessId, "the vendor got the wrapped child");
  await handle.stop();
  for await (const event of handle.events) if (event.kind === "exited") break;
  for (let i = 0; i < 50 && outcomes.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(outcomes, ["mission-control-test-scope.scope"], "the child's exit read its scope's outcome");
});

test("a catalog probe installs no spawn hook, so it is never wrapped", { timeout: 15_000 }, async (t) => {
  const root = tempDir("mission-sdk-probe-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, "fake-claude.mjs");
  writeFileSync(executable, `
import { createInterface } from "node:readline";
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") emit({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: { models: [] }
  } });
}).on("close", () => process.exit(0));
`);
  const used: string[] = [];
  const scope: SessionScope = {
    ready: async () => { used.push("ready"); },
    wrap: (bin, args) => { used.push("wrap"); return { bin, args: [...args], unit: null }; },
    outcome: async () => { used.push("outcome"); return null; },
    commands: () => (bin, args) => ({ bin, args: [...args], unit: null }),
  };
  const abortController = new AbortController();
  const query = createClaudeSdkQuery(scope);
  const started = await query({
    prompt: (async function* () {})(),
    options: { cwd: root, pathToClaudeCodeExecutable: executable, env: { PATH: process.env.PATH },
      settingSources: [], tools: [], abortController },
  });
  await (started as unknown as { supportedModels(): Promise<unknown> }).supportedModels().catch(() => {});
  abortController.abort();
  assert.deepEqual(used, []);
});

/**
 * Run one fixture session through `scope` to its exit, and return what the daemon logged
 * through `console.warn` meanwhile. Waits for the outcome the seam reads, or, when the scope
 * made no unit, long enough after the exit that one would have been read.
 */
async function warnsAcrossOneSession(
  t: import("node:test").TestContext,
  scope: SessionScope,
  outcomeRead: () => boolean,
): Promise<string[]> {
  const root = tempDir("mission-sdk-oom-line-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, "fake-claude.mjs");
  writeFileSync(executable, `
import { createInterface } from "node:readline";
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") emit({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: {}
  } });
  if (frame.type === "user") {
    emit({ type: "system", subtype: "init", session_id: "oom-line", model: "fake" });
    emit({ type: "result", subtype: "success", session_id: "oom-line", is_error: false });
  }
});
lines.on("close", () => process.exit(0));
`);
  const warn = t.mock.method(console, "warn", () => {});
  const handle = await claudeSdkSpec({ ...defaultClaudeSdkDeps, query: createClaudeSdkQuery(scope),
    executable: async () => executable, env: () => ({ PATH: process.env.PATH }) }).launch({
    sessionId: "sdk:oom-line", cwd: root, stateHome: root, prompt: "fixture only", model: null,
    effort: null, permissionMode: null, extraDirs: [], standingInstructions: "",
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    standingInstructionsPrompt: "", resume: null });
  for await (const event of handle.events) if (event.kind === "bound") break;
  await handle.stop();
  for await (const event of handle.events) if (event.kind === "exited") break;
  for (let i = 0; i < 50 && !outcomeRead(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  // A few more turns for the `.then` that would log, or for a stray read on a unit-less exit.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const lines = warn.mock.calls.map((call) => String(call.arguments[0]));
  warn.mock.restore();
  return lines.filter((line) => line.startsWith("[session-scope]"));
}

/** A scope that spawns the command as given, under `unit`, and answers `verdict`. */
function verdictScope(unit: string | null, verdict: { oomKilled: boolean; peakBytes: number | null } | null) {
  const outcomes: string[] = [];
  const scope: SessionScope = {
    ready: async () => {},
    wrap: (bin, args) => ({ bin, args: [...args], unit }),
    async outcome(read) {
      outcomes.push(read);
      return verdict;
    },
    commands: () => (bin, args) => ({ bin, args: [...args], unit: null }),
  };
  return { scope, outcomes };
}

test("an OOM-stopped session's exit logs exactly one line naming the session, the unit and the peak", { timeout: 15_000 }, async (t) => {
  const { scope, outcomes } = verdictScope("mission-control-test-oom.scope", { oomKilled: true, peakBytes: 1610612736 });
  const lines = await warnsAcrossOneSession(t, scope, () => outcomes.length > 0);
  assert.deepEqual(outcomes, ["mission-control-test-oom.scope"]);
  assert.deepEqual(lines, [
    "[session-scope] session sdk:oom-line ran out of memory: systemd stopped mission-control-test-oom.scope (peak 1.5 GB)",
  ]);
});

test("a session whose scope was not OOM-stopped, or whose verdict is unknown, logs nothing", { timeout: 15_000 }, async (t) => {
  for (const verdict of [{ oomKilled: false, peakBytes: 100 }, null]) {
    const { scope, outcomes } = verdictScope("mission-control-test-clean.scope", verdict);
    const lines = await warnsAcrossOneSession(t, scope, () => outcomes.length > 0);
    assert.deepEqual(outcomes, ["mission-control-test-clean.scope"], "the exit still read the scope's outcome");
    assert.deepEqual(lines, [], JSON.stringify(verdict));
  }
});

test("a session that got no scope never reads an outcome on exit", { timeout: 15_000 }, async (t) => {
  const { scope, outcomes } = verdictScope(null, { oomKilled: true, peakBytes: 1 });
  const lines = await warnsAcrossOneSession(t, scope, () => outcomes.length > 0);
  assert.deepEqual(outcomes, []);
  assert.deepEqual(lines, []);
});

/**
 * Launch one fixture session through `scope`, SIGKILL its CLI the way the kernel's OOM killer
 * would, and return the driver's `exited` event.
 */
async function exitAfterKill(t: import("node:test").TestContext, scope: SessionScope) {
  const root = tempDir("mission-sdk-oom-cause-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, "fake-claude.mjs");
  writeFileSync(executable, `
import { createInterface } from "node:readline";
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") emit({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: {}
  } });
  if (frame.type === "user") emit({ type: "system", subtype: "init", session_id: "oom-cause", model: "fake" });
});
`);
  t.mock.method(console, "warn", () => {});
  const handle = await claudeSdkSpec({ ...defaultClaudeSdkDeps, query: createClaudeSdkQuery(scope),
    executable: async () => executable, env: () => ({ PATH: process.env.PATH }) }).launch({
    sessionId: "sdk:oom-cause", cwd: root, stateHome: root, prompt: "fixture only", model: null,
    effort: null, permissionMode: null, extraDirs: [], standingInstructions: "",
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    standingInstructionsPrompt: "", resume: null });
  for await (const event of handle.events) if (event.kind === "bound") break;
  process.kill(handle.recoveryProcessId!, "SIGKILL");
  for await (const event of handle.events) if (event.kind === "exited") return event;
  throw new Error("the driver ended without an exited event");
}

test("a session whose scope was stopped for an OOM kill reports the cause on exited", { timeout: 15_000 }, async (t) => {
  const { scope, outcomes } = verdictScope("mission-control-test-cause.scope", { oomKilled: true, peakBytes: 1610612736 });
  const exited = await exitAfterKill(t, scope);
  assert.deepEqual(outcomes, ["mission-control-test-cause.scope"], "the driver waited for the verdict");
  assert.deepEqual(exited.cause, { kind: "out_of_memory", peakBytes: 1610612736 });
});

test("a killed session whose scope was not OOM-stopped, or that got no scope, reports no cause", { timeout: 15_000 }, async (t) => {
  for (const [unit, verdict] of [
    ["mission-control-test-clean.scope", { oomKilled: false, peakBytes: 100 }],
    ["mission-control-test-unknown.scope", null],
    [null, { oomKilled: true, peakBytes: 1 }],
  ] as const) {
    const { scope } = verdictScope(unit, verdict);
    const exited = await exitAfterKill(t, scope);
    assert.equal("cause" in exited, false, JSON.stringify({ unit, verdict }));
  }
});

// The leak that held a quit app's LaunchServices row on 2026-12-21: an agent's tool shell (its own
// session, like the Bash tool's) and whatever it starts outlive the session that ran them, because
// the handle ends the agent and nothing it started. The daemon's shutdown sweep (`stopAll`) is what
// ends those; this runs the real transport's stop and then the real sweep over the real processes.
test("a stopped session leaves what its agent started running until the shutdown sweep stops it, even in its own session", { timeout: 90_000 }, async (t) => {
  // Resolved, so the checkout and the state directory compare as they do on every host (macOS spells /var for /private/var).
  const root = realpathSync(tempDir("mission-sdk-tree-"));
  // The session's checkout is its own directory: the sweep refuses a root that contains the state directory
  // (here `root/state`), so launching and sweeping at `root` itself would find no checkout to look in.
  const checkout = join(root, "checkout");
  mkdirSync(checkout);
  const survivors: number[] = [];
  t.after(() => {
    for (const pid of survivors) { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
    rmSync(root, { recursive: true, force: true });
  });
  const executable = join(root, "fake-claude.mjs");
  writeFileSync(executable, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
// The Bash tool's shell: its own session, so no process-group signal aimed at the CLI reaches it.
// It runs a dev server stand-in that is also a child of the shell, as \`next dev\` is.
const tool = spawn("/bin/sh", ["-c", "sleep 600 & echo $! > ${root}/server-pid; echo $$ > ${root}/tool-pid; wait"], { detached: true, stdio: "ignore" });
tool.unref();
writeFileSync("pid", String(process.pid));
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") emit({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: {}
  } });
  if (frame.type === "user") {
    emit({ type: "system", subtype: "init", session_id: "tree-proof", model: "fake" });
    emit({ type: "result", subtype: "success", session_id: "tree-proof", is_error: false });
  }
});
lines.on("close", () => process.exit(0));
`);
  const handle = await claudeSdkSpec({ ...defaultClaudeSdkDeps, executable: async () => executable,
    env: () => ({ PATH: process.env.PATH }) }).launch({ sessionId: "sdk:tree-proof", cwd: checkout, stateHome: root,
    prompt: "fixture only", model: null, effort: null, permissionMode: null,
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null });
  for await (const event of handle.events) {
    if (event.kind === "bound") break;
    assert.notEqual(event.kind, "exited");
  }
  const read = (name: string) => Number(readFileSync(join(root, name), "utf8"));
  for (let waited = 0; !existsSync(join(root, "server-pid")) || !existsSync(join(root, "tool-pid")); waited += 25) {
    assert.ok(waited < 20_000, "the fake agent never started its tool shell");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const tool = read("tool-pid");
  const server = read("server-pid");
  survivors.push(tool, server);
  process.kill(tool, 0);
  process.kill(server, 0);
  await handle.stop();
  for await (const event of handle.events) if (event.kind === "exited") break;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // The handle's own stop ends the agent and nothing it started: the tool shell was reparented to launchd
  // and still runs, with the server beneath it. This is what a Quit used to leave behind.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual({ toolShellAlive: alive(tool), devServerAlive: alive(server) }, { toolShellAlive: true, devServerAlive: true });
  // A test process belongs to no app, so the coalition a real app would report is the pids it started.
  const members = new Set([tool, server, process.pid]);
  const report = await reapSessionLeftovers([checkout], { stateDirectory: join(root, "state") }, {
    platform: "darwin", appOwned: () => true, pid: process.pid, parentPid: process.ppid, home: join(root, "home"), log: () => {},
    readCoalition: async () => ({ kind: "app", coalition: 1, bundlePath: "/Applications/Fixture.app" }),
    coalitionOf: (pid) => (members.has(pid) ? 1 : null), deadlineMs: 60_000,
  });
  assert.equal(report.skipped, null, `the sweep did not run: ${report.skipped}`);
  for (let waited = 0; (alive(tool) || alive(server)) && waited < 20_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual({ toolShellAlive: alive(tool), devServerAlive: alive(server) }, { toolShellAlive: false, devServerAlive: false });
});

// The voice practice agent (docs/voice.md, "The practice agents") runs through this same transport,
// on the daemon's own binary in place of a `node` the SDK would pick. `sdkSpawnCommand` composes the
// command; this proves the composition against the spawn call the installed SDK actually makes.
test("a scripted player runs on the given runtime with its script first, once, and the runtime's environment", { timeout: 15_000 }, async (t) => {
  const root = tempDir("mission-sdk-scripted-");
  let childPid: number | null = null;
  t.after(() => {
    if (childPid) { try { process.kill(childPid, "SIGKILL"); } catch { /* Already reaped. */ } }
    rmSync(root, { recursive: true, force: true });
  });
  const script = join(root, "practice-agent.mjs");
  writeFileSync(script, `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync("launch.json", JSON.stringify({ execPath: process.execPath, execArgv: process.execArgv,
  argv: process.argv.slice(1), proof: process.env.VOICE_PRACTICE_PROOF ?? null }));
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") emit({ type: "control_response", response: {
    subtype: "success", request_id: frame.request_id, response: {}
  } });
  if (frame.type === "user") {
    emit({ type: "system", subtype: "init", session_id: "scripted-proof", model: "fake" });
    emit({ type: "result", subtype: "success", session_id: "scripted-proof", is_error: false });
  }
});
lines.on("close", () => process.exit(0));
`);
  const handle = await claudeSdkSpec({ ...defaultClaudeSdkDeps,
    executable: async () => { throw new Error("a scripted launch never looks for claude"); },
    env: () => ({ PATH: process.env.PATH }) }).launch({ sessionId: "sdk:scripted-player", cwd: root, stateHome: root,
    prompt: "fixture only", model: null, effort: null, permissionMode: null,
    mcp: { serverName: "mission-control", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {} },
    scriptedAgent: { script, runtime: { command: process.execPath, env: { VOICE_PRACTICE_PROOF: "1" } } },
    extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null });
  childPid = handle.recoveryProcessId ?? null;
  for await (const event of handle.events) {
    if (event.kind === "bound") break;
    assert.notEqual(event.kind, "exited");
  }
  const launch = JSON.parse(readFileSync(join(root, "launch.json"), "utf8")) as
    { execPath: string; execArgv: string[]; argv: string[]; proof: string | null };
  assert.equal(launch.execPath, process.execPath, "the runtime is ours, not a node the SDK chose");
  assert.deepEqual(launch.execArgv, [], "no runtime flag the SDK chose reaches our binary");
  assert.equal(launch.argv[0], script, "the script leads the arguments");
  assert.equal(launch.argv.filter((arg) => arg === script).length, 1, "and appears once");
  assert.equal(launch.proof, "1", "the runtime's environment reaches the player");
  await handle.stop();
  for await (const event of handle.events) if (event.kind === "exited") break;
});

// SDK 0.3.333 defaults to stdin delivery, which an operator's Claude Code older than 2.1.326 cannot read.
test("a session's MCP servers reach Claude Code on argv, and a launch without servers names no delivery", async () => {
  const seen: Record<string, unknown>[] = [];
  const capture = (({ options }: { options?: Record<string, unknown> }) => {
    seen.push(options ?? {});
    return {};
  }) as unknown as Parameters<typeof startClaudeQuery>[1];
  const base = {cwd: "/fixture", pathToClaudeCodeExecutable: "/fake/claude", env: {}, abortController: new AbortController(),
    canUseTool: async () => ({behavior: "deny" as const, message: "fixture"}), settingSources: [], hooks: {}, includePartialMessages: false};
  const mcpServers = {"mission-control": {type: "stdio", command: "/usr/bin/node", args: ["/d/mcp.mjs"], env: {}}};
  await startClaudeQuery({sessionLabel: "sdk:fixture", prompt: (async function* () {})(), options: {...base, mcpServers}}, capture);
  await startClaudeQuery({sessionLabel: "sdk:fixture", prompt: (async function* () {})(), options: base}, capture);
  assert.equal(seen[0]!.mcpServersDelivery, "argv");
  assert.deepEqual(seen[0]!.mcpServers, mcpServers);
  assert.equal("mcpServersDelivery" in seen[1]!, false);
});

test("failed Claude query construction stops its child and waits for close before rejecting",{ timeout: 10_000 }, async t => {
  const root = tempDir("mission-sdk-construction-");
  const failure = new Error("construction failed after spawn");
  let stopRequests = 0;
  let releaseChild!: () => void;
  let rejectedBeforeClose = false;
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const start = startClaudeQuery({
    sessionLabel: "sdk:fixture",
    prompt: (async function* () {})(),
    options: {cwd: root, pathToClaudeCodeExecutable: process.execPath, env: {}, abortController,
      canUseTool: async () => ({behavior: "deny", message: "fixture"}), settingSources: [], hooks: {}, includePartialMessages: false}
  }, ({options}) => {
    const child = options!.spawnClaudeCodeProcess!({command: process.execPath,
      args: ["-e", "process.stdin.resume()"], cwd: root, env: {}, signal: abortController.signal});
    // Delay the effect of the stop request until the assertion below. Closing stdin
    // then lets the real child exit and Node deliver its real close event.
    t.mock.method(child, "kill", () => { stopRequests++; return true; });
    releaseChild = () => child.stdin.end();
    t.after(releaseChild);
    throw failure;
  });
  const rejected = assert.rejects(start, error => { rejectedBeforeClose = true; return error === failure; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopRequests, 1);
  assert.equal(rejectedBeforeClose, false);
  releaseChild();
  await rejected;
});

test("failed Claude construction force-stops a child that ignores SIGTERM and preserves the error after close", {timeout: 15000}, async t => {
  const cwd = tempDir("claude-stubborn-child-");
  const failure = new Error("vendor refused startup");
  const abortController = new AbortController();
  let closed = false;
  const start = startClaudeQuery({
    sessionLabel: "sdk:fixture",
    prompt: (async function* () {})(),
    options: {cwd, pathToClaudeCodeExecutable: process.execPath, env: {}, abortController,
      canUseTool: async () => ({behavior: "deny", message: "fixture"}), settingSources: [], hooks: {}, includePartialMessages: false}
  }, ({options}) => {
    const child = options!.spawnClaudeCodeProcess!({command: process.execPath,
      args: ["-e", `const fs = require("node:fs");
        process.on("SIGTERM", () => fs.writeFileSync("term", "received"));
        process.stdin.resume();
        fs.writeFileSync("ready", "ready");`], cwd, env: {}, signal: abortController.signal});
    assert.ok(child instanceof ChildProcess);
    t.after(() => { if (!closed) child.kill("SIGKILL"); });
    child.once("close", () => { closed = true; });
    // The constructor throws synchronously. Wait for the real child to install
    // its signal handler before allowing the production cleanup to send SIGTERM.
    const deadline = Date.now() + 5000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(join(cwd, "ready")) && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 10);
    assert.ok(existsSync(join(cwd, "ready")));
    child.once("exit", (_code, signal) => assert.equal(signal, "SIGKILL"));
    throw failure;
  });
  await assert.rejects(start, error => error === failure);
  assert.equal(closed, true);
  assert.equal(readFileSync(join(cwd, "term"), "utf8"), "received");
});

test("a failed Claude constructor returns its original error after child exit while a helper holds the output pipes", {timeout: 12_000}, async t => {
  const cwd = tempDir("claude-inherited-output-");
  const ready = join(cwd, "helper-pid");
  const failure = new Error("constructor failed with an inherited pipe");
  const abortController = new AbortController();
  let closed = false;
  const start = startClaudeQuery({
    sessionLabel: "sdk:fixture",
    prompt: (async function* () {})(),
    options: {cwd, pathToClaudeCodeExecutable: process.execPath, env: {}, abortController,
      canUseTool: async () => ({behavior: "deny", message: "fixture"}), settingSources: [], hooks: {}, includePartialMessages: false}
  }, ({options}) => {
    const child = options!.spawnClaudeCodeProcess!({command: process.execPath,
      args: ["-e", `require("node:child_process").spawn(process.execPath, ["-e",
        'require("node:fs").writeFileSync("helper-pid.tmp", String(process.pid)); require("node:fs").renameSync("helper-pid.tmp","helper-pid"); setInterval(() => {}, 1000)'],
        {stdio: ["ignore", "inherit", "inherit"]});`], cwd, env: {}, signal: abortController.signal});
    assert.ok(child instanceof ChildProcess);
    child.once("close", () => { closed = true; });
    t.after(() => {
      if (!closed) child.kill("SIGKILL");
      if (existsSync(ready)) {
        const pid = Number(readFileSync(ready, "utf8"));
        assert.ok(Number.isSafeInteger(pid) && pid > 1);
        process.kill(pid, "SIGKILL");
      }
    });
    const deadline = Date.now() + 5000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(ready) && Date.now() < deadline) Atomics.wait(sleeper, 0, 0, 10);
    assert.ok(existsSync(ready));
    throw failure;
  });
  await assert.rejects(start, error => error === failure);
  assert.equal(closed, true, "the owned child closed before rejection");
  process.kill(Number(readFileSync(ready, "utf8")), 0);
});

test("failed construction times out with closure still pending when the OS has not confirmed either stop", {timeout: 12_000}, async t => {
  const cwd = tempDir("claude-unconfirmed-stop-");
  const failure = new Error("unconfirmed constructor failure");
  const abortController = new AbortController();
  const signals: unknown[] = [];
  let closed = false;
  let closure!: Promise<void>;
  let release!: () => void;
  const start = startClaudeQuery({
    sessionLabel: "sdk:fixture",
    prompt: (async function* () {})(),
    onFailedStartClosure: proof => { closure = proof.then(() => { closed = true; }); },
    options: {cwd, pathToClaudeCodeExecutable: process.execPath, env: {}, abortController,
      canUseTool: async () => ({behavior: "deny", message: "fixture"}), settingSources: [], hooks: {}, includePartialMessages: false}
  }, ({options}) => {
    const child = options!.spawnClaudeCodeProcess!({command: process.execPath, args: ["-e", "process.stdin.resume()"],
      cwd, env: {}, signal: abortController.signal});
    t.mock.method(child, "kill", (signal: unknown) => { signals.push(signal); return false; });
    release = () => child.stdin.end();
    t.after(release);
    throw failure;
  });
  await assert.rejects(start, error => error === failure);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(closed, false);
  release();
  await closure;
  assert.equal(closed, true);
});
