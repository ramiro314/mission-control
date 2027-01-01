import { taskGrillsFirst, taskHasRepository, type PlanningTaskKind } from "@shared/task.ts";
import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { INTENT_PROPOSAL_GUIDANCE } from "@shared/intent.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { KIND_CAN_BE_JUDGED } from "./mission-mcp.ts";
import type { Task, TaskKind } from "@shared/types.ts";
import { openPullRequestCommand } from "@shared/pr-command.mjs";
import {
  deferredImperativeList,
  taskCompletionContract,
  type TaskCompletionContract,
} from "@shared/task-completion.ts";
import { planContractAppendix, planWorkflowEvidenceAppendix } from "./plans/prompt.ts";
import { shapeContractAppendix } from "./plans/shape.ts";
import {
  PLANNING_SKILLS,
  type PlanningSkillInvocations,
  type PlanningSkillInvocationsByKind,
} from "./plans/skills.ts";
import { scoutReportAppendix } from "./scouts/prompt.ts";
import { shapeTicketsFollowupFacts } from "./shape-tickets.ts";
import { scoutRepoSlots } from "./scouts/repos.ts";
import { executionAuthorizationContract } from "./execution-authorization.ts";
import { bugfixTaskAppendix } from "./bugfix/prompt.ts";
import { documentTaskAppendix } from "./documentation/prompt.ts";
import { grillFirstAppendix, type GrillFirstDelivery } from "./grill-first.ts";
import {
  workflowEvidenceContractAppendix,
} from "./workflows/agent-contract.ts";

/**
 * What a task's KIND adds to the intent it is delivered, composed at the delivery boundary.
 *
 * One function, called at both seams - a fresh dispatch (`dispatcher.ts`) and a backlog task
 * assigned to a live session (`tasks.ts`) - because those are the only two ways an intent
 * reaches an agent and a helper that reached one of them would leave every task taking the
 * other door with no idea what it owed. `test/scout-prompt.test.ts` and
 * `test/plan-prompt.test.ts` both pin the pair of call sites for that reason.
 *
 * A REGISTRY over the kinds rather than a chain of `if`s, so that adding a kind's contract
 * means adding one entry here and nowhere else, and so that a kind added without a contract
 * does not compile. `ship` owns the completion handoff that keeps pull-request work behind
 * Foreman or the selected workflow. Every task still receives the shared task authorization
 * below, which withholds the pull-request creation grant: only the workflow Pull Request
 * action, a Foreman PR instruction, or the human asking in the session carries it.
 *
 * The appendix is a SUFFIX, always. Whatever the caller already composed - the repo manifest
 * on a multi-repo dispatch, Pi's repository-memory pointer - is context the agent needs BEFORE
 * the request, and this is what "delivered" means once it has read it. Nothing here clamps or
 * rewrites the intent; a task that could not read its own request intact would be failing at
 * something more important than its file layout.
 */

/**
 * Everything a kind's contract might need that the Task itself cannot supply.
 *
 * Both fields are optional and both are ignored by the kinds that do not read them, which is
 * what lets one call site serve every kind. They are supplied by the CALLER rather than
 * resolved here on purpose - see `plans/prompt.ts` for why the plan invocations in particular
 * must not be resolved inside the composer.
 */
export interface TaskContractInputs {
  /**
   * An agent setup task's turn-one previous-run check (`repoSetupFirstStepBlock`), built by the
   * launch recheck from its own answer. Absent for every other task and on an assignment.
   */
  repoSetupFirstStep?: string | null;
  /**
   * The checkout to resolve repository slots against when the task has no worktree of its own.
   *
   * The assignment seam's case: a backlog task handed to a live agent is standing in that
   * agent's checkout, and `assign` refuses a multi-repo task, so there is exactly one slot.
   */
  fallbackRoot?: string | null;
  /**
   * The resolved per-harness invocations for a planning (plan or shape) task's skills, keyed
   * as `PLANNING_SKILLS` names them for the task's kind.
   *
   * Non-null on every planning delivery, because both seams refuse the delivery before reaching
   * here when they cannot be resolved (`plans/skills.ts`).
   */
  planSkills?: PlanningSkillInvocations | null;
  /**
   * The Grill action's instruction and this harness's grill skill line, for a task pinned
   * Grill me first (`taskGrillsFirst`). Both seams resolve it, or refuse the delivery, first.
   */
  grillFirst?: GrillFirstDelivery | null;
  /** The server resolved a Persona node in the selected immutable workflow graph. */
  workflowEvidence?: boolean;
  planDiscovery?: string;
  /**
   * The task's requested or stacked pull request base, resolved by the caller with
   * `taskPullRequestInstruction`. Null when publication uses the repository default.
   */
  stackInstruction?: string | null;
  /**
   * `editable-intent` as the launch read it, so its guidance matches its tool requirement. Absent:
   * read now.
   */
  editableIntent?: boolean;
}

