import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { PLAN_PAGE_FILENAME, PLAN_SOURCE_PATH_SHAPE } from "../src/shared/plans.ts";
import { skillCommand } from "../src/shared/harness-capabilities.ts";
import type { SkillsConfig } from "../src/shared/skills-config.ts";
import type { Task } from "../src/shared/types.ts";
import { MISSION_MCP_TOOLS, kindMissionMcpRequirement } from "../src/server/mission-mcp.ts";
import { PLAN_APPENDIX_MARKER, PLAN_HTML_SKILL_ID } from "../src/server/plans/prompt.ts";
import {
  SHAPE_APPENDIX_MARKER,
  SHAPE_CREATE_TICKETS_LOCAL_LABEL,
  SHAPE_FOLLOW_UP_DECISION_ID,
  SHAPE_GRILL_SKILL_ID,
  SHAPE_TICKETS_SKILL_ID,
  shapeContractAppendix,
  shapeTicketsFollowupAppendix,
} from "../src/server/plans/shape.ts";
import { taskCompletionContract } from "../src/shared/task-completion.ts";
import { taskDefaultWorkflowId } from "../src/shared/task.ts";
import { LOCAL_PLAN_VALIDATION_WORKFLOW_ID, PLAN_VALIDATION_WORKFLOW_ID } from "../src/shared/builtin-workflow.ts";
import {
  PLANNING_SKILLS,
  planDispatchBlock,
  planningSkillsForAgent,
  planningSkillsForSession,
} from "../src/server/plans/skills.ts";
import {
  BACKLOG_LIST_TOOL,
  COMPLETE_SHAPE_TICKETS_TOOL,
  PLAN_CONTEXT_TOOL,
  PLAN_DECISIONS_TOOL,
  PLAN_LOCAL_PUBLISH_TOOL,
  PLAN_PUBLICATION_TOOL,
  PLAN_READ_TOOL,
  PLAN_SAVE_TOOL,
  PLAN_SCHEDULING_TOOL,
  PUSH_TASK_TOOL,
} from "../src/server/plans/tools.ts";
import {
  requiredSkillCommand,
  skillInvocationForAgent,
  type RequiredSkillCommandDeps,
} from "../src/server/skills/invoke.ts";
import { noteKeyFor } from "../src/server/registry.ts";
import { withTaskKindContract } from "../src/server/task-contract.ts";
import { mkSession } from "./helpers/session-fixture.ts";

/**
 * What a shape task is told, and when it is refused.
 *
 * A shape task grills first and plans second. Its contract points at the bundled `grill`
 * skill and at `html-plans`, so both are launch requirements exactly as plan's two skills
 * are; and it replaces html-plans' phased follow-up with Create tickets / Stop.
 */

const src = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), "utf8");

function mkTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "Shape the export feature",
    intent: "Shape how exports should work.",
    kind: "shape",
    agent: "claude",
    priority: null,
    labels: [],
    dependencies: [],
    enabled: true,
    model: null,
    effort: null,
    workflowId: null,
    source: null,
    repoRoot: "/repos/demo",
    worktreePath: "/work/demo",
    status: "running",
    extraRepos: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as Task;
}

const CLAUDE_SKILLS = { grill: "/grill", htmlPlans: "/html-plans", tickets: "/tickets" };

/** The shape kind's skills, read from the one table that owns them. */
const SHAPE_SKILL_IDS: string[] = Object.values(PLANNING_SKILLS.shape);

const config: SkillsConfig = {
  enabled: true,
  defaultSkillEnabled: false,
  globalInstall: false,
  skills: Object.fromEntries(SHAPE_SKILL_IDS.map((id) => [id, true])),
  generation: 3,
  generationAt: 100,
  commitPlanHtml: false,
  alwaysDraftPr: false,
  pullRequestSkillMarkdown: null,
  planStorage: "repository",
  grillFirstKinds: [],
};

function deps(over: Partial<RequiredSkillCommandDeps> = {}): RequiredSkillCommandDeps {
  return {
    config: () => config,
    catalog: () => ({
      readable: true,
      skills: SHAPE_SKILL_IDS.map((id) => ({
        id,
        name: id,
        description: `The ${id} procedure`,
        category: "planning" as const,
        enforcement: "triggered" as const,
      })),
      present: new Set<string>(SHAPE_SKILL_IDS),
      problems: [],
    }),
    acks: () => new Map(),
    installProblem: () => null,
    command: skillCommand,
    ...over,
  };
}

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------------------
// The contract text
// ---------------------------------------------------------------------------