/**
 * The appendix each kind contributes, or null when it contributes none.
 *
 * `Record<TaskKind, …>` is the enforcement, matching `TASK_KIND_INFO`: a new kind does not
 * compile until it has said what its delivery contract is, including saying it is nothing.
 */
/**
 * The ship task's delivered completion handoff, rendered from the SHARED contract.
 *
 * The deferral sentence lists `TaskCompletionContract.deferred` rather than restating it,
 * because this appendix and Foreman's verify prompt have to draw the same line: the
 * verifier judges the durable objective, which routinely still asks for a pull request
 * that this very paragraph forbade, and a second hand-maintained list of deferred actions
 * is exactly how the two surfaces would drift apart. The surrounding prose stays
 * hand-written - this is the text an agent reads on its first turn, and a mechanically
 * assembled paragraph would read worse for no gain - so `test/task-completion.test.ts`
 * pins that both renderings name the same actions.
 */
const SHIP_COMPLETION_CONTRACT = requireCompletionContract("ship");

const SHIP_COMPLETION_HANDOFF = [
  "## Ship task completion handoff",
  "Implement and verify the requested change, commit the scoped work locally on the task branch, then report that the work is complete and end this turn.",
  "Make that local commit before reporting complete: workflow Checks test the session's HEAD commit and never see uncommitted changes. Commit only task-owned files, and do not commit evidence artifacts.",
  `During this initial task turn, do not ${deferredImperativeList(SHIP_COMPLETION_CONTRACT)}, even if the task request or repository instructions normally include those steps.`,
  "Mission Control owns what happens after this completion. Foreman will either start the task's selected workflow or send a later instruction for the direct pull-request path. Only an instruction delivered after this handoff, from Foreman or the workflow, starts push, pull-request, and CI follow-through; it publishes the local commit you already made rather than starting over.",
].join("\n");

/**
 * An unbound chat task's publication paragraph.
 *
 * Nothing publishes a chat task with no workflow: Foreman retires chat without a wrap-up. Its
 * dispatch intent is the human's own first message in the session, so a pull-request request
 * there is the in-session grant the task authorization names. A chat task with a workflow bound
 * renders nothing here and defers to that workflow's Pull Request action, like ship.
 */
const UNBOUND_CHAT_PUBLICATION = [
  "## Chat task publication",
  "No workflow is bound to this chat task, so nothing publishes it for you. Its dispatch message above is the human's own first message in this session: if it, or a later human message in this session, asks for a pull request, that request is the grant, and you may commit, push the task branch, and open that pull request.",
  "Otherwise, commit the scoped work, then say in your reply that the work is committed and not published, and that asking in this session publishes it.",
].join("\n");

/** The kind's contract, or a loud failure - `ship` has one and this file depends on it. */
function requireCompletionContract(kind: TaskKind): TaskCompletionContract {
  const contract = taskCompletionContract(kind);
  if (!contract) throw new Error(`task kind ${kind} has no completion contract to deliver`);
  return contract;
}

const KIND_CONTRACT: Record<TaskKind, (task: Task, inputs: TaskContractInputs) => string | null> = {
  document: (_task, inputs) => documentTaskAppendix(inputs.workflowEvidence === true),
  ship: () => SHIP_COMPLETION_HANDOFF,
  bugfix: () => bugfixTaskAppendix(),
  scout: (task, inputs) => scoutReportAppendix(scoutRepoSlots(task, inputs.fallbackRoot ?? null)),
  plan: planningContract("plan", (skills, workflowBound, task) =>
    planContractAppendix(skills, workflowBound, task.planPolicy?.storage)),
  pipeline: () => null,
  chat: (task) => (task.workflowId === null ? UNBOUND_CHAT_PUBLICATION : null),
  // A tickets follow-up (a row in `shape_ticket_followups`) gets the tickets-only variant.
  shape: planningContract("shape", (skills, workflowBound, task) =>
    shapeContractAppendix(skills, workflowBound, shapeTicketsFollowupFacts(task.id), task.planPolicy?.storage)),
  // A resident's role travels as standing instructions, and it has no completion boundary of
  // its own: it ends only when a human chooses Complete & close.
  resident: () => null,
};

/**
 * A planning kind's delivered contract: its appendix over its resolved skills, then the plan
 * evidence appendix when a Persona will read it. One composer for plan and shape.
 */
function planningContract<K extends PlanningTaskKind>(
  kind: K,
  render: (skills: PlanningSkillInvocationsByKind[K], workflowBound: boolean, task: Task) => string,
): (task: Task, inputs: TaskContractInputs) => string {
  return (task, inputs) => [
    render(requirePlanningSkills(task, inputs, kind), task.workflowId !== null, task),
    ...(inputs.workflowEvidence ? [planWorkflowEvidenceAppendix()] : []),
  ].join("\n\n");
}