test("a shape task gets the shape contract after its intent, and never the plan one", () => {
  const task = mkTask();
  const delivered = withTaskKindContract(task, task.intent, { planSkills: CLAUDE_SKILLS });
  assert.ok(delivered.startsWith(task.intent));
  assert.ok(delivered.indexOf(SHAPE_APPENDIX_MARKER) > task.intent.length - 1);
  assert.ok(!delivered.includes(PLAN_APPENDIX_MARKER));

  const plan = mkTask({ kind: "plan" });
  const planDelivered = withTaskKindContract(plan, plan.intent, {
    planSkills: { htmlPlans: "/html-plans", phasedPlan: "/phased-plan" },
  });
  assert.ok(!planDelivered.includes(SHAPE_APPENDIX_MARKER), "the plan kind is unchanged");
});

test("the contract grills before html-plans, and never skips the interview", () => {
  const appendix = shapeContractAppendix(CLAUDE_SKILLS);
  const grill = appendix.indexOf("/grill");
  const html = appendix.indexOf("/html-plans");
  assert.ok(grill > 0 && html > grill, "grill is invoked first, html-plans after");
  assert.match(appendix, /at least one round, even when the\s+request already looks complete/);
  assert.match(appendix, /until nothing is left to ask/);
  assert.match(appendix, new RegExp(`Every round is one \`${escape(PLAN_DECISIONS_TOOL)}\` form`));
  assert.match(appendix, /A dismissed round ends the work\. Do not draft a plan/);
  assert.match(appendix, /never read a dismissal back as a selection/);
  assert.match(appendix, new RegExp(escape(PLAN_SOURCE_PATH_SHAPE)));
  assert.match(appendix, new RegExp(escape(PLAN_PAGE_FILENAME)));
  assert.match(appendix, /not a change/);
});

test("the plan review's follow-up is Create tickets after the plan merges / Stop, replacing the phased follow-up", () => {
  const appendix = shapeContractAppendix(CLAUDE_SKILLS);
  assert.match(appendix, new RegExp(SHAPE_FOLLOW_UP_DECISION_ID));
  // Same decision and option ids, new copy.
  assert.match(appendix, /`create-tickets` \(Create tickets after the plan merges, recommended\) and `stop` \(Stop\)/);
  assert.match(appendix, /replaces the\s+skill's phased implementation follow-up/);
  assert.ok(!appendix.includes("/phased-plan"), "a shape task is never told to phase");
});

test("the shaping turn stops at the plan: it never invokes tickets and files no tasks", () => {
  const appendix = shapeContractAppendix(CLAUDE_SKILLS);
  assert.ok(!appendix.includes("/tickets"), "the tickets skill is not invoked in the shaping turn");
  assert.match(appendix, /On Stop, keep the approved plan and finish without tickets/);
  assert.match(appendix, new RegExp(`On Create tickets after the plan merges, do not slice the plan and do not invoke the ${SHAPE_TICKETS_SKILL_ID} skill`));
  assert.match(appendix, /Mission\s+Control records the choice from the review/);
  assert.match(appendix, /once the plan's pull request merges it starts a linked\s+follow-up task that slices the merged plan into tickets/);
  assert.match(appendix, /This shaping turn files no tasks and pushes no\s+items/);
  assert.match(appendix, new RegExp(`do not call \`${escape(PLAN_SCHEDULING_TOOL)}\` or \`${escape(PUSH_TASK_TOOL)}\``));
  assert.doesNotMatch(appendix, /gated on this session/);
  assert.doesNotMatch(appendix, /breakdown review/);
});

test("the bundled tickets skill slices, reviews, and files the way the contract promises", () => {
  const skill = src(`skills/${SHAPE_TICKETS_SKILL_ID}/SKILL.md`);
  assert.match(skill, new RegExp(`^---\\nname: ${SHAPE_TICKETS_SKILL_ID}\\n`));
  assert.match(skill, /tracer bullet/i);
  assert.match(skill, /one fresh context window/i);
  assert.match(skill, /[Rr]efactoring first|[Pp]refactor/);
  assert.match(skill, /expand-contract/);
  for (const tool of [PLAN_DECISIONS_TOOL, PLAN_SCHEDULING_TOOL, BACKLOG_LIST_TOOL, PUSH_TASK_TOOL]) {
    assert.match(skill, new RegExp(escape(tool)));
  }
  // The mirror choice: offered from what the daemon reports, never from a guess about the kind.
  assert.match(skill, /`mirror`/);
  assert.match(skill, /mirror\.unavailable/);
  assert.match(skill, /outcomeUnknown/);
  for (const field of ["dependsOnTaskIds", "dependsOnCurrentSession", "adoptTaskId", "labels", "kind"]) {
    assert.match(skill, new RegExp(`\`${field}`), `the skill names ${field}`);
  }
  assert.match(skill, /tickets\.md/);
  assert.match(skill, /3000 characters/);
  assert.match(skill, /[Nn]o file paths/);
  assert.match(skill, /\*\*Dismissed:\*\*/);
  // Credited, and standalone: it must not lean on the mattpocock-skills plugin being installed.
  assert.match(skill, /Matt Pocock/);
  assert.match(skill, /MIT License/);
  assert.doesNotMatch(skill, /mattpocock-skills:/);
  assert.match(src("NOTICE"), /skills\/tickets[\s\S]*Copyright \(c\) 2026 Matt Pocock/);
});

// ---------------------------------------------------------------------------
// Tickets-only mode: a follow-up of a merged shape task
// ---------------------------------------------------------------------------

test("a tickets follow-up gets the tickets-only contract, naming its merged source", async () => {
  const { bindTaskWorkEpisode, reserveShapeTicketFollowup } = await import("../src/server/db.ts");
  bindTaskWorkEpisode({
    taskId: "contract-source",
    episodeId: "contract-episode",
    sessionId: "contract-session",
    agentSessionId: "agent:contract",
    branch: "shape/exports",
    prUrl: "https://github.com/acme/demo/pull/7",
    prHeadSha: "a".repeat(40),
    mergedAt: 2_000,
    boundAt: 100,
    updatedAt: 2_000,
  });
  reserveShapeTicketFollowup({
    followupTaskId: "contract-followup",
    sourceTaskId: "contract-source",
    sourceEpisodeId: "contract-episode",
    sourceSessionId: "contract-session",
    sourcePrUrl: "https://github.com/acme/demo/pull/7",
    now: 1,
  });
  const followup = mkTask({ id: "contract-followup", title: "Tickets: Shape exports" });
  const delivered = withTaskKindContract(followup, followup.intent, { planSkills: CLAUDE_SKILLS });

  assert.match(delivered, new RegExp(escape(SHAPE_APPENDIX_MARKER)));
  assert.match(delivered, /tickets follow-up of a merged shape task, in tickets-only mode/);
  assert.match(delivered, /Source shape task: .*\(contract-source\)/);
  assert.match(delivered, /Merged pull request: https:\/\/github\.com\/acme\/demo\/pull\/7/);
  assert.match(delivered, /Merged branch: shape\/exports/);
  // Only the tickets skill, in follow-up mode.
  assert.match(delivered, new RegExp(`Invoke the ${SHAPE_TICKETS_SKILL_ID} skill in follow-up mode[\\s\\S]*/tickets`));
  assert.ok(!delivered.includes("/grill"), "no interview");
  assert.ok(!delivered.includes("/html-plans"), "no plan is written");
  assert.doesNotMatch(delivered, /No workflow was selected/, "no pull request is opened");
  // Exactly one plan file, or ask.
  assert.match(delivered, /does not show exactly one such plan[\s\S]*`request_input`/);
  // Skips the tickets file, links each ticket to the merged shape task, and finishes through the tool.
  assert.match(delivered, /do not write, commit or push `tickets\.md` or `tickets\.html`/);
  assert.match(delivered, /`dependsOnCurrentSession: true`, which links it to the merged shape task/);
  assert.match(delivered, new RegExp(`\`${COMPLETE_SHAPE_TICKETS_TOOL}\` with outcome \`filed\``));
  assert.match(delivered, /`dismissed` when the breakdown review is dismissed/);
  assert.match(delivered, /If a create_task or push_task call fails, do not call\s+it/);

  // Every other shape task keeps the shaping contract.
  const shaping = withTaskKindContract(mkTask({ id: "contract-shaping" }), "shape it", { planSkills: CLAUDE_SKILLS });
  assert.match(shaping, /\/grill/);
  assert.doesNotMatch(shaping, /tickets-only mode/);
  assert.ok(!shaping.includes(COMPLETE_SHAPE_TICKETS_TOOL));
});

test("the tickets skill has a follow-up mode, and keeps its in-session flow", () => {
  const skill = src(`skills/${SHAPE_TICKETS_SKILL_ID}/SKILL.md`);
  // Follow-up mode: no tickets file, no commit or push, no "record the ids", ends with the tool.
  assert.match(skill, /\*\*Follow-up mode\*\*, when the delivered contract says this session is a \*\*tickets follow-up\*\*/);
  assert.match(skill, /In follow-up mode, skip steps 1, 2 and 5\*\*: write no tickets file, commit and push nothing, and\s+record no ids/);
  assert.match(skill, new RegExp(`call \`${COMPLETE_SHAPE_TICKETS_TOOL}\` with outcome \`filed\``));
  assert.match(skill, new RegExp(`follow-up mode, then call \`${COMPLETE_SHAPE_TICKETS_TOOL}\` with outcome \`dismissed\``));
  assert.match(skill, /links each ticket to the \*\*merged shape task\*\*/);
  assert.match(skill, /In follow-up mode, do\s+not call `complete_shape_tickets`: the follow-up stays open/);
  // In-session mode: unchanged, the tickets file is written, committed and pushed before filing.
  assert.match(skill, /\*\*In-session mode\*\*, every other caller/);
  const write = skill.indexOf("1. **Write** `docs/plans/<name>/tickets.md`");
  const push = skill.indexOf("2. **Commit and push** the plan and the tickets files");
  const file = skill.indexOf("3. **File the tickets** with `create_task`");
  const record = skill.indexOf("5. **Record the ids.**");
  assert.ok(write > 0 && push > write && file > push && record > file, "in-session order is unchanged");
});

test("a shape task takes its own completion handoff when a workflow is bound, expecting no tickets", () => {
  const bound = withTaskKindContract(mkTask({ workflowId: "wf" }), "shape it", { planSkills: CLAUDE_SKILLS });
  assert.match(bound, /## Shape task completion handoff/);
  assert.match(bound, /the human has reviewed and approved the plan/);
  assert.match(bound, /no ticket or phase tasks are required from this turn/);
  assert.doesNotMatch(bound, /phase files|every phase task depends on the planning session/);
  assert.match(bound, /do not create or update a pull request, act on pull-request review feedback, wait for pull-request CI, merge the pull request, or wait for the bound workflow's validation result/);
  assert.match(bound, new RegExp(PLAN_PUBLICATION_TOOL));
  // A removed binding falls back to Foreman's wrap-up, never to the agent opening the PR itself.
  assert.match(bound, /If the binding is removed, Foreman's Ship it\? or Straight to PR path opens the plan's pull request/);
  assert.doesNotMatch(bound, /direct PR path|open the plan's pull request yourself/);

});

test("an unbound shape task commits and pushes the plan and leaves its pull request to Foreman", () => {
  const unbound = withTaskKindContract(mkTask(), "shape it", { planSkills: CLAUDE_SKILLS });
  assert.match(unbound, /## Shape task completion handoff/);
  assert.match(unbound, /Mission Control owns the pull request/);
  assert.match(unbound, /Commit and push the plan before ending the turn/);
  assert.match(unbound, /No workflow was selected\. Foreman's Ship it\? or Straight to PR path opens the plan's pull request/);
  assert.match(unbound, /do not create or update a pull request, act on pull-request review feedback, wait for pull-request CI, merge the pull request, or wait for the bound workflow's validation result/);
  assert.doesNotMatch(unbound, /open the plan's pull request yourself|commit and push it and open/);
});

test("a shape task delivered without resolved invocations fails loudly", () => {
  assert.throws(
    () => withTaskKindContract(mkTask(), "shape it"),
    /without resolved planning-skill invocations/,
  );
});

test("the bundled grill skill asks rounds the way the contract promises", () => {
  const skill = src(`skills/${SHAPE_GRILL_SKILL_ID}/SKILL.md`);
  assert.match(skill, new RegExp(`^---\\nname: ${SHAPE_GRILL_SKILL_ID}\\n`));
  assert.match(skill, new RegExp(escape(PLAN_DECISIONS_TOOL)));
  assert.match(skill, /`recommended: true`/);
  assert.match(skill, /`allowOther: true` on \*\*every\*\* decision/);
  assert.match(skill, /Grilling is never skipped/);
  assert.match(skill, /\*\*Dismissed:\*\* stop the session/);
  // Credited, and standalone: it must not lean on the mattpocock-skills plugin being installed.
  assert.match(skill, /Matt Pocock/);
  assert.match(skill, /MIT License/);
  assert.doesNotMatch(skill, /mattpocock-skills:/);
  assert.match(src("NOTICE"), /skills\/grill[\s\S]*Copyright \(c\) 2026 Matt Pocock/);
});

// ---------------------------------------------------------------------------
// The launch: tools and the skill gate
// ---------------------------------------------------------------------------

test("every shape launch pre-approves the tools its prompt names", () => {
  const appendix = shapeContractAppendix(CLAUDE_SKILLS);
  const managed = [PLAN_CONTEXT_TOOL, PLAN_SAVE_TOOL, PLAN_READ_TOOL];
  // Named only by the local variant, which publishes with no workflow bound.
  const publish = PLAN_LOCAL_PUBLISH_TOOL;
  for (const tool of [PLAN_DECISIONS_TOOL, PLAN_PUBLICATION_TOOL, PLAN_SCHEDULING_TOOL, PUSH_TASK_TOOL, ...managed]) {
    assert.ok(appendix.includes(tool), `the prompt names ${tool}`);
  }
  const required = kindMissionMcpRequirement(mkTask(), null);
  assert.ok(shapeContractAppendix(CLAUDE_SKILLS, false, null, "local").includes(publish));
  const expected = [
    PLAN_DECISIONS_TOOL, PLAN_SCHEDULING_TOOL, PLAN_PUBLICATION_TOOL, ...managed, publish, BACKLOG_LIST_TOOL, PUSH_TASK_TOOL,
  ];
  for (const tool of expected) assert.ok(([...MISSION_MCP_TOOLS] as string[]).includes(tool));
  assert.deepEqual([...(required?.tools ?? [])].sort(), [...expected].sort());
});

test("dispatch is refused, naming the toggle, when any shape skill is off", () => {
  for (const off of SHAPE_SKILL_IDS) {
    const block = planDispatchBlock(mkTask(), (_agent, id) =>
      id === off
        ? { ok: false, message: `Enable Skills and the ${id} skill before sending this instruction.` }
        : { ok: true, command: `/${id}` });
    assert.ok(block, `a shape dispatch without ${off} is refused`);
    assert.match(block, new RegExp(`Enable Skills and the ${off} skill`));
    assert.match(block, /A shape task's intent invokes the planning skills/);
    assert.match(block, /Settings → Skills/);
  }
  // A shape task does not need phased-plan: only its own three skills are asked for, in order.
  const asked: string[] = [];
  planDispatchBlock(mkTask(), (_agent, id) => {
    asked.push(id);
    return { ok: true, command: `/${id}` };
  });
  assert.deepEqual(asked, [SHAPE_GRILL_SKILL_ID, PLAN_HTML_SKILL_ID, SHAPE_TICKETS_SKILL_ID]);
});

test("the launch resolver renders each harness's own invocation", () => {
  const forAgent: typeof skillInvocationForAgent = (agent, id) => skillInvocationForAgent(agent, id, deps());
  assert.deepEqual(planningSkillsForAgent("claude", "shape", forAgent), { ok: true, commands: CLAUDE_SKILLS });
  assert.deepEqual(planningSkillsForAgent("pi", "shape", forAgent), {
    ok: true,
    commands: { grill: "/skill:grill", htmlPlans: "/skill:html-plans", tickets: "/skill:tickets" },
  });
  const off = planningSkillsForAgent("claude", "shape", (agent, id) =>
    skillInvocationForAgent(agent, id, deps({ config: () => ({ ...config, enabled: false }) })));
  assert.equal(off.ok, false);
});

test("the assignment resolver refuses a session still holding the previous skill set", () => {
  const stale = mkSession({ agent: "claude", startedAt: 1 });
  const forSession = (over: Partial<RequiredSkillCommandDeps> = {}): typeof requiredSkillCommand =>
    (session, id) => requiredSkillCommand(session, id, deps(over));
  const refused = planningSkillsForSession(stale, "shape", forSession());
  assert.equal(refused.ok, false);
  const current = planningSkillsForSession(stale, "shape", forSession({
    acks: () => new Map([[noteKeyFor(stale), config.generation]]),
  }));
  assert.deepEqual(current, { ok: true, commands: CLAUDE_SKILLS });
});

test("each delivery seam resolves planning skills through the one shared resolver", () => {
  // Plan and shape share one resolve-or-refuse path per seam, keyed by the task's kind.
  const dispatcher = src("src/server/dispatcher.ts");
  assert.match(dispatcher, /planningSkillsForAgent\)\(task\.agent, task\.kind\)/);
  assert.ok(!dispatcher.includes("planningSkillsForSession"));
  const tasks = src("src/server/tasks.ts");
  assert.match(tasks, /planningSkillsForSession\)\(s, t\.kind\)/);
  assert.ok(!tasks.includes("planningSkillsForAgent"));
});

test("one table names every planning kind's skills, and a kind's invocations never satisfy another", () => {
  assert.deepEqual(Object.keys(PLANNING_SKILLS).sort(), ["plan", "shape"]);
  assert.deepEqual(
    Object.values(PLANNING_SKILLS.shape),
    [SHAPE_GRILL_SKILL_ID, PLAN_HTML_SKILL_ID, SHAPE_TICKETS_SKILL_ID],
  );
  // A shape task handed plan's invocations is refused rather than delivered with a hole in it.
  assert.throws(
    () => withTaskKindContract(mkTask(), "shape it", {
      planSkills: { htmlPlans: "/html-plans", phasedPlan: "/phased-plan" },
    }),
    /shape task t1 reached delivery without resolved planning-skill invocations/,
  );
});


// Fork: a shape task pinned to local storage (Settings > Skills > Plan storage).
test("a local shape task saves, approves and publishes its plan locally, and its tickets wait for publication", () => {
  const unbound = shapeContractAppendix(CLAUDE_SKILLS, false, null, "local");
  assert.ok(unbound.startsWith(SHAPE_APPENDIX_MARKER));
  assert.match(unbound, /This is a local shape task/);
  assert.match(unbound, /save_plan with the complete Markdown and rendered HTML bundle/);
  assert.match(unbound, /commit nothing/);
  assert.match(unbound, /managedPlan \{repoSlot, planId, revision\}/);
  assert.ok(unbound.includes(SHAPE_CREATE_TICKETS_LOCAL_LABEL));
  assert.match(unbound, /once the approved revision is published/);
  assert.match(unbound, /call `publish_plan` for the exact local revision/);
  assert.doesNotMatch(unbound, /merges/);
  const bound = shapeContractAppendix(CLAUDE_SKILLS, true, null, "local");
  assert.match(bound, /The daemon publishes after that exact approved revision passes/);
  assert.doesNotMatch(bound, /call `publish_plan`/);

  const contract = taskCompletionContract("shape", "local")!;
  assert.equal(contract.kind, "shape");
  assert.ok(contract.complete.some((line) => /follow-up task after the approved revision is published/.test(line)));
  assert.equal(taskCompletionContract("shape")!.boundary, "the shaping handoff before publication", "repository shape is unchanged");
  assert.equal(taskDefaultWorkflowId("shape", {}, "local"), LOCAL_PLAN_VALIDATION_WORKFLOW_ID);
  assert.equal(taskDefaultWorkflowId("shape", {}), PLAN_VALIDATION_WORKFLOW_ID);
});

test("a local shape task's tickets follow-up reads the exact published revision and pins every ticket to it", () => {
  const plan = { repoKey: "a".repeat(64), planId: "11111111-1111-4111-8111-111111111111", revision: 3 };
  const appendix = shapeTicketsFollowupAppendix("/tickets", {
    sourceTaskId: "shape-1", sourceTitle: "Shape it", prUrl: null, branch: null, plan,
  });
  assert.match(appendix, /whose plan was published locally, in tickets-only mode/);
  assert.match(appendix, new RegExp(`planId ${plan.planId}, revision 3`));
  assert.match(appendix, /Read that exact revision with `read_plan`/);
  assert.match(appendix, new RegExp(`planInputs: \\[\\{ repoKey: "${plan.repoKey}", planId: "${plan.planId}", revision: 3`));
  assert.match(appendix, new RegExp(`planPrerequisites: \\[\\{ repoKey: "${plan.repoKey}"`));
  assert.doesNotMatch(appendix, /Merged pull request/);
  assert.doesNotMatch(appendix, /docs\/plans\/<name>\/plan\.md/);
});