/**
 * A planning task's invocations, or a loud failure.
 *
 * Unreachable through either shipped seam, and deliberately not made harmless. Both refuse a
 * planning delivery they cannot resolve the skills for, and they do it before anything is
 * provisioned and before a live agent's checkout is reset - so arriving here means a third
 * seam was added without that refusal. Delivering a contract with a hole in it instead would
 * hand an agent a sentence that points at nothing, which is the one outcome this kind's
 * approved "point at the skills" decision cannot survive. Every field the kind's
 * `PLANNING_SKILLS` row names must be present, so one kind's invocations never satisfy another.
 */
function requirePlanningSkills<K extends PlanningTaskKind>(
  task: Task,
  inputs: TaskContractInputs,
  kind: K,
): PlanningSkillInvocationsByKind[K] {
  const skills = inputs.planSkills as Record<string, string> | null | undefined;
  if (skills && Object.keys(PLANNING_SKILLS[kind]).every((field) => typeof skills[field] === "string")) {
    return skills as unknown as PlanningSkillInvocationsByKind[K];
  }
  throw new Error(
    `${kind} task ${task.id} reached delivery without resolved planning-skill invocations`,
  );
}

/**
 * A grill-first task's resolved Grill action, or a loud failure: both seams refuse a delivery
 * they cannot resolve the grill skill for, so arriving here without it means a third seam was
 * added without that refusal - `requirePlanningSkills`' reason.
 */
function requireGrillFirst(task: Task, inputs: TaskContractInputs): GrillFirstDelivery {
  if (inputs.grillFirst) return inputs.grillFirst;
  throw new Error(`task ${task.id} reached delivery for Grill me first without its resolved Grill action`);
}

/**
 * Where a task with a base branch publishes, or null for one on origin's default branch.
 *
 * Told to the agent rather than enforced by the daemon because the agent is what opens the
 * pull request: every publication path (the workflow's Pull Request action, Foreman's
 * wrap-up, a direct request) ends in the session opening one, and their shared
 * wording says "the default branch". Delivered once, with the task, so it governs each of
 * them for the rest of the session without changing their fixed texts.
 */
export function baseBranchContract(task: Pick<Task, "baseBranch" | "extraRepos">): string | null {
  const base = task.baseBranch;
  if (!base) return null;
  return [
    "## Base branch",
    `This task's base branch is \`${base}\`, not the repository's default branch. Your worktree started from \`origin/${base}\`.`,
    `Open this task's pull request against it (\`${openPullRequestCommand(base)}\`). Wherever an instruction says the default branch - merging it into yours, diffing against it, resolving conflicts with it - use \`origin/${base}\` instead.`,
    ...(task.extraRepos.length > 0
      ? ["This applies to the primary repository only. The other repositories attached to this task keep their own default branch."]
      : []),
  ].join("\n");
}

/**
 * The intent a task is actually delivered: the composed intent, shared authorization, then
 * its kind's contract and eligible evidence instructions.
 *
 * `composedIntent` is whatever the caller has already built - the repo manifest prefix on a
 * multi-repo dispatch, the repository-memory pointer on Pi, the raw intent on an assignment.
 * Composing here rather than in each caller is what makes the ordering deterministic. Broad
 * authorization comes before narrower kind instructions, so the scout's no-PR rule and the
 * ship task's completion handoff remain authoritative for their initial turns.
 */
export function withTaskKindContract(
  task: Task,
  composedIntent: string,
  inputs: TaskContractInputs = {},
): string {
  const appendices = [
    taskHasRepository(task) ? executionAuthorizationContract({
      workflowEvidence: false,
      workflowContinuation: false,
      pullRequestGrant: false,
    }) : null,
    baseBranchContract(task),
    inputs.planDiscovery ?? null,
    // An agent setup task's first step, written by its launch recheck from that recheck's answer.
    inputs.repoSetupFirstStep ?? null,
    // Ahead of the kind's contract, which follows it unchanged: the interview comes first.
    taskGrillsFirst(task) ? grillFirstAppendix(requireGrillFirst(task, inputs)) : null,
    KIND_CONTRACT[task.kind](task, inputs),
    inputs.stackInstruction ?? null,
    // Whether a Persona will read evidence is the workflow's property, resolved once by the
    // eligibility reader this flag arrives from - so it is not re-decided per kind here. A
    // scout dispatched with a Persona workflow gets its report contract AND this one, in that
    // order: handing over the report is what its kind means, and registering proof is what
    // the workflow waiting behind it needs.
    inputs.workflowEvidence ? workflowEvidenceContractAppendix() : null,
    // A session something can judge is told when to propose an intent change itself, only while
    // `editable-intent` is on at launch, so every prompt is unchanged with the preview off.
    (inputs.editableIntent ?? featureEnabled(EDITABLE_INTENT_FLAG_ID)) && KIND_CAN_BE_JUDGED[task.kind] ? INTENT_PROPOSAL_GUIDANCE : null,
  ].filter((value): value is string => value !== null);
  return `${composedIntent}\n\n${appendices.join("\n\n")}`;
}
