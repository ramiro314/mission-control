import { cleanupOwned } from "./cleanup-receipts.ts";
import { absentSlotIdentity } from "./marker.ts";
import { ArchiveCaptureStore } from "../archives/capture-store.ts";
import { getTask, getTaskWorktreeRetention, taskWorkEpisodeForTask } from "../db.ts";
import { LEFTOVER_CHECKOUTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { isRetentionCandidate, taskResourceGeneration } from "../task-resource-generation.ts";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { basename, dirname, join } from "node:path";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { WorktreesConfig, WorktreesConfigPatch } from "@shared/protocol.ts";
import {
  WORKTREE_INVENTORY_LIMITS,
  type LegacyWorktreeClassification,
  type NativeWorktreeSlotView,
  type WorktreeActionAffected,
  type WorktreeActionExecuteResult,
  type WorktreeActionPreview,
  type WorktreeActionRequest,
  type WorktreeActionRisk,
  type WorktreeActionSubmitResult,
  type WorktreeClaimVariableView,
  type WorktreeHistoryOperation,
  type WorktreeInventory,
  type WorktreeOperationOutcome,
  type WorktreeLeftoversView,
  type WorktreeOperationView,
  type WorktreeOwnerView,
  type WorktreeRepositoryView,
  type WorktreeRiskKey,
  type WorktreeSlotDependenciesView,
  type WorktreeWarmLogView,
  type WorktreeWarmOperationView,
  type WorktreeWarmTargetView,
  isWorktreeOwnerKind,
  worktreeOperationPending,
} from "@shared/worktrees.ts";
import { WORKFLOW_EXECUTION_LIMITS } from "@shared/workflow.ts";
import { WORKTREE_WARM_LOGS_DIR } from "../config.ts";
import { run } from "../util/exec.ts";
import { clipUtf8Bytes } from "../util/utf8.ts";
import { unref } from "../util/timers.ts";
import { TailRing } from "../workflows/check-spawn.ts";
import { worktreeRepositoryIdentity } from "../util/git.ts";
import {
  UNCOMMITTED_WORK,
  UNPUBLISHED_COMMITS,
  describeWorktreeResetWork,
  worktreeDiscardedWork,
  worktreeResetWorkKey,
} from "../git/worktree-return-safety.ts";
import type {
  CheckGroupRecovery,
  CheckLeaseManager,
} from "../workflows/check-lease.ts";
import {
  claimVariableNames,
  claimVariablePresence,
  decodeClaimFailure,
  renderClaimArgv,
  type RunningClaim,
} from "./claim.ts";
import { taskOwnerKey } from "./owners.ts";
import { getWorktreesConfig, setWorktreesConfig } from "./config.ts";
import {
  classifyInboxCleanupFailure,
  isInboxCleanableTaskStatus,
  type InboxWorktreeCleanupFailureCode, parseCleanupIssueId, type RecoveryIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { slotOwnerTaskId } from "./cleanup-attention.ts";
import { withWorktreeCleanupLock } from "./cleanup-lock.ts";
import { reserveWorktreeCleanup, worktreePathsOverlap } from "./use-reservation.ts";
import {
  LegacyTreehouseService,
  type LegacyInventoryItem,
  type LegacyOwnerRef,
} from "./legacy-treehouse.ts";
import {
  NativeWorktreeGit,
  type WorktreeGit,
} from "./git.ts";
import {
  SLOT_SETTLE_MS,
  maintenanceCandidates,
  WorktreeManager,
  observedIdleRefusal,
  type NativePoolStatus,
  type NativeSlotStatus,
  type WarmSlotResult,
  type WorktreeOperationSettled,
} from "./manager.ts";
import { runAsWorktreeActor } from "./actor.ts";
import { isHistoryResumeOwnerKey, isTerminalOwnerKey } from "./owners.ts";
import {
  countsTowardCapacity,
  depsCutOff,
  pendingReturnCleanup,
  quarantineAutoRecoverable,
  rebuildOutlook,
  REBUILD_HISTORY_MS,
  REBUILD_NOTICE_THRESHOLD,
  type WorktreePoolRow,
  type WorktreeSlotRow,
} from "./store.ts";
import { indexLockBlocker } from "./index-lock.ts";
import {
  INTERRUPTED_FORGET,
  RECOVER_REFUSES_INTERRUPTED_FORGET,
  registrationRepairQuarantine,
  splitObservationFailure,
} from "./quarantine-reasons.ts";
import { describeRegistrationFix } from "./registration-repair.ts";
import { describeTreeDiscard, type TreeDiscard, type UnownedTreeDiscards } from "./unowned-trees.ts";
import type { OrphanKillRecord } from "./orphan-processes.ts";
import {
  isLeftoverRequest,
  LeftoverRefusal,
  type LeftoverPlannedEntry,
  type LeftoverDisposal,
  type LeftoverRequest,
  type WorktreeLeftovers,
} from "./leftovers.ts";

/** What one automatic leftover removal did. Reasons are the preview's own blockers. */
export type AutomaticLeftoverOutcome =
  | { kind: "acted"; targets: Array<{ id: string; path: string }> }
  | { kind: "would-act"; targets: Array<{ id: string; path: string }> }
  /**
   * `targets` lists only what was already moved before a refusal: a blocked preview moves
   * nothing. `needsOperator` marks a skip only a person can resolve, such as local work.
   * `inconclusive` marks a preview that could not complete a read it needed, such as process
   * occupancy: it proves nothing about the folder, either way.
   */
  | { kind: "skipped"; reasons: string[]; targets: Array<{ id: string; path: string }>; needsOperator?: boolean; inconclusive?: boolean };
import {
  inspectWorktreeOccupancy,
  describeWorktreeOccupants,
  worktreeOccupancyBlocker,
  type WorktreeOccupancy,
} from "./occupancy.ts";

const TOKEN_TTL_MS = 2 * 60_000;

type WorktreeSlotAction = NativeWorktreeSlotView["actions"][number];

/** The most often a running Warm's output tail bumps the worktrees revision. */
const WARM_TAIL_INTERVAL_MS = 1_000;
/** An operation id as it may name a log file. */
const WARM_LOG_ID = /^[A-Za-z0-9_-]{1,128}$/;
const WARM_LOG_NAME = /^([A-Za-z0-9_-]{1,128})\.log$/;

export class WorktreeOperationError extends Error {
  constructor(
    readonly status: 404 | 409 | 422 | 503,
    message: string,
    readonly code: "not-found" | "changed" | "blocked" | "unavailable",
  ) {
    super(message);
  }
}

export interface WorktreeTaskOwner {
  withArchiveRecovery?: import("../tasks.ts").TaskManager["withArchiveRecovery"];
  cleanupTaskCheckout?: import("../tasks.ts").TaskManager["cleanupTaskCheckout"];
  repairMissingSlot?: import("../tasks.ts").TaskManager["repairMissingSlot"];
  get(id: string): WorktreeTaskView | null;
  /** `reclaimed` is present once teardown reached a tree: the paths that came back from it. */
  reclaim(id: string): Promise<{ ok: boolean; error?: string; reclaimed?: readonly string[] }>;
}

export interface WorktreeTaskResource {
  position: number;
  repoRoot: string;
  path: string;
  provider: "mission" | "treehouse" | "git" | null;
  leaseId: string | null;
  branch: string | null;
}

export interface WorktreeTaskView {
  id: string;
  title: string;
  resources: WorktreeTaskResource[];
}

export interface WorktreeOperationsDeps {
  retryUseBlocker?: (issue: RecoveryIssue) => boolean;
  legacy: LegacyTreehouseService;
  tasks: WorktreeTaskOwner;
  checks: CheckLeaseManager;
  checkRecovery: CheckGroupRecovery;
  notifyChanged: () => void;
  now: () => number;
  randomId: () => string;
  diskBytes: (path: string) => Promise<number | null>;
  git: Pick<WorktreeGit, "inspect" | "observedDefaultSha" | "mergedInto">;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  /** Wall-clock budget for measuring every path one preview shows, together. */
  diskMeasureBudgetMs: number;
  /** Schedule that budget's deadline. Injectable so tests do not measure host contention. */
  scheduleDiskMeasureDeadline: (delayMs: number, expire: () => void) => () => void;
  /**
   * Whether each claim variable name would reach a step, and from where: the daemon's
   * environment, else the login-shell snapshot. Never a value.
   */
  claimVariablePresence: (names: readonly string[]) => Promise<WorktreeClaimVariableView[]>;
  /**
   * Operations listed at once - queued, running, and failed reports nobody has dismissed.
   * Further submissions are refused; nothing listed is ever dropped to make room.
   */
  maxOperations: number;
  /** Where each Warm writes its full log. */
  warmLogsDirectory: string;
  /** The most often a running Warm's output may bump the worktrees revision. */
  warmTailIntervalMs: number;
  /** For each slot holding a stale live lease, when that lease last changed. */
  staleLeases: () => ReadonlyMap<string, number>;
  /** Every kind of work a discard loses, including ignored work a slot's own dirty reading does not see. */
  discardedWork: typeof worktreeDiscardedWork;
  /** The kept unowned trees behind Worktrees > Unowned trees, and their guarded removal. */
  unownedTrees: UnownedTreeDiscards;
  /** What deleting a folder loses, for Forget's preview. */
  describeTree: typeof describeTreeDiscard;
  /**
   * What a slot card says of the History Resume a manual owner key names (why a slot it kept is
   * still leased, or that its agent has not appeared), or null to name it plainly.
   */
  historyResumeLabel: (ownerKey: string) => string | null;
  /**
   * The slots Settings > Storage's idle-cache budget removes right now, judged from the
   * observation a `trimIdle` preview is built from; null where nothing supplies it. A named slot
   * the current budget no longer removes blocks the preview, and because Execute rebuilds the
   * preview before removing anything, a budget saved after the dialog opened refuses the run
   * there, on the daemon, whatever the browser has heard.
   */
  trimIdleSelection: ((status: NativePoolStatus[]) => ReadonlySet<string>) | null;
  /**
   * Settings > Worktrees > Leftover checkouts: directories, registrations and pool folders no
   * owner holds. Null where nothing supplies it; its actions then answer not-found.
   */
  leftovers: WorktreeLeftovers | null;
}

interface Observation {
  inventory: WorktreeInventory;
  native: NativePoolStatus[];
  legacy: LegacyInventoryItem[];
  /** Paths an accepted, unfinished cleanup already covers. Set per build, never shared. */
  pending: ReadonlySet<string>;
}

interface HeldPreview {
  preview: WorktreeActionPreview;
  fingerprint: string;
  /** The slots it removes, read here because a removed slot's row can no longer say. */
  removals: ReadonlySet<string>;
  /**
   * The removal targets Git did not recognize when the operator was shown this preview. Only
   * these may be deleted unverified: a target that was registered then, and loses its
   * registration before its turn, is refused instead of riding on someone else's
   * acknowledgement.
   */
  unverifiable: ReadonlySet<string>;
}

type BuiltPreview = Omit<WorktreeActionPreview, "token" | "expiresAt">;

/**
 * One request's preview, built from what is on disk now, and how to carry it out. `prepare`
 * is the one place that chooses an action family; preview and execute both go through it, so a
 * family is added there and nowhere else.
 */
interface PreparedAction {
  built: BuiltPreview;
  /** Slots Git did not recognize while this was built; only the native family reports any. */
  unregistered: ReadonlySet<string>;
  run(held: HeldPreview, acknowledgements: Set<WorktreeRiskKey>, removed: (target: WorktreeActionAffected) => void,
    progress: OperationProgress): Promise<void>;
}

interface HeldOperation {
  view: WorktreeOperationView;
  held: HeldPreview;
  acknowledgements: Set<WorktreeRiskKey>;
  /** Only for a Warm. */
  warm: WarmRun | null;
}

/** A Warm operation's live state. Its log and tail are what the operation view shows. */
interface WarmRun {
  controller: AbortController;
  /** The same bound and ring as a check's tail. */
  ring: TailRing;
  targets: WorktreeWarmTargetView[];
  log: WarmLogFile;
  cancelRequested: boolean;
  /** The pending tail bump, if one is scheduled. */
  timer: ReturnType<typeof setTimeout> | null;
}

/** The most a Warm log keeps of what was recorded before it opened. */
const MAX_EARLY_LOG_BYTES = 64 * 1024;

/**
 * One Warm's full log, opened the first time a Warm holds a slot, so a Warm that skipped every
 * target writes nothing. Appended in order; a write that fails is reported once and the Warm
 * carries on, because the log is a record of the Warm, never a part of it.
 *
 * The log is complete, so it is never cut, and a disk slower than the step is never absorbed
 * in memory either: once the stream's buffer is full, `write` returns a promise that settles on
 * `drain`, and the claim pauses the step's pipes until it does.
 */
export class WarmLogFile {
  private stream: WriteStream | null = null;
  private broken = false;
  /**
   * What the Warm recorded before it first held a slot, such as an earlier target skipped
   * because it was leased meanwhile. Written right after the header when the log opens, so the
   * log still says what happened to every slot; dropped with the operation if it never opens.
   * Only the Warm's own one-line results arrive before a slot is held, so the bound is generous.
   */
  private early: string[] = [];
  private earlyBytes = 0;

  constructor(readonly id: string, readonly path: string, private readonly header: () => string) {}

  get opened(): boolean {
    return this.stream !== null;
  }

  open(): void {
    if (this.stream || this.broken) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const stream = createWriteStream(this.path, { flags: "a", mode: 0o600 });
    stream.on("error", (error) => {
      if (this.broken) return;
      this.broken = true;
      console.warn(`[worktrees] Warm log ${this.path} could not be written: ${error.message}`);
    });
    this.stream = stream;
    this.stream.write(this.header() + this.early.join(""));
    this.early = [];
    this.earlyBytes = 0;
  }

  write(text: string): void | Promise<void> {
    const stream = this.stream;
    if (this.broken || !text) return undefined;
    if (!stream) {
      const bytes = Buffer.byteLength(text, "utf8");
      if (this.earlyBytes + bytes <= MAX_EARLY_LOG_BYTES) {
        this.early.push(text);
        this.earlyBytes += bytes;
      }
      return undefined;
    }
    if (stream.write(text)) return undefined;
    return new Promise<void>((resolve) => {
      const done = (): void => {
        stream.off("drain", done);
        stream.off("error", done);
        stream.off("close", done);
        resolve();
      };
      stream.once("drain", done);
      // A broken or closed log never holds the step: the record stops, the Warm does not.
      stream.once("error", done);
      stream.once("close", done);
    });
  }

  close(): Promise<void> {
    const stream = this.stream;
    if (!stream) return Promise.resolve();
    return new Promise((resolve) => {
      stream.end(() => resolve());
      stream.once("error", () => resolve());
    });
  }
}

/** How far an accepted operation got, which is what its outcome is read from. */
interface OperationProgress {
  /** Slots whose whole part is finished. */
  finished: Set<string>;
  /** A step short of finishing a slot landed, such as a Destroy returning its owner's lease. */
  moved: boolean;
  /** The work itself began, so a failure may have changed a slot and is no refusal. */
  uncertain: boolean;
  /** A Recover or Repair's own reading of its result, which outranks reading the error. */
  settled: WorktreeOperationSettled | null;
}

interface NativeTarget {
  pool: NativePoolStatus;
  slot: NativeSlotStatus;
}

function compact(value: string | null, max = WORKTREE_INVENTORY_LIMITS.textBytes): string | null {
  if (value === null) return null;
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

/**
 * The pool rebuild notice: three or more automatic rebuilds in the last day, counted from the
 * pool's own record of them because the rebuilt slots' rows are gone. Null below the threshold.
 */
export function poolRebuildNotice(pool: Pick<WorktreePoolRow, "recentRebuilds">, now: number): { count: number; since: number } | null {
  const recent = pool.recentRebuilds.filter((rebuild) => rebuild.at > now - REBUILD_HISTORY_MS);
  if (recent.length < REBUILD_NOTICE_THRESHOLD) return null;
  return { count: recent.length, since: Math.min(...recent.map((rebuild) => rebuild.at)) };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function previewFingerprint(
  preview: Omit<WorktreeActionPreview, "token" | "expiresAt">,
): string {
  // Inventory freshness spans every pool. Execution is bound to the rebuilt target set
  // and its safety facts, so unrelated process churn or reconciliation cannot stale it.
  const { inventoryRevision: _inventoryRevision, ...scoped } = preview;
  return digest({
    ...scoped,
    affected: preview.affected.map(({ diskBytes: _diskBytes, ...target }) => target),
  });
}

function taskIdentity(key: string): { id: string; position: number } | null {
  const split = key.lastIndexOf(":");
  if (split <= 0) return null;
  const position = Number(key.slice(split + 1));
  if (!Number.isSafeInteger(position) || position < 0) return null;
  return { id: key.slice(0, split), position };
}

/**
 * Whether a slot's task, the owner of its active lease or else its last one, no longer exists.
 * The same durable lookup `TaskManager` makes before it rebuilds a deleted task's slot, so the
 * card never says a slot waits for an archive nobody will capture.
 */
function taskOwnerGone(slot: WorktreeSlotRow): boolean {
  const active = slot.activeLeaseId !== null;
  const kind = active ? slot.activeOwnerKind : slot.lastReleasedOwnerKind;
  const key = active ? slot.activeOwnerKey : slot.lastReleasedOwnerKey;
  if (kind !== "task" || !key) return false;
  const parsed = taskIdentity(key);
  return parsed !== null && !getTask(parsed.id);
}

/** Only the pool's own proven path can be orphaned: anything else stays exactly as blocked. */
function provenOrphan(pool: NativePoolStatus, slot: NativeSlotStatus): boolean {
  return pool.identityValid && pool.markerValid && slot.nativePath && slot.orphaned !== null;
}

/**
 * A quarantined orphan whose owner still holds it. A failed Git read can quarantine a slot
 * while its lease is live, and Return is how that owner lets go while the files are kept. A
 * lease no domain owner references is stale, and only Destroy clears it; a `warm` lease ends
 * with its maintenance operation.
 */
function orphanReturnable(pool: NativePoolStatus, slot: NativeSlotStatus): boolean {
  return provenOrphan(pool, slot) && slot.slot.state === "quarantined" &&
    slot.slot.activeLeaseId !== null && slot.slot.activeOwnerKind !== null && slot.slot.activeOwnerKey !== null &&
    slot.slot.activeOwnerKind !== "warm" && slot.ownerReferenced === true;
}

function legacyReturnAwaitingVerification(slot: WorktreeSlotRow): boolean {
  return slot.state === "returning" && pendingReturnCleanup(slot) === "legacy";
}

/** Only a positive domain lookup can detach an orphan from task/check cleanup. */
function staleQuarantineLease(status: NativeSlotStatus): boolean {
  return status.slot.state === "quarantined" && status.slot.activeLeaseId !== null &&
    status.ownerReferenced === false;
}

function ownerView(
  status: NativeSlotStatus,
  task: WorktreeTaskOwner,
  historyResumeLabel: (ownerKey: string) => string | null,
  isWarmOperation: (key: string) => boolean = () => false,
): WorktreeOwnerView | null {
  const kind = status.slot.activeOwnerKind;
  const key = status.slot.activeOwnerKey;
  if (!isWorktreeOwnerKind(kind) || !key) return null;
  if (kind === "task") {
    const parsed = taskIdentity(key);
    const row = parsed ? task.get(parsed.id) : null;
    const retainedTask = parsed ? getTask(parsed.id) : null;
    const retention = retainedTask && isRetentionCandidate(retainedTask) ? getTaskWorktreeRetention(retainedTask.id) : null;
    return {
      kind, key, label: row?.title ?? `Task ${parsed?.id ?? key}`,
      ...(retainedTask && retention && retention.cleanupDueAt > 0 && retention.generation === taskResourceGeneration(retainedTask)
        ? { cleanupDueAt: retention.cleanupDueAt } : {}),
    };
  }
  return {
    kind,
    key,
    label: kind === "check"
      ? `Check ${key}`
      : kind === "warm"
        ? isWarmOperation(key) ? "Warming this slot ahead of time" : "Held for worktree maintenance"
        : manualLabel(key, historyResumeLabel),
  };
}

/**
 * A manual lease Open terminal or a History Resume took, one named by `make session --label`,
 * or by its key alone.
 */
function manualLabel(key: string, historyResumeLabel: (ownerKey: string) => string | null): string {
  if (isTerminalOwnerKey(key)) return "Terminal from Settings";
  if (isHistoryResumeOwnerKey(key)) return historyResumeLabel(key) ?? "Resumed History session";
  const separator = key.indexOf(":");
  const label = separator === -1 ? "" : key.slice(separator + 1);
  return label ? `Manual lease ${key.slice(0, 8)}: ${label}` : `Manual lease ${key.slice(0, 8)}`;
}

/**
 * A quarantined slot its active owner still references. That owner's ordinary Return brings it
 * back, so the card names the owner and offers Return. A `warm` lease is a Warm's own, and the
 * Warm returns it when it ends.
 */
function ownerReturns(status: NativeSlotStatus, owner: WorktreeOwnerView | null): boolean {
  return status.slot.state === "quarantined" && status.ownerReferenced === true &&
    owner !== null && owner.kind !== "warm";
}

/**
 * The operation a request's history rows name, or null for one that records none: Reconcile
 * re-observes and leaves its own transitions, and an Unowned trees removal has no slot.
 */
function historyOperation(action: WorktreeActionRequest["action"]): WorktreeHistoryOperation | null {
  switch (action) {
    case "return":
    case "legacyReturn":
      return "return";
    case "destroy":
    case "prune":
    case "warm":
    case "recover":
    case "repair":
    case "forget":
      return action;
    case "trimIdle":
      // The idle-cache budget's removal is a prune of the slots it chose.
      return "prune";
    case "reconcile":
    // Rebuild layer clears an available slot's prepared layer and leaves its state alone.
    case "rebuildLayer":
    case "removeUnowned":
    case "removeLeftovers":
    case "pruneRegistrations":
    case "removeEmptyOrdinals":
      return null;
  }
}

/** A Warm decides each slot on its own turn, so each row carries that slot's own result. */
function warmOutcome(result: WarmSlotResult): WorktreeOperationOutcome {
  switch (result.outcome) {
    case "warmed":
      return "done";
    case "skipped":
      return "refused";
    case "claimFailed":
    case "cancelled":
      return "partial";
    case "failed":
      return "failed";
  }
}

/**
 * The recovery checks a reset to the remote default settles: it discards work only with the
 * operator's acknowledgement, moves HEAD to the default, and clears a lease whose owner it has
 * proven gone. Every other check guards something the reset relies on, so failing one blocks
 * both ways of recovering.
 */
const RESET_SETTLES = new Set(["Clean tree", "Detached HEAD", "Recorded HEAD", "Merged into remote default", "Final Git recheck"]);

/**
 * How Recover brings this slot back: in place when the proof passes and no `index.lock` is left,
 * by the reset when only what the reset settles stands in the way, otherwise not at all. A
 * lease left on the slot is the reset's to clear only when its identity is complete; whether
 * its owner is gone is the preview's and the reset's own owner check.
 */
function recoverMode(
  slot: WorktreeSlotRow,
  failed: readonly { label: string }[],
  lockExists: boolean,
): "inPlace" | "reset" | "blocked" {
  const completeLease = slot.activeLeaseId !== null && slot.activeOwnerKind !== null && slot.activeOwnerKey !== null;
  const settled = failed.every((check) => RESET_SETTLES.has(check.label) || (check.label === "No active lease" && completeLease));
  if (!settled) return "blocked";
  return failed.length === 0 && !lockExists ? "inPlace" : "reset";
}

function ownerGoneBlocker(status: NativeSlotStatus): string {
  return `Slot ${status.slot.ordinal}'s owner no longer references it; Recover it instead.`;
}

function ownerUnknownBlocker(status: NativeSlotStatus): string {
  return `Whether slot ${status.slot.ordinal}'s owner still references it is unknown.`;
}

/**
 * Why a slot under a `warm` lease cannot be acted on, and what gets it back. A Warm interrupted
 * by a restart, or an older build's seed source, is not coming back: reconcile returns its lease,
 * and when it cannot, the slot is quarantined with the dead owner still on it, which Recover
 * clears.
 */
function warmOwnerBlocker(status: NativeSlotStatus): string {
  if (status.ownerReferenced === true) {
    // Upstream's wording for live worktree maintenance, which names the slot.
    return `Worktree maintenance holds slot ${status.slot.ordinal} and returns it when it ends.`;
  }
  if (status.ownerReferenced === null) return ownerUnknownBlocker(status);
  return status.slot.state === "quarantined"
    ? ownerGoneBlocker(status)
    : `The maintenance that held slot ${status.slot.ordinal} is gone; Reconcile returns its lease.`;
}

/**
 * A warm slot carries its dependency install, so a full `du` is routinely seconds per path -
 * measured at seven on a 1.3 GiB checkout - and it used to sit in front of every preview
 * dialog. The size is context for the operator, not a safety fact (the fingerprint ignores
 * it), so it gets a short budget and reads "size unknown" when the walk cannot finish.
 */
const DISK_MEASURE_BUDGET_MS = 1_500;
/**
 * A bulk selection can name up to `bulkSlots` paths. Walking all of them at once is its own
 * disk storm, so a preview runs at most this many walks at a time and starts none after its
 * budget is spent: the rest read "size unknown" and the dialog opens on time.
 */
const DISK_MEASURE_CONCURRENCY = 4;

async function defaultDiskBytes(path: string): Promise<number | null> {
  try {
    const result = await run("du", ["-sk", path], { timeoutMs: DISK_MEASURE_BUDGET_MS, maxBuffer: 16 * 1024 });
    if (result.code !== 0 || result.outcomeUnknown || result.overflowed) return null;
    const kib = Number(result.stdout.trim().split(/\s+/)[0]);
    return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : null;
  } catch {
    return null;
  }
}

function risk(
  key: WorktreeRiskKey,
  label: string,
  acknowledgeable: boolean,
): WorktreeActionRisk {
  return { key, label, acknowledgeable };
}

function uniqRisks(risks: WorktreeActionRisk[]): WorktreeActionRisk[] {
  const unique = new Map<WorktreeRiskKey, WorktreeActionRisk>();
  for (const entry of risks) {
    const current = unique.get(entry.key);
    unique.set(entry.key, current
      ? { ...current, acknowledgeable: current.acknowledgeable && entry.acknowledgeable }
      : entry);
  }
  return [...unique.values()];
}

/**
 * A slot's dependency state for Settings, from the durable row, the claim running in it right
 * now (if any) and the pool claim's fingerprint at the last fetched default branch. Pure: the
 * inventory never fetches and never runs a claim to answer this.
 *
 * Null when the pool has no claim configured, because then there is nothing to be current or
 * stale against.
 */
export function slotDependencies(input: {
  hasClaim: boolean;
  slot: Pick<WorktreeSlotRow, "depsState" | "depsFingerprint" | "depsFingerprintSha" | "depsClaimedAt" | "depsLastError">;
  running: RunningClaim | null;
  defaultSha: string | null;
  defaultFingerprint: string | null;
}): WorktreeSlotDependenciesView | null {
  if (!input.hasClaim) return null;
  const { slot, running } = input;
  const base = { fingerprintSha: slot.depsFingerprintSha, claimedAt: slot.depsClaimedAt };
  if (running) {
    return {
      ...base,
      state: "installing",
      claimId: running.id,
      startedAt: running.startedAt,
      step: running.step
        ? {
            step: running.step.step,
            stepCount: running.step.stepCount,
            command: renderClaimArgv(running.step.argv),
            startedAt: running.step.startedAt,
          }
        : null,
    };
  }
  // A write-ahead with no claim running, `interrupted`, or a state a later build wrote: the
  // slot's last claim was cut off, and nothing about it can be trusted as current.
  // Startup records a write-ahead as interrupted; the next claim starts cold either way.
  if (depsCutOff(slot.depsState)) return { ...base, state: "interrupted" };
  switch (slot.depsState) {
    case null:
      return { ...base, state: "never" };
    case "current": {
      // Judged only when both sides have a fingerprint and the default commit is known. A claim
      // with no fingerprint paths runs on every lease, so it is never stale; an unknown default
      // is not evidence of staleness.
      if (slot.depsFingerprint === null || input.defaultFingerprint === null || input.defaultSha === null) {
        return { ...base, state: "current", defaultSha: null };
      }
      return slot.depsFingerprint === input.defaultFingerprint
        ? { ...base, state: "current", defaultSha: input.defaultSha }
        : { ...base, state: "stale", defaultSha: input.defaultSha };
    }
    default:
      // Decoded and bounded where the record is written; values were redacted before it was.
      return { ...base, state: "failed", failure: decodeClaimFailure(slot.depsLastError ?? "") };
  }
}

export class WorktreeOperationsService {
  private readonly deps: WorktreeOperationsDeps;
  private readonly tokens = new Map<string, HeldPreview>();
  /** Each built Recover preview's work set (`worktreeResetWorkKey`), for execute to hold the reset to. */
  private readonly recoverWork = new WeakMap<object, string>();
  /** Each built Recover preview whose proof passed, so execute recovers it in place without a reset. */
  private readonly recoverInPlace = new WeakSet<object>();
  /** Each built re-registering Repair preview's commit, for execute to register at. */
  private readonly reregisterCommit = new WeakMap<object, string>();
  private legacyVisibleRevision: string | null = null;
  private observing: Promise<Observation> | null = null;
  private nextObservation: Promise<Observation> | null = null;
  private readonly operations = new Map<string, HeldOperation>();
  private queue: Promise<void> = Promise.resolve();
  /**
   * Warms run one after another on their own queue. A Warm can run for as long as its claim's
   * limit, and a cleanup queued behind it would wait all that time for nothing: the two never
   * share a target, because each one's targets are pending to the other.
   */
  private warmQueue: Promise<void> = Promise.resolve();

  constructor(
    readonly manager: WorktreeManager,
    deps: Partial<WorktreeOperationsDeps> &
      Pick<WorktreeOperationsDeps, "tasks" | "checks" | "checkRecovery" | "notifyChanged">,
  ) {
    this.deps = {
      legacy: new LegacyTreehouseService(),
      now: Date.now,
      randomId: randomUUID,
      diskBytes: defaultDiskBytes,
      git: new NativeWorktreeGit(),
      occupancy: inspectWorktreeOccupancy,
      diskMeasureBudgetMs: DISK_MEASURE_BUDGET_MS,
      scheduleDiskMeasureDeadline: (delayMs, expire) => {
        const timer = setTimeout(expire, delayMs);
        return () => clearTimeout(timer);
      },
      maxOperations: WORKTREE_INVENTORY_LIMITS.operations,
      claimVariablePresence,
      warmLogsDirectory: WORKTREE_WARM_LOGS_DIR,
      warmTailIntervalMs: WARM_TAIL_INTERVAL_MS,
      staleLeases: () => new Map(),
      discardedWork: worktreeDiscardedWork,
      describeTree: describeTreeDiscard,
      historyResumeLabel: () => null,
      unownedTrees: {
        kept: () => [],
        describe: async () => null,
        discard: async () => "unowned trees are unavailable",
      },
      trimIdleSelection: null,
      leftovers: null,
      ...deps,
    };
  }

  config(): WorktreesConfig {
    return getWorktreesConfig();
  }

  async setConfig(patch: WorktreesConfigPatch): Promise<WorktreesConfig> {
    return withWorktreeCleanupLock(() => this.applyConfig(patch));
  }

  /** The settings tool edits scalar limits in the same turn as authorization. */
  setLimits(patch: WorktreesConfigPatch): WorktreesConfig {
    for (const override of Object.values(patch.repositories ?? {})) {
      if (!override || override.setupArgv !== undefined || override.preservePaths !== undefined || override.claim !== undefined) {
        throw new Error("Repository setup, preservation, and claim settings require a serialized save.");
      }
    }
    return this.applyConfig(patch);
  }

  private applyConfig(patch: WorktreesConfigPatch): WorktreesConfig {
    const config = setWorktreesConfig(patch);
    this.tokens.clear();
    this.deps.notifyChanged();
    return config;
  }

  async inventory(): Promise<WorktreeInventory> {
    const { inventory } = await this.sharedObservation();
    return { ...inventory, operations: this.operationViews(), unownedTrees: this.deps.unownedTrees.kept() };
  }

  /** Leftover checkouts, or null while the preview is off or nothing supplies them. */
  async leftoverInventory(): Promise<WorktreeLeftoversView | null> {
    if (!this.deps.leftovers || !featureEnabled(LEFTOVER_CHECKOUTS_FLAG_ID)) return null;
    return this.deps.leftovers.inventory();
  }

  /** Leftover checkouts owner, exposed for direct Inbox cleanup without duplicating guards. */
  get leftovers(): WorktreeLeftovers | null {
    return this.deps.leftovers;
  }

  async cleanupOccupied(issue: RecoveryIssue) {
    return !!await worktreeOccupancyBlocker(this.deps.occupancy, [issue.path]) ||
      !!this.deps.retryUseBlocker?.(issue);
  }

  cleanupPending(path: string): boolean {
    return worktreePathsOverlap([path], [...this.pendingPaths(null)]);
  }

  async withArchiveRecovery(taskId: string, path: string, publish: () => Promise<boolean>) {
    return this.deps.tasks.withArchiveRecovery?.(taskId, path, publish) ?? false;
  }

  get cleanupTaskCheckout() {
    return this.deps.tasks.cleanupTaskCheckout;
  }

  async repairRecord(issue: RecoveryIssue, commit: boolean, current: () => boolean) {
    const id = parseCleanupIssueId(issue.recovery.sourceId);
    const slot = id && id.targetKind === "pool-slot" && this.manager.store.slot(id.key);
    if (!slot || slot.path !== issue.path || !issue.repoRoot || !issue.recovery.repository ||
        !this.deps.tasks.repairMissingSlot) return false;
    return this.deps.tasks.repairMissingSlot(slot, issue.repoRoot, issue.recovery.repository, commit, current);
  }

  /** Fingerprint the selected owner's safety inputs without including volatile
   * size estimates or widening the operation to sibling checkouts. */
  cleanupRevision(issue: RecoveryIssue): string {
    const task = issue.ownership.kind === "task" ? getTask(issue.ownership.taskId) : null;
    const slotId = parseCleanupIssueId(issue.recovery.sourceId);
    const slot = slotId?.targetKind === "pool-slot" ? this.manager.store.slot(slotId.key)
      : this.manager.store.slots().find(row => row.path === issue.path);
    const pool = issue.recovery.recoveryAction === "repair" && slot && this.manager.store.poolForSlot(slot.id);
    return digest([
      pool && [pool.id, pool.mainCheckoutRoot, pool.gitCommonDirectory, absentSlotIdentity(pool.poolPath, pool.id, issue.path)],
      issue.recovery.recoveryAction && task && [taskWorkEpisodeForTask(task.id)?.episodeId,
        new ArchiveCaptureStore().forTask(task.id).map(job => [job.archiveId, job.status, job.sourceUnavailable])],
      this.config(), issue.recovery, issue.repoRoot, issue.path, issue.branch, issue.risks,
      issue.blockingFilesTotal, issue.unpushedCommitsTotal, issue.blockingFiles, issue.unpushedCommits,
      task && [task.status, taskResourceGeneration(task)],
      slot && [slot.id, slot.version, slot.activeLeaseId, slot.activeOwnerKey],
    ]);
  }

  /** Run `work` on the cleanup queue: after every cleanup accepted before it, before any after. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  /**
   * Directly return or destroy one native pool slot for the Attention Inbox, reusing this
   * service's pool-slot ownership, occupancy, and release/destroy paths without requiring an
   * interactive Settings preview token round-trip. Callers serialize via `exclusive(...)`.
   */
  async resetOrDestroySlotForInbox(slotId: string): Promise<
    | { ok: true; reclaimedTaskId?: string }
    | { ok: false; code: InboxWorktreeCleanupFailureCode; error: string }
  > {
    const slot = this.manager.store.slot(slotId);
    if (!slot) return { ok: false, code: "not-found", error: "pool slot no longer exists" };
    if (slot.activeOwnerKind === "warm") {
      return { ok: false, code: "occupied", error: "worktree maintenance holds this slot and returns it when it ends" };
    }
    const ownerTaskId = slotOwnerTaskId(slot);
    const ownerTask = ownerTaskId ? getTask(ownerTaskId) : null;
    if (ownerTask && !isInboxCleanableTaskStatus(ownerTask.status)) {
      return {
        ok: false,
        code: "active-task",
        error: `slot is owned by non-terminal task "${ownerTask.title}" (${ownerTask.status})`,
      };
    }
    // Reclaiming a task-owned slot tears down every checkout that task owns (including any
    // secondary Git checkouts), so reserve and verify occupancy across all of them together.
    const guardPaths = [...new Set([
      slot.path,
      ...(ownerTask
        ? taskRepoRefs(ownerTask).map((ref) => ref.worktreePath).filter((path): path is string => Boolean(path))
        : []),
    ])];
    using reservation = reserveWorktreeCleanup(guardPaths);
    if (!reservation) {
      return { ok: false, code: "occupied", error: "a launch, resume, dispatch, or cleanup has reserved this slot" };
    }
    const occupancy = await worktreeOccupancyBlocker(this.deps.occupancy, guardPaths);
    if (occupancy) return { ok: false, code: "occupied", error: occupancy };

    let reclaimedTaskId: string | undefined;
    const outcome = await this.manager.runChangeBatch(async (): Promise<
      | { ok: true; reclaimedTaskId?: string }
      | { ok: false; code: InboxWorktreeCleanupFailureCode; error: string }
    > => {
      const current = this.manager.store.slot(slotId);
      if (!current) return { ok: true };
      if (current.activeLeaseId !== null && current.activeOwnerKind && current.activeOwnerKey) {
        if (current.activeOwnerKind === "task") {
          const liveOwnerId = slotOwnerTaskId(current);
          const liveTask = liveOwnerId ? getTask(liveOwnerId) : null;
          if (liveTask) {
            if (!isInboxCleanableTaskStatus(liveTask.status)) {
              return {
                ok: false,
                code: "active-task",
                error: `slot is owned by non-terminal task "${liveTask.title}" (${liveTask.status})`,
              };
            }
            const livePaths = taskRepoRefs(liveTask)
              .map((ref) => ref.worktreePath)
              .filter((path): path is string => Boolean(path));
            const extraPaths = livePaths.filter((path) => !guardPaths.includes(path));
            let extraReservation: Disposable | null = null;
            if (extraPaths.length > 0) {
              extraReservation = reserveWorktreeCleanup(extraPaths);
              if (!extraReservation) {
                return {
                  ok: false,
                  code: "occupied",
                  error: "a launch, resume, dispatch, or cleanup has reserved a task checkout",
                };
              }
            }
            try {
              const taskOccupancy = await worktreeOccupancyBlocker(this.deps.occupancy, livePaths);
              if (taskOccupancy) return { ok: false, code: "occupied", error: taskOccupancy };
              const reclaimed = await this.deps.tasks.reclaim(liveTask.id);
              if (!reclaimed.ok) {
                const err = reclaimed.error ?? "task cleanup was refused";
                return { ok: false, code: classifyInboxCleanupFailure(err), error: err };
              }
              reclaimedTaskId = liveTask.id;
            } finally {
              extraReservation?.[Symbol.dispose]();
            }
          } else if (current.state === "leased" || current.state === "returning") {
            const released = await this.releaseLeaseForInbox(slotId, current.path, "task", current.activeOwnerKey);
            if (released !== "continue") return released;
          }
        } else if (current.activeOwnerKind === "check") {
          const recovered = await this.deps.checks.recoverForOperator(current.activeOwnerKey, this.deps.checkRecovery);
          if (recovered.outcome !== "returned" && recovered.outcome !== "lost") {
            return { ok: false, code: classifyInboxCleanupFailure(recovered.reason), error: recovered.reason };
          }
        } else if (current.activeOwnerKind === "manual") {
          const released = await this.releaseLeaseForInbox(slotId, current.path, "manual", current.activeOwnerKey);
          if (released !== "continue") return released;
        } else {
          return { ok: false, code: "occupied", error: "worktree maintenance holds this slot and returns it when it ends" };
        }
      }

      const afterRelease = this.manager.store.slot(slotId);
      if (!afterRelease || afterRelease.state === "available") {
        return reclaimedTaskId ? { ok: true, reclaimedTaskId } : { ok: true };
      }
      if (afterRelease.state !== "quarantined") {
        return { ok: false, code: "git-error", error: `slot is ${afterRelease.state}, not removable` };
      }
      const freshOccupancy = await worktreeOccupancyBlocker(this.deps.occupancy, [afterRelease.path]);
      if (freshOccupancy) return { ok: false, code: "occupied", error: freshOccupancy };
      const removed = await this.manager.removeSlot({
        slotId: afterRelease.id,
        expectedVersion: afterRelease.version,
        allowStaleLease: true,
        allowDirty: "including-preserved",
        allowUnmerged: true,
        allowUnverifiable: true,
        skipMergeProof: true,
      });
      if (removed.outcome === "removed" || removed.outcome === "alreadyRemoved") {
        return reclaimedTaskId ? { ok: true, reclaimedTaskId } : { ok: true };
      }
      return { ok: false, code: classifyInboxCleanupFailure(removed.reason), error: removed.reason };
    }, true, this.deps.notifyChanged);
    return outcome;
  }

  /**
   * Release an active deleted-task or manual lease on a slot; returns `{ ok: true }` when the
   * slot returned cleanly to available, a failure result when blocked, or `"continue"` when the
   * slot remains quarantined and should fall through to `removeSlot`.
   */
  private async releaseLeaseForInbox(
    slotId: string,
    path: string,
    ownerKind: "task" | "manual",
    ownerKey: string,
  ): Promise<
    | "continue"
    | { ok: true }
    | { ok: false; code: InboxWorktreeCleanupFailureCode; error: string }
  > {
    const found = this.manager.lookupLease({ path, owner: { kind: ownerKind, key: ownerKey } });
    if (found.state !== "active") return "continue";
    const released = await this.manager.release(found.lease, {
      ownerAuthorized: true,
      requireClean: false,
    });
    if (released.outcome === "released" || released.outcome === "alreadyReleased") {
      const after = this.manager.store.slot(slotId);
      return !after || after.state === "available" ? { ok: true } : "continue";
    }
    const code = classifyInboxCleanupFailure(released.reason);
    if (code === "occupied") return { ok: false, code, error: released.reason };
    // If release failed and left/moved the slot into quarantine, fall through to destroy.
    const after = this.manager.store.slot(slotId);
    return after && after.state === "quarantined" ? "continue" : { ok: false, code, error: released.reason };
  }

  /** The same view for automatic worktree cleanup, which its own preview flag gates. */
  async leftoverInventoryForSweep(): Promise<WorktreeLeftoversView | null> {
    return this.deps.leftovers ? this.deps.leftovers.inventory() : null;
  }

  /**
   * One automatic leftover removal, on the SAME ordered queue as every operator cleanup, so the
   * two never race through one folder. It builds the ordinary preview from current state (every
   * owner, process, Git and content check a person's preview runs), and a preview with any
   * blocker, or with local files no commit holds, is skipped with its reason, never forced.
   * `disposal` moves what is taken to the holding area instead of deleting it. Without a
   * disposal it only reports what it would do (Dry run).
   */
  /** `beforeRemove` is asked right before each removal that bypasses the holding area. */
  automaticLeftover(
    request: LeftoverRequest, disposal: LeftoverDisposal | null, beforeRemove?: () => string | null,
  ): Promise<AutomaticLeftoverOutcome> {
    const run = async (): Promise<AutomaticLeftoverOutcome> => {
      const leftovers = this.deps.leftovers;
      if (!leftovers) return { kind: "skipped", reasons: ["leftover checkouts are not available"], targets: [] };
      const part = await leftovers.preview(request, this.pendingPaths(null));
      const targets = part.affected.map(({ id, path }) => ({ id, path }));
      if (cleanupOwned(targets.map(target => target.path))) {
        return { kind: "skipped", reasons: ["Inbox cleanup is pending"], targets: [], inconclusive: true };
      }
      if (part.blockers.length > 0) {
        const inconclusive = part.risks.some((risk) => risk.key === "unknown-occupancy");
        return { kind: "skipped", reasons: part.blockers, targets: [], ...(inconclusive ? { inconclusive } : {}) };
      }
      // Files no commit holds are uncommitted work. An operator's removal archives them after an
      // acknowledgement; an automatic one never decides that for them, so it leaves the folder.
      if (part.risks.some((risk) => risk.key === "local-files")) {
        return {
          kind: "skipped", targets: [], needsOperator: true,
          reasons: ["it holds files no commit holds; review it in Settings > Worktrees > Leftover checkouts"],
        };
      }
      if (!disposal) return { kind: "would-act", targets };
      const removed: Array<{ id: string; path: string }> = [];
      try {
        await leftovers.execute(request, part.affected, part.plan, (target) => removed.push({ id: target.id, path: target.path }),
          disposal, beforeRemove);
      } catch (error) {
        return { kind: "skipped", reasons: [error instanceof Error ? error.message : String(error)], targets: removed };
      } finally {
        // Only a move is news. A refusal that put everything back changed nothing on disk.
        if (removed.length > 0) this.deps.notifyChanged();
      }
      return { kind: "acted", targets: removed };
    };
    const result = this.queue.then(run);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  /**
   * Inventory reads share observations. Every open window refreshes on the same
   * invalidation, and each full observation is Git and process work across every pool;
   * running one per caller is how the pane slowed itself down.
   *
   * A caller never joins an observation that was already running when it asked - that one
   * may predate the change it is refreshing for. It waits for the next one instead, and every
   * caller arriving meanwhile shares that same next one: at most one running and one queued.
   * Previews and execute's safety rebuild bypass this and always observe fresh.
   */
  private sharedObservation(): Promise<Observation> {
    if (!this.observing) return this.startObservation();
    this.nextObservation ??= this.observing.then(() => {}, () => {}).then(() => {
      this.nextObservation = null;
      return this.startObservation();
    });
    return this.nextObservation;
  }

  private startObservation(): Promise<Observation> {
    const running: Promise<Observation> = this.observe().finally(() => {
      if (this.observing === running) this.observing = null;
    });
    this.observing = running;
    return running;
  }

  private async observe(): Promise<Observation> {
    let native: NativePoolStatus[];
    try {
      native = await this.manager.status();
    } catch (error) {
      throw new WorktreeOperationError(503, `native worktree inventory unavailable: ${compact(String(error))}`, "unavailable");
    }
    let legacyCapability: Awaited<ReturnType<LegacyTreehouseService["capabilities"]>>;
    let legacy: LegacyInventoryItem[];
    try {
      [legacyCapability, legacy] = await Promise.all([
        this.deps.legacy.capabilities(),
        this.deps.legacy.inventory(),
      ]);
    } catch (error) {
      throw new WorktreeOperationError(503, `legacy worktree inventory unavailable: ${compact(String(error))}`, "unavailable");
    }
    const shown = native.slice(0, WORKTREE_INVENTORY_LIMITS.repositories);
    // One presence read for every pool together, so a login-shell probe is asked at most once.
    const claimNames = [...new Set(shown.flatMap((pool) => claimVariableNames(pool.policy.claim)))].sort();
    let presence = new Map<string, WorktreeClaimVariableView>();
    if (claimNames.length > 0) {
      try {
        presence = new Map((await this.deps.claimVariablePresence(claimNames)).map((entry) => [entry.name, entry]));
      } catch {
        presence = new Map();
      }
    }
    const running = new Map(this.manager.claims.list().map((claim) => [claim.slotId, claim]));
    let staleLeases: ReadonlyMap<string, number> = new Map();
    try {
      staleLeases = this.deps.staleLeases();
    } catch {
      // A chip is context. An unreadable clock shows none rather than failing the inventory.
    }
    // A slot the rebuild would refuse for a mounted volume needs its operator, not a promise:
    // a maintenance rebuild, or a task slot's once its archive is captured, which refuses too.
    const mountBlocked = await this.manager.rebuildsBlockedByMounts(shown
        .flatMap((pool) => pool.slots.slice(0, WORKTREE_INVENTORY_LIMITS.slotsPerRepository))
        .filter((entry) => entry.slot.state === "quarantined" && rebuildOutlook(entry.slot, taskOwnerGone(entry.slot), entry.dirty === true) !== "operator")
        .map((entry) => entry.slot.path));
    const repositories: WorktreeRepositoryView[] = [];
    for (const pool of shown) {
      const slots = pool.slots
        .slice(0, WORKTREE_INVENTORY_LIMITS.slotsPerRepository)
        .map((entry) => {
          const owner = ownerView(entry, this.deps.tasks, this.deps.historyResumeLabel, (key) => this.operations.has(key));
          const processes = entry.occupancy.status === "known"
            ? { state: "known" as const, count: entry.occupancy.occupants.length, reason: describeWorktreeOccupants(entry.occupancy.occupants) }
            : { state: "unknown" as const, count: null, reason: compact(entry.occupancy.reason) };
          const exact = pool.identityValid && pool.markerValid && entry.nativePath &&
            entry.registered === true && entry.repositoryMatches === true;
          // Git cannot speak for an orphaned slot, so `exact` never holds for one. Destroy is
          // the one way out, and the preview names exactly what it cannot verify.
          const orphaned = provenOrphan(pool, entry);
          const actions: WorktreeSlotAction[] = [];
          // A `warm` lease belongs to a maintenance operation, which returns it the moment it
          // ends. Nothing an operator could do to it here would be safer than that.
          if (entry.slot.state === "leased") {
            if (entry.slot.activeOwnerKind !== "warm") actions.push("return", "destroy");
          }
          else if (exact && legacyReturnAwaitingVerification(entry.slot) && owner && owner.kind !== "warm") {
            actions.push("return");
          }
          else if ((entry.slot.state === "available" || entry.slot.state === "quarantined") && (exact || orphaned)) {
            // A quarantine whose owner is still referenced comes back through that owner's own
            // return, which accepts a quarantined lease. The preview refuses it while a process
            // is inside. An orphaned one's owner lets go of it without a reset.
            if (exact ? ownerReturns(entry, owner) : orphanReturnable(pool, entry)) actions.push("return");
            actions.push("destroy");
          }
          // Recover is for a quarantine nobody is still working in: its owner, if it had one,
          // is positively gone. The preview and the manager each re-read that. A Forget cut off
          // here is never recovered: only finishing it is safe for what the delete left.
          if (
            entry.slot.state === "quarantined" && exact && entry.ownerReferenced === false &&
            entry.slot.quarantineReason !== INTERRUPTED_FORGET
          ) {
            actions.push("recover");
          }
          // Repair is Recover's way in when Git's registration is what is wrong, so it asks for
          // none of the `exact` proofs its own fixes are about to restore.
          if (
            entry.slot.state === "quarantined" && registrationRepairQuarantine(entry.slot.quarantineReason) &&
            entry.ownerReferenced === false && pool.identityValid && pool.markerValid && entry.nativePath
          ) {
            actions.push("repair");
          }
          // Forget is what is left when Repair has no answer, under the same proofs of the owner
          // and the pool. Its preview reads every fact again.
          if (
            entry.forgetCause !== null && entry.ownerReferenced === false &&
            pool.identityValid && pool.markerValid && entry.nativePath
          ) {
            actions.push("forget");
          }
          // Warm prepares an idle slot ahead of time: one acquisition's own rule calls idle, in a
          // pool whose claim it would run. The preview applies the same rule.
          if (pool.policy.enabled && pool.policy.claim && pool.identityValid && pool.markerValid && !observedIdleRefusal(entry)) {
            actions.push("warm");
          }
          const preparedLayer = entry.slot.preparedLayer;
          if (preparedLayer?.length && entry.slot.state === "available" && entry.slot.activeLeaseId === null && exact) {
            actions.push("rebuildLayer");
          }
          return {
            id: entry.slot.id,
            poolId: pool.pool.id,
            provider: "mission" as const,
            ordinal: entry.slot.ordinal,
            state: entry.slot.state,
            version: entry.slot.version,
            path: entry.slot.path,
            owner,
            leaseAgeMs: entry.slot.leasedAt === null ? null : Math.max(0, this.deps.now() - entry.slot.leasedAt),
            staleSince: entry.ownerReferenced === true ? staleLeases.get(entry.slot.id) ?? null : null,
            head: entry.observedHead,
            defaultRelation: entry.mergedIntoDefault === null
              ? "unknown" as const
              : entry.mergedIntoDefault
                ? "merged" as const
                : "unmerged" as const,
            dirty: entry.dirty,
            processes,
            occupants: entry.occupancy.status === "known"
              ? entry.occupancy.occupants.slice(0, WORKTREE_INVENTORY_LIMITS.occupantsPerSlot).map((occupant) => ({
                pid: occupant.pid,
                command: clipUtf8Bytes(occupant.command, WORKTREE_INVENTORY_LIMITS.occupantCommandBytes),
                startedAt: occupant.startMs,
                knownOwner: occupant.knownOwner && clipUtf8Bytes(occupant.knownOwner, WORKTREE_INVENTORY_LIMITS.textBytes),
                session: occupant.session
                  ? { id: occupant.session.id, name: clipUtf8Bytes(occupant.session.name, WORKTREE_INVENTORY_LIMITS.textBytes) }
                  : null,
              }))
              : [],
            // Recursive size walks are intentionally absent from inventory. Large warm
            // dependency caches made one settings read launch a `du` over every slot,
            // saturating disk and holding the page for seconds. A destructive preview
            // measures only the fixed paths it is about to show.
            diskBytes: null,
            busy: entry.busy,
            quarantineReason: compact(entry.slot.quarantineReason),
            diagnostic: compact(splitObservationFailure(entry.slot.lastError).rest),
            observationFailure: compact(splitObservationFailure(entry.slot.lastError).failure),
            recoveryRefusal: entry.recoveryRefusal && {
              at: entry.recoveryRefusal.at,
              reason: compact(entry.recoveryRefusal.reason)!,
              blocking: entry.recoveryRefusal.blocking && {
                kind: entry.recoveryRefusal.blocking.kind,
                // The exact path, never whitespace-collapsed: it is what an operator goes to find.
                path: clipUtf8Bytes(entry.recoveryRefusal.blocking.path, WORKTREE_INVENTORY_LIMITS.textBytes),
              },
            },
            quarantinedAt: entry.slot.quarantinedAt,
            quarantineRecoverable: entry.slot.state === "quarantined"
              ? !orphaned && quarantineAutoRecoverable(entry.slot)
              : null,
            orphaned,
            actions,
            ...(preparedLayer && { preparedLayer }),
            // A deleted task has no archive left to wait for: its slot is rebuilt, never held.
            ...(entry.slot.state === "quarantined" && entry.slot.heldReason !== null && !taskOwnerGone(entry.slot) &&
              { heldReason: compact(entry.slot.heldReason) ?? entry.slot.heldReason }),
            ...(entry.slot.state === "quarantined" && {
              rebuildOutlook: mountBlocked.has(entry.slot.path) ? "operator" as const : rebuildOutlook(entry.slot, taskOwnerGone(entry.slot), entry.dirty === true),
            }),
            dependencies: slotDependencies({
              hasClaim: Boolean(pool.policy.claim),
              slot: entry.slot,
              running: running.get(entry.slot.id) ?? null,
              defaultSha: pool.observedDefaultSha,
              defaultFingerprint: pool.defaultFingerprint,
            }),
            warmLog: this.warmLogView(entry.slot.depsLogPath),
            timings: this.manager.store.slotTimings(entry.slot.id),
            lastHistoryId: this.manager.store.lastHistoryId(entry.slot.id),
          };
        });
      const counts = {
        total: pool.slots.length,
        leased: pool.slots.filter((entry) => entry.slot.state === "leased").length,
        available: pool.slots.filter((entry) => entry.slot.state === "available").length,
        quarantined: pool.slots.filter((entry) => entry.slot.state === "quarantined").length,
        overCapacity: Math.max(0,
          pool.slots.filter((entry) => countsTowardCapacity(entry.slot)).length - pool.policy.maxSlots),
      };
      const rebuildNotice = poolRebuildNotice(pool.pool, this.deps.now());
      repositories.push({
        id: pool.pool.id,
        name: basename(pool.pool.mainCheckoutRoot),
        root: pool.pool.mainCheckoutRoot,
        commonDirectory: pool.pool.gitCommonDirectory,
        poolPath: pool.pool.poolPath,
        policy: {
          enabled: pool.policy.enabled,
          maxSlots: pool.policy.maxSlots,
          ...(pool.policy.preservePaths && { preservePaths: [...pool.policy.preservePaths] }),
          setupArgv: pool.policy.setupArgv ? [...pool.policy.setupArgv] : null,
          claim: pool.policy.claim ?? null,
        },
        claimVariables: claimVariableNames(pool.policy.claim).map((name) =>
          presence.get(name) ?? { name, present: false, source: null }),
        counts,
        diskBytes: null,
        lastReconciledAt: pool.pool.lastReconciledAt,
        reconciliationError: compact(pool.pool.reconciliationError),
        ...(rebuildNotice && { rebuildNotice }),
        status: !pool.identityValid || !pool.markerValid
          ? "unavailable"
          : counts.quarantined > 0 || counts.overCapacity > 0
            ? "attention"
            : "ready",
        timings: this.manager.store.poolTimings(pool.pool.id),
        slots,
      });
    }
    const legacyItems = legacy.slice(0, WORKTREE_INVENTORY_LIMITS.legacyItems).map((item) => {
      const owner = item.owners[0] ?? null;
      return {
        id: digest({ path: item.path, leaseId: item.leaseId, owner }).slice(0, 24),
        classification: item.classification,
        repoRoot: item.repoRoot,
        path: item.path,
        owner,
        leaseId: item.leaseId,
        holder: item.holder,
        acquiredAt: item.acquiredAt,
        processes: item.occupancy.status === "known"
          ? { state: "known" as const, count: item.occupancy.occupants.length, reason: null }
          : { state: "unknown" as const, count: null, reason: compact(item.occupancy.reason) },
        dirty: item.dirty,
        canReturn: item.canConditionalReturn && owner !== null,
        diagnostic: compact(item.diagnostic),
      };
    });
    const totals: Record<LegacyWorktreeClassification, number> = {
      ownedExact: 0,
      identityUnverifiable: 0,
      foreign: 0,
      unreadable: 0,
    };
    for (const item of legacy) totals[item.classification] += 1;
    const config = this.config();
    const revisionFacts = {
      config,
      repositories: repositories.map((repo) => ({
        ...repo,
        diskBytes: null,
        slots: repo.slots.map((slot) => ({ ...slot, diskBytes: null, leaseAgeMs: null })),
      })),
      legacy: { capability: legacyCapability, totals, items: legacyItems },
    };
    const inventory: WorktreeInventory = {
      config,
      repositories,
      operations: [],
      observedAt: this.deps.now(),
      revision: digest(revisionFacts),
      legacy: {
        capability: {
          kind: legacyCapability.kind,
          version: "version" in legacyCapability ? legacyCapability.version : null,
          diagnostic: legacyCapability.kind === "conditional-json" ? null : compact(legacyCapability.diagnostic),
        },
        totals,
        items: legacyItems,
      },
    };
    const legacyVisibleRevision = digest(inventory.legacy);
    if (this.legacyVisibleRevision !== null && this.legacyVisibleRevision !== legacyVisibleRevision) {
      this.deps.notifyChanged();
    }
    this.legacyVisibleRevision = legacyVisibleRevision;
    return { inventory, native, legacy, pending: new Set() };
  }

  async preview(request: WorktreeActionRequest): Promise<WorktreeActionPreview> {
    this.pruneTokens();
    const { built, unregistered } = await this.prepare(request, null);
    // Sizes are measured only here, for every action family, for the fixed paths this dialog
    // shows, within one bounded budget. Execute's safety rebuild never walks the disk: the
    // fingerprint excludes size.
    const sizes = await this.measureSizes(built.affected.map((target) => target.path));
    built.affected = built.affected.map((target, index) => ({ ...target, diskBytes: sizes[index] ?? null }));
    return this.hold(built, unregistered);
  }

  /**
   * Build `request`'s preview from current state and pair it with the family's executor.
   * `excludeOperation` is the queued operation whose own recheck this is.
   */
  private async prepare(request: WorktreeActionRequest, excludeOperation: string | null): Promise<PreparedAction> {
    if (isLeftoverRequest(request)) {
      const { built, plan } = await this.buildLeftoverPreview(request, excludeOperation);
      return {
        built,
        unregistered: new Set(),
        run: (_held, _acknowledgements, removed) => this.executeLeftovers(request, built.affected, plan, removed),
      };
    }
    const observed = await this.observe();
    const built = await this.buildPreview(request, observed, excludeOperation);
    const unregistered = new Set(this.nativeTargets(observed)
      .filter((target) => this.orphanedTarget(target) && target.slot.orphaned === "unregistered")
      .map((target) => target.slot.slot.id));
    return {
      built,
      unregistered,
      // On execute `built` is the safety rebuild, which matched the preview, so the work set,
      // commit and recovery path it bound are the preview's.
      run: (held, acknowledgements, removed, progress) => this.dispatch(held, acknowledgements, removed, progress,
        this.recoverWork.get(built), this.reregisterCommit.get(built), this.recoverInPlace.has(built)),
    };
  }

  /** Mint a token for, and keep, one built and measured preview. */
  private async hold(built: BuiltPreview, unregistered: ReadonlySet<string>): Promise<WorktreeActionPreview> {
    const token = this.deps.randomId();
    const preview = { ...built, token, expiresAt: this.deps.now() + TOKEN_TTL_MS };
    const fingerprint = previewFingerprint(built);
    const removals = new Set(this.removalTargets(preview).map((target) => target.id));
    const unverifiable = new Set([...removals].filter((id) => unregistered.has(id)));
    this.tokens.set(token, { preview, fingerprint, removals, unverifiable });
    while (this.tokens.size > WORKTREE_INVENTORY_LIMITS.previewTokens) {
      this.tokens.delete(this.tokens.keys().next().value!);
    }
    return preview;
  }

  /**
   * A leftover preview never needs the native observation: its targets are named by no slot,
   * task or check. The plan it returns stays on the daemon; only the preview leaves it.
   */
  private async buildLeftoverPreview(
    request: LeftoverRequest,
    excludeOperation: string | null,
  ): Promise<{ built: BuiltPreview; plan: LeftoverPlannedEntry[] }> {
    const leftovers = this.deps.leftovers;
    if (!leftovers || !featureEnabled(LEFTOVER_CHECKOUTS_FLAG_ID)) {
      throw new WorktreeOperationError(404, "leftover checkout cleanup is not enabled", "not-found");
    }
    const part = await leftovers.preview(request, this.pendingPaths(excludeOperation));
    const built = this.finish(request, "leftovers", part.affected, part.risks, part.blockers, part.consequences);
    return { built, plan: part.plan };
  }

  private async executeLeftovers(
    request: LeftoverRequest,
    affected: readonly WorktreeActionAffected[],
    plan: readonly LeftoverPlannedEntry[],
    removed: (target: WorktreeActionAffected) => void,
  ): Promise<void> {
    try {
      await this.deps.leftovers!.execute(request, affected, plan, removed);
    } catch (error) {
      if (error instanceof LeftoverRefusal) throw new WorktreeOperationError(409, error.message, "changed");
      throw error;
    }
  }

  /**
   * At most `DISK_MEASURE_CONCURRENCY` walks in flight, and one wall-clock budget for the
   * whole set. When it expires the preview stops waiting and starts nothing new; each walk
   * still in flight is bounded by its own `du` timeout. Anything unmeasured is null.
   */
  private async measureSizes(paths: readonly string[]): Promise<Array<number | null>> {
    const sizes: Array<number | null> = paths.map(() => null);
    if (paths.length === 0) return sizes;
    let expired = false;
    let cancelDeadline = (): void => {};
    const deadline = new Promise<"expired">((resolve) => {
      cancelDeadline = this.deps.scheduleDiskMeasureDeadline(this.deps.diskMeasureBudgetMs, () => {
        expired = true;
        resolve("expired");
      });
    });
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!expired && next < paths.length) {
        const index = next;
        next += 1;
        const measured = await Promise.race([
          this.deps.diskBytes(paths[index]!).catch(() => null),
          deadline,
        ]);
        if (measured === "expired") return;
        sizes[index] = measured;
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(DISK_MEASURE_CONCURRENCY, paths.length) }, worker));
    } finally {
      cancelDeadline();
    }
    return sizes;
  }

  private taskOwner(task: WorktreeTaskView, position: number): WorktreeOwnerView {
    return { kind: "task", key: taskOwnerKey(task.id, position), label: task.title };
  }

  private nativeTargets(observed: Observation): NativeTarget[] {
    return observed.native.flatMap((pool) => pool.slots.map((slot) => ({ pool, slot })));
  }

  /**
   * TaskManager reclaims the primary and every attached repository as one domain operation.
   * Mirror that exact scope in the preview so no secondary resource can ride behind the
   * selected path without appearing in the token fingerprint and risk set.
   */
  private async expandTaskResources(
    task: WorktreeTaskView,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<NativeTarget[]> {
    const native: NativeTarget[] = [];
    const allNative = this.nativeTargets(observed);
    const gitResources = task.resources.filter((resource) =>
      resource.provider === "git" || resource.provider === null);
    let gitOccupancy = new Map<string, WorktreeOccupancy>();
    if (gitResources.length > 0) {
      try {
        gitOccupancy = await this.deps.occupancy(gitResources.map((resource) => resource.path));
      } catch (error) {
        const reason = `task worktree occupancy inspection failed: ${compact(String(error))}`;
        gitOccupancy = new Map(gitResources.map((resource) => [
          resource.path,
          { status: "unknown" as const, reason },
        ]));
      }
    }

    for (const resource of task.resources) {
      const owner = this.taskOwner(task, resource.position);
      if (resource.provider === "mission") {
        const matches = allNative.filter(({ slot }) =>
          slot.slot.path === resource.path &&
          slot.slot.activeOwnerKind === "task" &&
          slot.slot.activeOwnerKey === owner.key &&
          slot.slot.activeLeaseId === resource.leaseId);
        if (matches.length === 1) {
          native.push(matches[0]!);
        } else {
          affected.push({
            provider: "mission",
            id: digest({ task: task.id, position: resource.position, path: resource.path }).slice(0, 24),
            path: resource.path,
            owner,
            version: null,
            safetyRevision: digest(resource),
            diskBytes: null,
          });
          blockers.push(
            matches.length === 0
              ? `Task ${task.id} repository ${resource.position} no longer maps to its exact native lease.`
              : `Task ${task.id} repository ${resource.position} maps to more than one native lease.`,
          );
        }
        continue;
      }

      if (resource.provider === "treehouse") {
        const matches = observed.legacy.filter((item) =>
          item.path === resource.path && item.leaseId === resource.leaseId &&
          item.owners.some((candidate) => candidate.kind === "task" &&
            candidate.id === task.id && candidate.position === resource.position));
        const item = matches.length === 1 ? matches[0]! : null;
        affected.push({
          provider: "treehouse",
          id: digest({ task: task.id, position: resource.position, path: resource.path }).slice(0, 24),
          path: resource.path,
          owner,
          version: null,
          safetyRevision: digest({ resource, item }),
          diskBytes: null,
        });
        if (!item) {
          blockers.push(
            matches.length === 0
              ? `Task ${task.id} repository ${resource.position} no longer maps to its exact legacy lease.`
              : `Task ${task.id} repository ${resource.position} maps to more than one legacy lease.`,
          );
          continue;
        }
        if (item.classification !== "ownedExact") {
          risks.push(risk("legacy-unverifiable", "Legacy identity is not exact", false));
          blockers.push(item.diagnostic ?? "Legacy identity is not exact.");
        }
        if (item.occupancy.status === "unknown") {
          risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
          blockers.push(item.occupancy.reason);
        } else if (item.occupancy.occupants.length > 0) {
          risks.push(risk("occupied", `${item.occupancy.occupants.length} process(es) occupy a legacy task path`, false));
          blockers.push("Legacy task worktrees must be process-free before cleanup.");
        }
        if (item.dirty === true) {
          risks.push(risk("dirty", "A legacy task worktree is dirty", false));
          blockers.push("Legacy task worktrees must be clean before cleanup.");
        } else if (item.dirty === null) {
          blockers.push("Legacy task worktree cleanliness is unknown.");
        }
        continue;
      }

      const occupancy = gitOccupancy.get(resource.path) ?? {
        status: "unknown" as const,
        reason: "task worktree occupancy was not inspected",
      };
      const inspected = await this.deps.git.inspect(resource.path).catch(() => null);
      const identity = worktreeRepositoryIdentity(resource.repoRoot);
      let mergedIntoDefault: boolean | null = null;
      if (!identity || !inspected?.ok || inspected.value.path !== resource.path ||
        inspected.value.commonDirectory !== identity.gitCommonDirectory) {
        blockers.push(`Disposable Git worktree identity is not exact for task repository ${resource.position}.`);
      } else {
        if (inspected.value.dirty) {
          risks.push(risk("dirty", "Dirty or untracked task work will be discarded", true));
        }
        const defaultSha = await this.deps.git.observedDefaultSha(identity);
        if (!defaultSha.ok) {
          blockers.push(`Default-branch relationship is unknown for task repository ${resource.position}.`);
        } else {
          const merged = await this.deps.git.mergedInto(resource.path, defaultSha.value);
          if (!merged.ok) {
            blockers.push(`Default-branch relationship is unknown for task repository ${resource.position}.`);
          } else if (!merged.value) {
            mergedIntoDefault = false;
            risks.push(risk("unlanded", "Task work is not merged into the observed default branch", true));
          } else {
            mergedIntoDefault = true;
          }
        }
      }
      affected.push({
        provider: "git",
        id: digest({ task: task.id, position: resource.position, path: resource.path }).slice(0, 24),
        path: resource.path,
        owner,
        version: null,
        safetyRevision: digest({ resource, inspected, mergedIntoDefault, occupancy }),
        diskBytes: null,
      });
      if (occupancy.status === "unknown") {
        risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
        blockers.push(occupancy.reason);
      } else if (occupancy.occupants.length > 0) {
        // TaskManager stops the task's owned agent before provider cleanup. Recording and
        // rendering the count binds it into the preview that execute rebuilds immediately
        // before entering that domain cleanup.
        risks.push(risk("occupied", `${occupancy.occupants.length} process(es) occupy a task-owned path`, false));
        consequences.push(
          `${occupancy.occupants.length} process(es) currently occupy ${resource.path}; TaskManager stops its owned agent before cleanup.`,
        );
      }
    }
    return native;
  }

  /**
   * Name the work reclaiming a task's trees throws away, before anyone confirms it. A slot's
   * own dirty reading never sees ignored files, so a tree a restart kept for its `.env` or its
   * workflow evidence would otherwise be discarded with no warning at all. Regenerable
   * directories such as `node_modules/` are discounted, as the settled-task reclaim discounts
   * them, and an unreadable tree states nothing here: the other checks already speak for it.
   */
  private async stateTaskDiscards(
    task: WorktreeTaskView,
    risks: WorktreeActionRisk[],
    consequences: string[],
  ): Promise<void> {
    for (const resource of task.resources) {
      const work: string[] = await this.deps.discardedWork(resource.path, { regenerableIgnored: true }).catch(() => []);
      if (work.includes(UNCOMMITTED_WORK)) {
        risks.push(risk("dirty", "Dirty or untracked work will be discarded", true));
        consequences.push(`Discards the uncommitted, untracked or ignored work in ${resource.path}.`);
      }
      if (work.includes(UNPUBLISHED_COMMITS)) {
        consequences.push(`Discards the commits in ${resource.path} that were never pushed.`);
      }
    }
  }

  private async appendNativeTarget(
    target: NativeTarget,
    action: "return" | "destroy",
    /** This slot is in the fixed set Destroy removes, not only released through its owner. */
    removes: boolean,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<void> {
    const { pool, slot } = target;
    const staleLease = action === "destroy" && staleQuarantineLease(slot);
    const owner = staleLease ? null : ownerView(slot, this.deps.tasks, this.deps.historyResumeLabel);
    const legacyReturn = action === "return" && legacyReturnAwaitingVerification(slot.slot);
    const dirty = removes ? slot.dirtyForRemoval : slot.dirty;
    if (staleLease) consequences.push(`Clears the stale lease for slot ${slot.slot.ordinal}, which no domain owner references, before removing the slot.`);
    affected.push({
      provider: "mission",
      id: slot.slot.id,
      path: slot.slot.path,
      owner,
      version: slot.slot.version,
      safetyRevision: digest({
        state: slot.slot.state,
        leaseId: slot.slot.activeLeaseId,
        ownerKind: slot.slot.activeOwnerKind,
        ownerKey: slot.slot.activeOwnerKey,
        path: slot.slot.path,
        head: slot.observedHead,
        dirty,
        mergedIntoDefault: slot.mergedIntoDefault,
        occupancy: slot.occupancy,
        orphaned: slot.orphaned,
        ownerReferenced: slot.ownerReferenced,
        legacyReturn: legacyReturn ? slot.legacyReturnBlockers : null,
      }),
      diskBytes: null,
    });
    if (slot.busy) blockers.push(`Slot ${slot.slot.ordinal} is busy with ${slot.busy}; preview again once it finishes.`);
    // Only the pool's own proven path can be orphaned: anything else stays exactly as blocked.
    const orphaned = this.orphanedTarget(target) ? slot.orphaned : null;
    if (orphaned) {
      // Cleanliness and the default-branch relationship are Git's answers, and Git has none
      // here. Waiting for them would block this slot forever. Only a slot Destroy removes is
      // deleted, so only that one asks the operator to accept what cannot be checked; Return,
      // and a sibling released through its task, keep both the files and the row.
      if (removes) {
        if (orphaned === "unregistered") {
          risks.push(risk(
            "unverifiable",
            "Git no longer recognizes a target slot, so any uncommitted or unpushed work in it cannot be checked and will be deleted",
            true,
          ));
          consequences.push(`Slot ${slot.slot.ordinal} is deleted from disk directly, because Git no longer recognizes it as a worktree.`);
        } else {
          consequences.push(`Slot ${slot.slot.ordinal} has nothing left on disk; only its record is removed.`);
        }
      } else {
        consequences.push(orphaned === "unregistered"
          ? `Slot ${slot.slot.ordinal} cannot be reset because Git no longer recognizes it; its lease is released and it stays quarantined with its files until it is destroyed.`
          : `Slot ${slot.slot.ordinal} has nothing left on disk; its lease is released and its record stays quarantined until it is destroyed.`);
      }
    } else if (legacyReturn) {
      consequences.push("Finishes the interrupted return without resetting or deleting files once the checkout needs no cleanup.");
      blockers.push(...slot.legacyReturnBlockers);
    } else {
      if (dirty === true) risks.push(risk("dirty", "Dirty or untracked work will be discarded", true));
      else if (dirty === null) blockers.push(`Git cleanliness is unknown for slot ${slot.slot.ordinal}.`);
      if (slot.mergedIntoDefault === false) {
        risks.push(risk("unlanded", "HEAD is not merged into the observed default branch", true));
      } else if (slot.mergedIntoDefault === null) {
        blockers.push(`Default-branch relationship is unknown for slot ${slot.slot.ordinal}.`);
      }
    }
    if (orphaned === "absent") {
      // Nothing is on disk, so there is nothing a process could be using.
    } else if (slot.occupancy.status === "unknown") {
      risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
      blockers.push(slot.occupancy.reason);
    } else if (slot.occupancy.occupants.length > 0) {
      risks.push(risk("occupied", `${slot.occupancy.occupants.length} process(es) occupy a target path`, false));
      if (action === "return" && slot.slot.state === "quarantined") {
        // Stopping its agent is how a task returns a live lease. A quarantined slot's process
        // may be anything, so its owner's return waits for it to leave.
        blockers.push(`Slot ${slot.slot.ordinal} is quarantined with ${slot.occupancy.occupants.length} process(es) inside; they must exit before its owner can return it.`);
      } else if (owner?.kind !== "task") {
        blockers.push("Known processes must exit before this action can run.");
      } else {
        consequences.push(
          `${slot.occupancy.occupants.length} process(es) currently occupy ${slot.slot.path}; TaskManager stops its owned agent before final provider checks.`,
        );
      }
    }
    if (!pool.identityValid || !pool.markerValid || !slot.nativePath ||
      (!orphaned && (slot.registered !== true || slot.repositoryMatches !== true))) {
      blockers.push("Exact native pool, marker, Git registration, and repository ownership are not all proven.");
    }
    if (observed.pending.has(slot.slot.path)) {
      blockers.push(`Slot ${slot.slot.ordinal} already has a cleanup queued; wait for it to finish or leave it out of this action.`);
    }
    if (slot.slot.state === "quarantined") risks.push(risk("quarantined", "A target slot is quarantined", false));
    if (action === "return" && slot.slot.state === "quarantined" && !legacyReturn && !orphanReturnable(pool, slot)) {
      // An owned quarantine returns through its owner. With no active owner at all, the
      // blocker below already says so. Recover never proves an orphan, so one is not pointed at it.
      if (owner && slot.ownerReferenced === false) {
        blockers.push(orphaned ? `Slot ${slot.slot.ordinal} is quarantined, not leased.` : ownerGoneBlocker(slot));
      }
      else if (owner && slot.ownerReferenced === null) blockers.push(ownerUnknownBlocker(slot));
    } else if (action === "return" && slot.slot.state !== "leased" && !legacyReturn && !orphanReturnable(pool, slot)) {
      blockers.push(`Slot ${slot.slot.ordinal} is ${slot.slot.state}, not leased.`);
    }
    if (action === "destroy" && !["leased", "available", "quarantined"].includes(slot.slot.state)) {
      blockers.push(`Slot ${slot.slot.ordinal} is in the ${slot.slot.state} transition and cannot be destroyed.`);
    }

    if (owner) {
      risks.push(risk("leased", "A target slot has an active lease", false));
      risks.push(risk("domain-owned", `${owner.label} owns a target lease`, false));
      if (owner.kind === "task") {
        const task = taskIdentity(owner.key);
        if (!task || !this.deps.tasks.get(task.id)) blockers.push("The task owner can no longer be resolved exactly.");
        consequences.push("Stops the task agent, captures required archives and snapshots, and clears every task repository through TaskManager.");
      } else if (owner.kind === "check") {
        const check = await this.deps.checks.previewOperatorRecovery(owner.key, this.deps.checkRecovery);
        if (!check.allowed) blockers.push(check.reason ?? "Check cleanup is not currently safe.");
        consequences.push("Uses check process-group recovery and the recorded provider before releasing the lease.");
      } else if (owner.kind === "warm") {
        // Execute refuses every `warm` owner; saying so here keeps a preview from promising a
        // manual return. Only a live Warm comes back for its slot, so the way out depends on it.
        blockers.push(warmOwnerBlocker(slot));
      } else if (!legacyReturn) {
        consequences.push("Returns the exact durable manual lease before any slot removal.");
      }
    } else if (slot.ownerReferenced !== false) {
      blockers.push("Domain ownership is referenced or unknown.");
    }
    if (action === "return" && !owner) blockers.push("This slot has no active owner to return.");
  }

  /**
   * `excludeOperation` is the queued operation whose own recheck this is: its targets are
   * pending precisely because it is the one running, and must not block itself.
   */
  private async buildPreview(
    request: Exclude<WorktreeActionRequest, LeftoverRequest>,
    observation: Observation,
    excludeOperation: string | null = null,
  ): Promise<BuiltPreview> {
    const observed: Observation = { ...observation, pending: this.pendingPaths(excludeOperation) };
    const affected: WorktreeActionAffected[] = [];
    const risks: WorktreeActionRisk[] = [];
    const blockers: string[] = [];
    const consequences: string[] = [];

    if (request.action === "legacyReturn") {
      const ref: LegacyOwnerRef = request.owner;
      const item = observed.legacy.find((candidate) => candidate.owners.some((owner) =>
        owner.kind === ref.kind && owner.id === ref.id &&
        (owner.kind !== "task" || owner.position === (ref.position ?? 0)))) ?? null;
      if (!item) throw new WorktreeOperationError(404, "legacy owner was not found", "not-found");
      if (request.owner.kind === "task") {
        const task = this.deps.tasks.get(request.owner.id);
        if (!task) {
          blockers.push("The task owner can no longer be resolved exactly.");
        } else {
          const position = request.owner.position ?? 0;
          const selected = task.resources.find((resource) => resource.position === position);
          if (!selected || selected.provider !== "treehouse" || selected.path !== item.path ||
            selected.leaseId !== item.leaseId) {
            blockers.push("The selected legacy lease no longer matches the task's durable resource.");
          }
          const native = await this.expandTaskResources(task, observed, affected, risks, blockers, consequences);
          await this.stateTaskDiscards(task, risks, consequences);
          for (const target of native) {
            await this.appendNativeTarget(target, "return", false, observed, affected, risks, blockers, consequences);
          }
          risks.push(risk("domain-owned", `${task.title} owns every affected task resource`, false));
          consequences.push("Stops the task agent, captures required archives and snapshots, and clears every task repository through TaskManager.");
        }
      } else {
        const preview = await this.deps.legacy.previewReturn(ref);
        const owner = item.owners[0] ?? null;
        affected.push({
          provider: "treehouse",
          id: digest({ ref, path: item.path }).slice(0, 24),
          path: item.path,
          owner: owner ? { kind: owner.kind, key: owner.id, label: `Check ${owner.id}` } : null,
          version: null,
          safetyRevision: digest(item),
          diskBytes: null,
        });
        if (!preview.allowed) blockers.push(preview.reason);
        if (item.classification !== "ownedExact") {
          risks.push(risk("legacy-unverifiable", "Legacy identity is not exact", false));
        }
        consequences.push("Returns only the exact persisted Treehouse lease through its check owner.");
      }
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    if (request.action === "warm") {
      return this.buildWarmPreview(request, observed, affected, risks, blockers, consequences);
    }
    if (request.action === "recover") {
      return this.buildRecoverPreview(request, observed, affected, risks, blockers, consequences);
    }
    if (request.action === "repair") {
      return this.buildRepairPreview(request, observed, affected, risks, blockers, consequences);
    }
    if (request.action === "forget") {
      return this.buildForgetPreview(request, observed, affected, risks, blockers, consequences);
    }
    if (request.action === "removeUnowned") {
      return this.buildRemoveUnownedPreview(request, observed, affected, risks, blockers, consequences);
    }
    if (request.action === "rebuildLayer") {
      const target = this.nativeTargets(observed).find(({ slot }) => slot.slot.id === request.slotId);
      if (!target) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
      const { slot, occupancy } = target.slot;
      const layer = slot.preparedLayer ?? [];
      if (slot.state !== "available" || slot.activeLeaseId !== null) blockers.push("Only an available slot holding no lease can rebuild its layer.");
      if (occupancy.status !== "known") blockers.push(`Slot processes are unknown: ${occupancy.reason}`);
      else if (occupancy.occupants.length > 0) blockers.push(`One or more processes occupy the slot: ${describeWorktreeOccupants(occupancy.occupants)}`);
      if (observed.pending.has(slot.path)) blockers.push("A cleanup for this slot is already queued.");
      if (layer.length === 0) blockers.push("This slot has no recorded prepared layer to rebuild.");
      affected.push({ provider: "mission", id: slot.id, path: slot.path, owner: null, version: slot.version,
        safetyRevision: digest({ id: slot.id, version: slot.version, state: slot.state, lease: slot.activeLeaseId, layer }),
        diskBytes: null });
      consequences.push(`Clears the prepared layer (${layer.join(", ") || "none"}) and keeps saved preservation paths. The slot's next lease runs its setup and dependency claim again and records a new layer.`);
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    if (request.action === "trimIdle") {
      return this.buildTrimIdle(request, observed, affected, risks, blockers, consequences);
    }

    const poolId = request.action === "prune" || request.action === "reconcile"
      ? request.poolId
      : request.action === "destroy" && request.target.kind === "pool"
        ? request.target.poolId
        : null;
    const slotId = request.action === "return"
      ? request.slotId
      : request.action === "destroy" && request.target.kind === "slot"
        ? request.target.slotId
        : null;
    if (request.action === "destroy" && request.target.kind === "slots") {
      // A bulk selection may span pools. It is still one fixed set: every id is resolved now,
      // shown in the preview, and bound into the token, so nothing joins it after the fact.
      const selected = new Set(request.target.slotIds);
      const found = this.nativeTargets(observed).filter(({ slot }) => selected.has(slot.slot.id));
      const missing = selected.size - found.length;
      if (missing > 0) {
        blockers.push(`${missing} selected ${missing === 1 ? "slot no longer exists" : "slots no longer exist"}; clear the selection and choose again.`);
      }
      // Even a selection that lost every slot answers with a blocked preview, not a 404: the
      // operator is looking at that selection and needs to be told it has to change.
      if (found.length === 0) return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
      return this.buildSlotTargets(request, observed, found, affected, risks, blockers, consequences);
    }

    const pool = poolId
      ? observed.native.find((entry) => entry.pool.id === poolId)
      : observed.native.find((entry) => entry.slots.some((slot) => slot.slot.id === slotId));
    if (!pool) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");

    if (request.action === "reconcile") {
      consequences.push("Re-observes durable rows, Git registration, ownership, and processes. Uncertainty remains quarantined.");
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    if (request.action === "prune") {
      const candidates = (await this.manager.planMaintenance())
        .filter((candidate) => candidate.poolId === request.poolId)
        .filter((candidate) => request.mode === "safe" || candidate.rightSize)
        .filter((candidate) => candidate.safe)
        // Already on its way out through an accepted cleanup; pruning it again would only
        // race that removal.
        .filter((candidate) => !observed.pending.has(candidate.path));
      for (const candidate of candidates) {
        affected.push({
          provider: "mission",
          id: candidate.slotId,
          path: candidate.path,
          owner: null,
          version: candidate.slotVersion,
          safetyRevision: digest({
            ...candidate,
            // Safe candidates are necessarily clean and empty, but their HEAD can still
            // move between two merged commits without changing eligibility or version.
            head: pool.slots.find((entry) => entry.slot.id === candidate.slotId)?.observedHead ?? null,
          }),
          diskBytes: null,
        });
      }
      if (candidates.length === 0) blockers.push("No clean, merged, process-free, unreferenced slots are safe to prune.");
      if (pool.slots.filter((entry) => countsTowardCapacity(entry.slot)).length > pool.policy.maxSlots) {
        risks.push(risk("over-capacity", "Pool is above its configured capacity", false));
      }
      consequences.push("Removes only the fixed safe candidate set shown here; leased or uncertain slots are preserved.");
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    const initialTargets: NativeTarget[] = (request.action === "destroy" && request.target.kind === "pool"
      ? pool.slots
      : [pool.slots.find((entry) => entry.slot.id === slotId)!])
      .filter(Boolean)
      .map((slot) => ({ pool, slot }));
    if (initialTargets.length === 0) blockers.push("The fixed pool target contains no slots to destroy.");
    return this.buildSlotTargets(request, observed, initialTargets, affected, risks, blockers, consequences);
  }

  /**
   * The idle slots Settings > Storage's budget chose, held to exactly the bar Safe prune holds
   * a slot to (`maintenanceCandidates`): available, unreferenced by any task or check lease, clean,
   * merged into the remote default, registered, and with no process in it. The set is fixed by
   * the request rather than re-chosen from sizes, because Execute rebuilds this preview without
   * measuring anything. A slot that no longer qualifies, or that the current idle-cache budget
   * no longer removes (`trimIdleSelection`), blocks the preview instead of quietly leaving it,
   * so what runs is always what the operator was shown and what the budget still asks for.
   */
  private buildTrimIdle(
    request: Extract<WorktreeActionRequest, { action: "trimIdle" }>,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Omit<WorktreeActionPreview, "token" | "expiresAt"> {
    // Judged against the observation this preview was built from, not a second one, so every
    // version, head and safety reason below describes the same moment.
    const candidates = new Map(maintenanceCandidates(observed.native)
      .map((candidate) => [candidate.slotId, candidate]));
    const heads = new Map(observed.native.flatMap((pool) => pool.slots)
      .map((entry) => [entry.slot.id, entry.observedHead]));
    const selected = this.deps.trimIdleSelection?.(observed.native) ?? null;
    for (const slotId of new Set(request.slotIds)) {
      const candidate = candidates.get(slotId);
      if (!candidate) {
        blockers.push("A chosen slot no longer exists; measure and plan again.");
        continue;
      }
      if (!candidate.safe) {
        blockers.push(`${candidate.path}: ${candidate.reason}.`);
        continue;
      }
      if (observed.pending.has(candidate.path)) {
        blockers.push(`${candidate.path}: a cleanup is already queued for it.`);
        continue;
      }
      if (selected && !selected.has(slotId)) {
        blockers.push(`${candidate.path}: the current idle-cache budget no longer removes it; preview again from the current plan.`);
        continue;
      }
      affected.push({
        provider: "mission",
        id: candidate.slotId,
        path: candidate.path,
        owner: null,
        version: candidate.slotVersion,
        safetyRevision: digest({ ...candidate, head: heads.get(candidate.slotId) ?? null }),
        diskBytes: null,
      });
    }
    consequences.push("Removes each idle slot whole, with git worktree remove. Ignored files inside a slot are never cleaned one by one.");
    consequences.push("The next session in these repositories may start in a fresh slot and install its dependencies again.");
    return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
  }

  /**
   * Warm one available slot, or every available slot of a pool. Only an idle slot is a target:
   * available, exactly owned, process-free, clean, and not already covered by another queued
   * operation. A slot Warm names directly that is anything else blocks the preview; a pool Warm
   * leaves such slots out and says how many. Nothing here is destructive, so nothing needs an
   * acknowledgement, and execute binds no fingerprint: whatever changed meanwhile is decided
   * per slot when its turn comes, and a slot that is no longer idle then is skipped.
   */
  private buildWarmPreview(
    request: Extract<WorktreeActionRequest, { action: "warm" }>,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Omit<WorktreeActionPreview, "token" | "expiresAt"> {
    const target = request.target;
    const pool = target.kind === "pool"
      ? observed.native.find((entry) => entry.pool.id === target.poolId)
      : observed.native.find((entry) => entry.slots.some((slot) => slot.slot.id === target.slotId));
    if (!pool) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
    if (!pool.policy.claim) blockers.push("This pool has no dependency claim configured, so there is nothing to warm.");
    if (!pool.policy.enabled) blockers.push("Native worktrees are disabled for this repository.");
    if (!pool.identityValid || !pool.markerValid) {
      blockers.push("The pool's repository identity or marker cannot be proven.");
    }
    const candidates = target.kind === "pool"
      ? pool.slots
      : pool.slots.filter((slot) => slot.slot.id === target.slotId);
    const leftOut: string[] = [];
    for (const slot of candidates) {
      // Acquisition's own idle rule, read from this observation. The slot is held to the same
      // rule again, freshly, when its turn comes.
      const refusal = observedIdleRefusal(slot);
      const why = refusal?.kind === "notAvailable"
        ? `Slot ${slot.slot.ordinal} is ${slot.slot.state}. Warm never touches a slot that is leased, quarantined or changing.`
        : refusal
          ? `Slot ${slot.slot.ordinal} is not idle: ${refusal.reason}.`
          : observed.pending.has(slot.slot.path)
            ? `Slot ${slot.slot.ordinal} already has an operation queued.`
            : null;
      if (why) {
        if (target.kind === "slot") blockers.push(why);
        else leftOut.push(why);
        continue;
      }
      affected.push({
        provider: "mission",
        id: slot.slot.id,
        path: slot.slot.path,
        owner: null,
        version: slot.slot.version,
        safetyRevision: digest({ state: slot.slot.state, version: slot.slot.version, head: slot.observedHead }),
        diskBytes: null,
      });
    }
    if (target.kind === "pool" && affected.length === 0) blockers.push("No slot in this pool is idle to warm.");
    consequences.push(
      "Holds each slot under a warm lease, fetches origin, resets the slot to origin's default branch, then runs the pool's claim under its usual rules, and returns it as available.",
    );
    if (target.kind === "pool") {
      consequences.push("Slots are warmed one at a time. A slot leased before its turn comes is skipped and listed as skipped.");
      if (leftOut.length > 0) {
        consequences.push(`${leftOut.length} ${leftOut.length === 1 ? "slot is" : "slots are"} left alone: ${leftOut.join(" ")}`);
      }
    }
    consequences.push("Cancel stops the running step's process group and returns the slot to the pool.");
    return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
  }

  /**
   * Recover one quarantined slot, in one of two ways. First it runs the manager's recovery
   * proof, which never changes a file: when every check passes and no `index.lock` is left, the
   * slot goes back in place, keeping its files and warm install. When the only checks that fail
   * are ones a reset settles (work in the tree, a moved or attached HEAD, a dead owner's lease
   * still on the slot) or a stale `index.lock` is left, it offers the reset instead. That
   * preview names the lock it would remove, any Git process using the worktree (which blocks
   * it), and each entry the reset would discard by the reset rule against origin's freshly
   * fetched default, which is the one acknowledgeable risk. An ignored file that default keeps
   * ignored and untracked is kept, so it asks nothing. Any other failed check blocks both.
   * Everything it read is bound into the token, so a lock that appears or a file written after
   * the preview makes Execute refuse as stale, and the reset itself refuses a work set that
   * differs from the preview's once it has fetched its own target.
   */
  private async buildRecoverPreview(
    request: Extract<WorktreeActionRequest, { action: "recover" }>,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<Omit<WorktreeActionPreview, "token" | "expiresAt">> {
    const target = this.nativeTargets(observed).find(({ slot }) => slot.slot.id === request.slotId);
    if (!target) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
    const { pool, slot } = target;
    const ordinal = slot.slot.ordinal;
    const lock = await this.manager.slotIndexLock(slot.slot, pool.pool.gitCommonDirectory, slot.occupancy);
    const proof = await this.manager.previewQuarantineRecovery(slot.slot.id);
    if (!proof) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
    const failed = proof.checks.filter((check) => check.status !== "passed");
    const mode = recoverMode(proof.slot, failed, lock.exists);
    // Only the reset discards, so only the reset reads what it would discard.
    const work = mode === "reset" && slot.slot.state === "quarantined" && slot.nativePath
      ? await this.manager.slotResetWork(slot.slot)
      : null;
    const workKey = work ? worktreeResetWorkKey(work) : null;
    affected.push({
      provider: "mission",
      id: slot.slot.id,
      path: slot.slot.path,
      owner: null,
      version: slot.slot.version,
      safetyRevision: digest({
        state: slot.slot.state,
        version: slot.slot.version,
        head: slot.observedHead,
        occupancy: slot.occupancy,
        ownerReferenced: slot.ownerReferenced,
        lock: { ...lock, ageMs: null },
        work: workKey,
        mode,
        checks: proof.checks,
      }),
      diskBytes: null,
    });
    // A failed check the reset cannot settle is the first thing the operator reads.
    if (mode === "blocked") for (const check of failed) blockers.push(`${check.label}: ${check.detail}`);
    if (slot.slot.state !== "quarantined") blockers.push(`Slot ${ordinal} is ${slot.slot.state}, not quarantined.`);
    if (slot.slot.quarantineReason === INTERRUPTED_FORGET) blockers.push(RECOVER_REFUSES_INTERRUPTED_FORGET);
    if (slot.ownerReferenced !== false) {
      blockers.push(slot.ownerReferenced === null
        ? `Slot ${ordinal}'s owner could not be read, so it may still be in use.`
        : `A live owner still references slot ${ordinal}; return it through that owner instead.`);
    }
    if (!pool.identityValid || !pool.markerValid || !slot.nativePath ||
      slot.registered !== true || slot.repositoryMatches !== true) {
      blockers.push("Exact native pool, marker, Git registration, and repository ownership are not all proven.");
    }
    if (observed.pending.has(slot.slot.path)) {
      blockers.push(`Slot ${ordinal} already has an operation queued; wait for it to finish.`);
    }
    for (const process of lock.gitProcesses ?? []) {
      consequences.push(`Git process ${process.pid} is using the worktree: ${process.command}`);
    }
    const lockBlocker = indexLockBlocker(lock, false);
    if (lockBlocker) blockers.push(`index.lock cannot be removed: ${lockBlocker}.`);
    if (slot.occupancy.status === "unknown") {
      risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
      blockers.push(slot.occupancy.reason);
    } else if (slot.occupancy.occupants.length > 0) {
      risks.push(risk("occupied", `${slot.occupancy.occupants.length} process(es) occupy the slot`, false));
      blockers.push("Known processes must exit before Recover can reset the slot.");
    }
    risks.push(risk("quarantined", "The slot is quarantined", false));
    const recovery = {
      reason: proof.slot.quarantineReason,
      category: proof.slot.quarantineCategory,
      quarantinedAt: proof.slot.quarantinedAt,
      checks: proof.checks,
    };
    if (mode !== "reset") {
      if (mode === "inPlace") {
        consequences.push("Returns this slot to warm capacity without resetting or removing files. Release history and installed dependencies are retained.");
      }
      const built = { ...this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences), recovery };
      if (mode === "inPlace") this.recoverInPlace.add(built);
      return built;
    }
    consequences.push(lock.exists && failed.length === 0
      ? "Cannot recover in place while an index.lock is left, so Recover resets the slot instead."
      : `Cannot recover in place (${failed.map((check) => check.label).join(", ")}), so Recover resets the slot instead.`);
    if (work?.status === "work") {
      risks.push(risk("dirty", "Uncommitted, untracked, unpushed or ignored work will be discarded", true));
      const named = work.entries.map(describeWorktreeResetWork).join("; ");
      consequences.push(`Discards the slot's work: ${named}${work.more ? "; and more" : ""}.`);
    } else if (work?.status === "unknown") {
      risks.push(risk("dirty", "The slot's work could not be read, and whatever it holds will be discarded", true));
      consequences.push(`Discards whatever the slot holds: its work could not be read (${work.reason}).`);
    }
    if (work) {
      consequences.push("Keeps every ignored file the remote default still ignores and does not track, such as node_modules/ and .yarn/install-state.gz.");
    }
    if (lock.exists && lock.path) {
      consequences.push(`Removes the stale lock ${lock.path}.`);
    } else if (lock.path) {
      consequences.push(`No index.lock is present at ${lock.path}.`);
    }
    consequences.push("Resets the slot to the fetched remote default and returns it to the pool as available.");
    const built = { ...this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences), recovery };
    if (workKey !== null) this.recoverWork.set(built, workKey);
    return built;
  }

  /**
   * Repair one slot quarantined for its registration. The preview names each of Git's fixes, and
   * what it read is bound into the token, so a registration or an occupant that changes after
   * it makes Execute refuse as stale. Nothing here needs an acknowledgement: the recovery that
   * follows never discards work, and a slot holding any stays quarantined for Recover. A slot no
   * registration names at all is registered again, at the commit the preview names.
   */
  private async buildRepairPreview(
    request: Extract<WorktreeActionRequest, { action: "repair" }>,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<Omit<WorktreeActionPreview, "token" | "expiresAt">> {
    const target = this.nativeTargets(observed).find(({ slot }) => slot.slot.id === request.slotId);
    if (!target) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
    const { pool, slot } = target;
    const ordinal = slot.slot.ordinal;
    const diagnosis = await this.manager.slotRegistrationDiagnosis(slot.slot);
    const reregistration = diagnosis?.ok && diagnosis.value.status === "unregistered"
      ? await this.manager.slotReregistrationTarget(slot.slot)
      : null;
    affected.push({
      provider: "mission",
      id: slot.slot.id,
      path: slot.slot.path,
      owner: null,
      version: slot.slot.version,
      safetyRevision: digest({
        state: slot.slot.state,
        version: slot.slot.version,
        occupancy: slot.occupancy,
        ownerReferenced: slot.ownerReferenced,
        diagnosis,
        reregistration,
      }),
      diskBytes: null,
    });
    if (slot.slot.state !== "quarantined") blockers.push(`Slot ${ordinal} is ${slot.slot.state}, not quarantined.`);
    else if (!registrationRepairQuarantine(slot.slot.quarantineReason)) {
      blockers.push(`Slot ${ordinal}'s quarantine is not about its Git registration.`);
    }
    if (slot.ownerReferenced !== false) {
      blockers.push(slot.ownerReferenced === null
        ? `Slot ${ordinal}'s owner could not be read, so it may still be in use.`
        : `A live owner still references slot ${ordinal}; return it through that owner instead.`);
    }
    if (!pool.identityValid || !pool.markerValid || !slot.nativePath) {
      blockers.push("Exact native pool, marker and slot path are not all proven.");
    }
    if (observed.pending.has(slot.slot.path)) {
      blockers.push(`Slot ${ordinal} already has an operation queued; wait for it to finish.`);
    }
    if (this.manager.claims.has(slot.slot.id)) blockers.push(`A dependency claim is running in slot ${ordinal}.`);
    else if (slot.busy) blockers.push(`Slot ${ordinal} is busy with ${slot.busy}; preview again once it finishes.`);
    if (slot.occupancy.status === "unknown") {
      risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
      blockers.push(slot.occupancy.reason);
    } else if (slot.occupancy.occupants.length > 0) {
      risks.push(risk("occupied", `${slot.occupancy.occupants.length} process(es) occupy the slot`, false));
      blockers.push("Known processes must exit before Repair can touch the slot.");
    }
    risks.push(risk("quarantined", "The slot is quarantined", false));
    if (diagnosis === null) blockers.push("The pool's repository identity cannot be proven.");
    else if (!diagnosis.ok) blockers.push(`The slot's Git registration could not be read; try again: ${diagnosis.reason}.`);
    else if (diagnosis.value.status === "refused") blockers.push(`Git has no fix for this slot: ${diagnosis.value.reason}.`);
    else if (diagnosis.value.status === "fixable") {
      for (const fix of diagnosis.value.fixes) consequences.push(`${describeRegistrationFix(fix)}.`);
      if (diagnosis.value.fixes.some((fix) => fix !== "unlock")) {
        consequences.push("git worktree repair covers the whole repository, so it also rewrites any other worktree's broken .git file.");
      }
    } else if (diagnosis.value.status === "unregistered") {
      if (!reregistration?.ok) {
        blockers.push(`The commit to register the slot at could not be read; try again: ${reregistration?.reason ?? "the pool's repository identity cannot be proven"}.`);
      } else {
        const { commit, source } = reregistration.value;
        consequences.push(`No Git registration names ${slot.slot.path}, so Repair registers the folder again at ${commit}, ${source === "recorded" ? "the HEAD the slot last recorded" : "origin's default, because the repository no longer holds a HEAD the slot recorded"}.`);
        consequences.push("Moves the folder's files aside on the same volume while Git registers it with no checkout, then moves every one back, so the warm install keeps its files and inodes.");
        consequences.push("Tracked and untracked files are checked once the slot is registered again. Ignored files stay.");
      }
    } else {
      consequences.push("Git's registration of this slot already reads healthy, so no Git fix runs.");
    }
    consequences.push("Then runs automatic recovery's checks and resets the slot to the fetched remote default, keeping its warm install.");
    consequences.push("A slot that holds work is not reset: it stays quarantined as \"registration repaired; holds work\", for Recover.");
    const built = this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    if (reregistration?.ok) this.reregisterCommit.set(built, reregistration.value.commit);
    return built;
  }

  /**
   * Forget one quarantined slot. The preview names the path, states what is deleted, and lists the
   * work it can see. Everything it read is bound into the token, the folder's signature included,
   * so a write the list does not show still makes Execute refuse as stale. The acknowledgement is
   * always required: the row goes for good, and a folder Git cannot read cannot be proven empty.
   */
  private async buildForgetPreview(
    request: Extract<WorktreeActionRequest, { action: "forget" }>,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<Omit<WorktreeActionPreview, "token" | "expiresAt">> {
    const target = this.nativeTargets(observed).find(({ slot }) => slot.slot.id === request.slotId);
    if (!target) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
    const { pool, slot } = target;
    const { ordinal, path } = slot.slot;
    const read = await this.manager.slotForgetFacts(slot.slot);
    const facts = read?.ok ? read.value : null;
    let tree: TreeDiscard | null = null;
    // Only with the path proven, so nothing here ever reads a folder a row merely names. A folder
    // that cannot be described has no work to name and no signature to bind, so it is refused.
    if (facts?.directory && slot.nativePath) {
      try {
        tree = await this.deps.describeTree(path);
      } catch (error) {
        blockers.push(`What the folder holds could not be read, so its work cannot be named; try again: ${compact(String(error))}.`);
      }
    }
    affected.push({
      provider: "mission",
      id: slot.slot.id,
      path,
      owner: null,
      version: slot.slot.version,
      safetyRevision: digest({
        state: slot.slot.state,
        version: slot.slot.version,
        ownerReferenced: slot.ownerReferenced,
        facts,
        tree,
      }),
      diskBytes: null,
    });
    if (slot.slot.state !== "quarantined") blockers.push(`Slot ${ordinal} is ${slot.slot.state}, not quarantined.`);
    else if (facts && facts.cause === null) {
      blockers.push(`Forget is for a slot Repair has no answer for; slot ${ordinal} has a way out that keeps its folder.`);
    }
    if (slot.ownerReferenced !== false) {
      blockers.push(slot.ownerReferenced === null
        ? `Slot ${ordinal}'s owner could not be read, so it may still be in use.`
        : `A live owner still references slot ${ordinal}; return it through that owner instead.`);
    }
    if (!pool.identityValid || !pool.markerValid || !slot.nativePath) {
      blockers.push("Exact native pool, marker and slot path are not all proven.");
    }
    if (observed.pending.has(path)) blockers.push(`Slot ${ordinal} already has an operation queued; wait for it to finish.`);
    if (this.manager.claims.has(slot.slot.id)) blockers.push(`A dependency claim is running in slot ${ordinal}.`);
    else if (slot.busy) blockers.push(`Slot ${ordinal} is busy with ${slot.busy}; preview again once it finishes.`);
    risks.push(risk("quarantined", "The slot is quarantined", false));
    if (read === null) blockers.push("The pool's repository identity cannot be proven.");
    else if (!read.ok) blockers.push(`The slot's Git registration could not be read; try again: ${read.reason}.`);
    if (facts?.occupancy.status === "unknown") {
      risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
      blockers.push(facts.occupancy.reason);
    } else if (facts && facts.occupancy.occupants.length > 0) {
      risks.push(risk("occupied", `${facts.occupancy.occupants.length} process(es) occupy the slot`, false));
      blockers.push("Known processes must exit before Forget can delete the slot.");
    }
    risks.push(risk("dirty", facts?.present === false
      ? "The slot's row is deleted for good, and nothing can bring it back"
      : "Every file in the folder will be discarded, including uncommitted, untracked, unpushed or ignored work", true));
    if (facts?.cause) consequences.push(`Repair has no answer here: ${facts.cause}.`);
    if (facts?.directory) consequences.push(`Deletes the folder ${path} and every file in it, without following symlinks.`);
    else if (facts?.present) consequences.push(`Removes what stands at ${path} without following it. It is not a folder.`);
    else if (facts) consequences.push(`The folder ${path} is already gone.`);
    else consequences.push(`What stands at ${path} could not be read, so nothing runs.`);
    if (tree && tree.work.length > 0) consequences.push(`Discards the slot's work: ${tree.work.join("; ")}.`);
    if (tree && tree.files.length > 0) {
      consequences.push(`Files it deletes include: ${tree.files.join(", ")}${tree.moreFiles ? ", and more" : ""}.`);
    }
    if (facts && facts.registrations > 0) {
      consequences.push(`Removes the Git registration that names this path${facts.locked ? ", and its lock" : ""}.`);
    }
    consequences.push(`Deletes slot ${ordinal}'s row. Its ordinal is never reused, and a new slot starts from its own install.`);
    return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
  }

  /**
   * Discard and remove one unowned tree. Only a tree the unowned tree inventory keeps right now
   * is a target, so a request naming any other path - a slot, a live task's tree, `$HOME` - finds
   * nothing and is refused before anything on disk is inspected. The inventory checks the tree
   * again, under its own pass lock, before it removes anything.
   */
  private async buildRemoveUnownedPreview(
    request: Extract<WorktreeActionRequest, { action: "removeUnowned" }>,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<Omit<WorktreeActionPreview, "token" | "expiresAt">> {
    const tree = await this.deps.unownedTrees.describe(request.path);
    if (!tree) throw new WorktreeOperationError(404, "that path is not an unowned tree Mission Control kept", "not-found");
    const occupancy = (await this.deps.occupancy([tree.path])).get(tree.path)
      ?? { status: "unknown" as const, reason: "Process occupancy could not be inspected." };
    affected.push({
      provider: "git",
      id: digest({ path: tree.path }).slice(0, 24),
      path: tree.path,
      owner: null,
      version: null,
      safetyRevision: digest({ tree, occupancy }),
      diskBytes: null,
    });
    if (observed.pending.has(tree.path)) blockers.push("This tree already has an operation queued; wait for it to finish.");
    if (occupancy.status === "unknown") {
      risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
      blockers.push(occupancy.reason);
    } else if (occupancy.occupants.length > 0) {
      risks.push(risk("occupied", `${occupancy.occupants.length} process(es) occupy the tree`, false));
      blockers.push("Known processes must exit before the tree can be removed; Kill them from its row first.");
    }
    risks.push(risk("dirty", "Uncommitted, untracked, unpushed or ignored work will be discarded", true));
    const work = [tree.reason, ...tree.work.filter((each) => each !== tree.reason)];
    consequences.push(`Discards the work in ${tree.path}: ${work.join("; ")}.`);
    if (tree.files.length > 0) {
      consequences.push(`Files it deletes include: ${tree.files.join(", ")}${tree.moreFiles ? ", and more" : ""}.`);
    }
    consequences.push(tree.worktree
      ? "Removes the worktree with git worktree remove --force. Its harness/* branch is deleted only when a remote branch contains it, so unpushed commits stay on their branch."
      : "The folder is not a Git worktree, so it is deleted with every file in it.");
    return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
  }

  /** Mirrors `appendNativeTarget`: only the pool's own proven path can be orphaned. */
  private orphanedTarget({ pool, slot }: NativeTarget): boolean {
    return provenOrphan(pool, slot);
  }

  /** Return or destroy a fixed set of native slots, widened to every resource their tasks own. */
  private async buildSlotTargets(
    request: Extract<WorktreeActionRequest, { action: "return" | "destroy" }>,
    observed: Observation,
    initialTargets: NativeTarget[],
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<Omit<WorktreeActionPreview, "token" | "expiresAt">> {
    const targets = new Map(initialTargets.map((target) => [target.slot.slot.id, target]));
    const taskIds = new Set<string>();
    for (const target of initialTargets) {
      if (request.action === "destroy" && staleQuarantineLease(target.slot)) continue;
      if (target.slot.slot.activeOwnerKind !== "task" || !target.slot.slot.activeOwnerKey) continue;
      const identity = taskIdentity(target.slot.slot.activeOwnerKey);
      if (identity) taskIds.add(identity.id);
    }
    for (const taskId of taskIds) {
      const task = this.deps.tasks.get(taskId);
      if (!task) {
        blockers.push(`Task ${taskId} can no longer be resolved exactly.`);
        continue;
      }
      const expanded = await this.expandTaskResources(task, observed, affected, risks, blockers, consequences);
      await this.stateTaskDiscards(task, risks, consequences);
      for (const target of expanded) targets.set(target.slot.slot.id, target);
      for (const target of initialTargets.filter((candidate) =>
        candidate.slot.slot.activeOwnerKey?.startsWith(`${taskId}:`) &&
        !(request.action === "destroy" && staleQuarantineLease(candidate.slot)))) {
        const identity = taskIdentity(target.slot.slot.activeOwnerKey!);
        const resource = identity
          ? task.resources.find((candidate) => candidate.position === identity.position)
          : null;
        if (!resource || resource.provider !== "mission" ||
          resource.path !== target.slot.slot.path || resource.leaseId !== target.slot.slot.activeLeaseId) {
          blockers.push(`The selected native lease no longer matches task ${taskId}'s durable resource set.`);
        }
      }
    }
    // Only the requested set is removed. A sibling reached through its task is released, so
    // it must never be described as deleted or ask for acknowledgement of a deletion.
    const removing = new Set(initialTargets.map((target) => target.slot.slot.id));
    for (const target of targets.values()) {
      await this.appendNativeTarget(
        target,
        request.action,
        request.action === "destroy" && removing.has(target.slot.slot.id),
        observed,
        affected,
        risks,
        blockers,
        consequences,
      );
    }
    if (request.action === "destroy") {
      consequences.push(request.target.kind === "slot"
        ? "Removes this exact manager-owned Git worktree and its slot row after final revalidation."
        : "Removes only the fixed manager-owned slot set shown here after final revalidation.");
    } else if ([...targets.values()].some((target) =>
      !this.orphanedTarget(target) && !legacyReturnAwaitingVerification(target.slot.slot))) {
      consequences.push("Resets native slots that need a fresh return to the fetched remote default and retains them as warm capacity.");
    }
    return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
  }

  private finish(
    request: WorktreeActionRequest,
    inventoryRevision: string,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Omit<WorktreeActionPreview, "token" | "expiresAt"> {
    const unique = uniqRisks(risks);
    return {
      request,
      inventoryRevision,
      affected,
      risks: unique,
      requiredAcknowledgements: unique.filter((entry) => entry.acknowledgeable).map((entry) => entry.key),
      allowed: blockers.length === 0,
      blockers: [...new Set(blockers.map((entry) => compact(entry) ?? "operation is blocked"))],
      consequences: [...new Set(consequences)],
    };
  }

  /** Execute and wait for the outcome. The route uses `submit`; this is the same work, inline. */
  async execute(
    token: string,
    acknowledgements: readonly WorktreeRiskKey[],
  ): Promise<WorktreeActionExecuteResult> {
    if (this.tokens.get(token)?.preview.request.action === "warm") {
      // A Warm is an operation with a view of its own; inline, it is that operation awaited.
      this.submit(token, acknowledgements);
      await this.warmQueue;
      return { ok: true, action: "warm", message: this.successMessage("warm") };
    }
    const { held, acknowledgementSet } = this.claim(token, acknowledgements);
    return this.perform(held, acknowledgementSet);
  }

  /**
   * Accept an Execute and answer at once. Everything cheap and final - the token exists, it
   * is allowed, the acknowledgements are exactly the ones it asked for - is checked before
   * this returns. The fresh safety rebuild and the mutation it guards run afterwards on one
   * ordered queue, so an operator can keep selecting and destroying while earlier removals
   * finish, and two cleanups never race each other through Git.
   */
  submit(
    token: string,
    acknowledgements: readonly WorktreeRiskKey[],
  ): WorktreeActionSubmitResult {
    this.pruneTokens();
    if (this.operations.size >= this.deps.maxOperations) {
      // Refused before the token is claimed, so the same preview can be executed again once
      // there is room. Nothing listed is dropped to make it: accepted work runs to the end,
      // and a failure report - possibly the only record of a partial removal - leaves only
      // through Dismiss or an accepted retry.
      // A finished Warm is a report too: it stays listed, with its results and log, until it
      // is dismissed.
      const listed = [...this.operations.values()];
      const failed = listed.filter((entry) => entry.view.state === "failed").length;
      const finished = listed.filter((entry) => entry.view.state === "finished").length;
      const queued = this.operations.size - failed - finished;
      throw new WorktreeOperationError(
        503,
        finished > 0
          ? `${this.operations.size} operations are listed (${failed} failed, ${finished} finished Warms, ${queued} queued); dismiss a report or wait for queued operations to finish, then execute again`
          : failed > 0
            ? `${this.operations.size} cleanups are listed (${failed} failed, ${queued} queued); dismiss a failed report or wait for queued cleanups to finish, then execute again`
            : `${queued} cleanups are already queued; execute again when some have finished`,
        "unavailable",
      );
    }
    const pendingPaths = this.pendingPaths(null);
    const candidate = this.tokens.get(token);
    const overlap = candidate?.preview.affected.find((target) => pendingPaths.has(target.path));
    if (overlap) {
      this.tokens.delete(token);
      throw new WorktreeOperationError(409, `${overlap.path} already has a cleanup queued; wait for it to finish`, "changed");
    }
    const { held, acknowledgementSet } = this.claim(token, acknowledgements);
    const view: WorktreeOperationView = {
      id: this.deps.randomId(),
      request: held.preview.request,
      state: "queued",
      targets: held.preview.affected.map(({ provider, id, path }) => ({ provider, id, path })),
      error: null,
      changed: false,
      removals: this.removalTargets(held.preview).map(({ id, path }) => ({ id, path })),
      completed: [],
      queuedAt: this.deps.now(),
      finishedAt: null,
      warm: null,
    };
    const warm = held.preview.request.action === "warm" ? this.warmRun(view, held.preview) : null;
    const entry: HeldOperation = { view, held, acknowledgements: acknowledgementSet, warm };
    this.operations.set(view.id, entry);
    // A throwing publisher must not wedge every later operation behind a rejected link.
    if (warm) this.warmQueue = this.warmQueue.then(() => this.runWarm(entry)).catch(() => {});
    else this.queue = this.queue.then(() => this.runQueued(entry)).catch(() => {});
    this.deps.notifyChanged();
    return { ok: true, operation: this.viewOf(entry) };
  }

  /** Settles when every operation accepted so far has finished, whatever its outcome. */
  idle(): Promise<void> {
    return Promise.all([this.queue, this.warmQueue]).then(() => {});
  }

  /**
   * Forget a failed operation, or a finished Warm, the operator has read. Queued and running
   * work cannot be dismissed. A Warm's log stays while a slot row still names it.
   */
  dismiss(id: string): boolean {
    const entry = this.operations.get(id);
    if (!entry || worktreeOperationPending(entry.view)) return false;
    this.operations.delete(id);
    this.deps.notifyChanged();
    if (entry.warm) void this.sweepWarmLogs();
    return true;
  }

  /**
   * Cancel a queued or running Warm. A queued one finishes at once with every target cancelled.
   * A running one has its claim stopped, which kills the running step's process group; the
   * slot it holds is returned to the pool, with `deps_state` following the Stop rule, and the
   * targets after it are not reached. False for anything else.
   */
  cancel(id: string): boolean {
    const entry = this.operations.get(id);
    const warm = entry?.warm;
    if (!entry || !warm || !worktreeOperationPending(entry.view)) return false;
    if (!warm.cancelRequested) {
      warm.cancelRequested = true;
      warm.controller.abort("cancelled");
      if (entry.view.state === "queued") {
        for (const target of warm.targets) {
          target.outcome = "cancelled";
          target.detail = "cancelled before the Warm started";
        }
        entry.view.state = "finished";
        entry.view.finishedAt = this.deps.now();
      }
    }
    this.deps.notifyChanged();
    return true;
  }

  private warmRun(view: WorktreeOperationView, preview: WorktreeActionPreview): WarmRun {
    const slots = new Map(this.manager.store.slots().map((slot) => [slot.id, slot]));
    const request = preview.request;
    return {
      controller: new AbortController(),
      ring: new TailRing(WORKFLOW_EXECUTION_LIMITS.checkOutput),
      targets: preview.affected.map((target) => ({
        slotId: target.id,
        ordinal: slots.get(target.id)?.ordinal ?? 0,
        path: target.path,
        outcome: "pending",
        detail: null,
      })),
      log: new WarmLogFile(view.id, this.warmLogPath(view.id), () =>
        `Warm ${view.id}, accepted ${new Date(view.queuedAt).toISOString()}\n` +
        `${request.action === "warm" && request.target.kind === "pool" ? "Warm idle slots" : "Warm"}: ` +
        `${preview.affected.map((target) => target.path).join(", ")}\n`),
      cancelRequested: false,
      timer: null,
    };
  }

  /**
   * Run one Warm's targets in order. Each is decided when its turn comes: a slot that is no
   * longer idle then is skipped, untouched. The operation stays listed as `finished` so its
   * results and log can be read, until it is dismissed.
   */
  private async runWarm(entry: HeldOperation): Promise<void> {
    const warm = entry.warm!;
    if (entry.view.state !== "queued") return;
    entry.view.state = "running";
    this.deps.notifyChanged();
    try {
      for (const target of warm.targets) {
        if (warm.controller.signal.aborted) {
          target.outcome = "cancelled";
          target.detail = "cancelled before its turn";
          this.warmOutput(entry, `Slot ${target.ordinal}: cancelled. ${target.detail}\n`);
          continue;
        }
        target.outcome = "running";
        this.deps.notifyChanged();
        const startedAt = this.deps.now();
        let result: WarmSlotResult;
        try {
          result = await this.manager.warmSlot({
            slotId: target.slotId,
            operationId: entry.view.id,
            signal: warm.controller.signal,
            output: (text) => this.warmOutput(entry, text),
            log: { path: warm.log.path, open: () => warm.log.open() },
          });
        } catch (error) {
          console.error("[worktrees] Warm failed:", error);
          result = { outcome: "failed", reason: compact(error instanceof Error ? error.message : String(error)) ?? "Warm failed" };
        }
        switch (result.outcome) {
          case "warmed":
            target.outcome = "warmed";
            target.detail = result.stepsSkipped ? "Its dependencies already matched; no step ran." : null;
            break;
          case "claimFailed":
            target.outcome = "claimFailed";
            target.detail = `Step ${result.warning.step} of ${result.warning.stepCount} ${result.warning.reason}.`;
            break;
          default:
            target.outcome = result.outcome;
            target.detail = compact(result.reason);
        }
        this.manager.recordOperation(target.slotId, {
          at: this.deps.now(),
          operation: "warm",
          outcome: warmOutcome(result),
          reason: target.detail,
          actor: "operator",
          durationMs: this.deps.now() - startedAt,
          meta: { operationId: entry.view.id },
        });
        this.warmOutput(entry, `Slot ${target.ordinal}: ${target.outcome}${target.detail ? `. ${target.detail}` : ""}\n`);
      }
      entry.view.state = "finished";
    } catch (error) {
      entry.view.state = "failed";
      entry.view.error = compact(error instanceof Error ? error.message : String(error)) ?? "Warm failed";
      console.error("[worktrees] Warm operation failed:", error);
      // The one slot a throw can leave undecided: nothing past it was reached.
      for (const target of warm.targets.filter((candidate) => candidate.outcome === "running")) {
        this.manager.recordOperation(target.slotId, {
          at: this.deps.now(),
          operation: "warm",
          outcome: "failed",
          reason: entry.view.error,
          actor: "operator",
          durationMs: this.deps.now() - entry.view.queuedAt,
          meta: { operationId: entry.view.id },
        });
      }
    } finally {
      entry.view.finishedAt = this.deps.now();
      if (warm.timer) clearTimeout(warm.timer);
      warm.timer = null;
      await warm.log.close();
      this.deps.notifyChanged();
      // A Warm replaces each slot's previous log, which no row names any more.
      await this.sweepWarmLogs();
    }
  }

  /**
   * A Warm's output, already redacted: into its tail and its log. The dashboard learns of it
   * through the content-free worktrees bump, at most once per `warmTailIntervalMs`.
   */
  private warmOutput(entry: HeldOperation, text: string): void | Promise<void> {
    const warm = entry.warm;
    if (!warm || !text) return undefined;
    warm.ring.push(Buffer.from(text, "utf8"));
    const backpressure = warm.log.write(text);
    if (!warm.timer) {
      warm.timer = unref(setTimeout(() => {
        warm.timer = null;
        this.deps.notifyChanged();
      }, this.deps.warmTailIntervalMs));
    }
    return backpressure;
  }

  private warmLogPath(id: string): string {
    return join(this.deps.warmLogsDirectory, `${id}.log`);
  }

  /** A slot row's log path as the slot card links it, or null for a path this service did not name. */
  private warmLogView(path: string | null): WorktreeWarmLogView | null {
    if (!path || dirname(path) !== this.deps.warmLogsDirectory) return null;
    const match = WARM_LOG_NAME.exec(basename(path));
    return match ? { id: match[1]!, path } : null;
  }

  /**
   * Remove every Warm log that no listed operation and no slot row names. Startup runs it once
   * no operation can exist, so only the logs slot rows name survive a restart; each finished
   * Warm and each dismissal runs it again for the logs they left behind.
   */
  async sweepWarmLogs(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.deps.warmLogsDirectory);
    } catch {
      return;
    }
    let referenced: Set<string>;
    try {
      referenced = this.manager.store.depsLogPaths();
    } catch (error) {
      console.warn(`[worktrees] Warm logs were kept: slot rows could not be read: ${compact(String(error))}`);
      return;
    }
    for (const name of names) {
      const match = WARM_LOG_NAME.exec(name);
      if (!match || this.operations.has(match[1]!)) continue;
      const path = this.warmLogPath(match[1]!);
      if (referenced.has(path)) continue;
      try {
        if (!(await lstat(path)).isFile()) continue;
        await rm(path, { force: true });
      } catch (error) {
        console.warn(`[worktrees] Warm log ${path} could not be removed: ${compact(String(error))}`);
      }
    }
  }

  /**
   * A Warm log, for the operation view's and the slot card's link. Only a log a listed
   * operation or a slot row names is served; null for anything else.
   *
   * A log is complete and unbounded, so it is never read into memory: the caller gets a stream
   * of exactly the `size` bytes the file held when it was opened. A running Warm keeps
   * appending, and a fixed length keeps the response's length true.
   */
  async warmLog(id: string): Promise<{ id: string; path: string; size: number; stream: Readable } | null> {
    if (!WARM_LOG_ID.test(id)) return null;
    const path = this.warmLogPath(id);
    if (!this.operations.has(id) && !this.manager.store.depsLogPaths().has(path)) return null;
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(path, "r");
    } catch {
      return null;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        await handle.close();
        return null;
      }
      if (stat.size === 0) {
        await handle.close();
        return { id, path, size: 0, stream: Readable.from([]) };
      }
      // Closes the handle when it ends, errors, or is destroyed by a client that went away.
      return { id, path, size: stat.size, stream: handle.createReadStream({ start: 0, end: stat.size - 1 }) };
    } catch {
      await handle.close().catch(() => {});
      return null;
    }
  }

  private viewOf(entry: HeldOperation): WorktreeOperationView {
    const { view, warm } = entry;
    let warmView: WorktreeWarmOperationView | null = null;
    if (warm) {
      const tail = warm.ring.read();
      warmView = {
        targets: warm.targets.map((target) => ({ ...target })),
        tail: tail.text,
        truncatedBytes: tail.truncatedBytes,
        log: warm.log.opened ? { id: warm.log.id, path: warm.log.path } : null,
        cancelRequested: warm.cancelRequested,
      };
    }
    return {
      ...view,
      targets: view.targets.map((target) => ({ ...target })),
      removals: view.removals.map((target) => ({ ...target })),
      completed: view.completed.map((target) => ({ ...target })),
      warm: warmView,
    };
  }

  private async runQueued(entry: HeldOperation): Promise<void> {
    entry.view.state = "running";
    try {
      await this.perform(entry.held, entry.acknowledgements, entry.view.id, (target) => {
        entry.view.completed.push({ id: target.id, path: target.path });
      });
      // Success needs no record: the slots are gone or returned, which the inventory shows.
      this.operations.delete(entry.view.id);
    } catch (error) {
      entry.view.state = "failed";
      entry.view.finishedAt = this.deps.now();
      entry.view.changed = error instanceof WorktreeOperationError && error.code === "changed";
      entry.view.error = compact(error instanceof Error ? error.message : String(error)) ?? "operation failed";
      if (!(error instanceof WorktreeOperationError)) {
        console.error("[worktrees] background operation failed:", error);
      }
    } finally {
      this.deps.notifyChanged();
      // A destroy or prune can remove the last slot row that names a Warm log, after its Warm
      // was already dismissed. Whatever the outcome, partial removals included, the log goes now.
      await this.sweepWarmLogs();
    }
  }

  /** Every path a queued or running operation covers, optionally without one operation's own. */
  private pendingPaths(excludeOperation: string | null): Set<string> {
    return new Set([...this.operations.values()]
      .filter((entry) => worktreeOperationPending(entry.view) && entry.view.id !== excludeOperation)
      .flatMap((entry) => entry.view.targets.map((target) => target.path)));
  }

  private operationViews(): WorktreeOperationView[] {
    return [...this.operations.values()].map((entry) => this.viewOf(entry));
  }


  private claim(
    token: string,
    acknowledgements: readonly WorktreeRiskKey[],
  ): { held: HeldPreview; acknowledgementSet: Set<WorktreeRiskKey> } {
    this.pruneTokens();
    const held = this.tokens.get(token);
    this.tokens.delete(token);
    if (!held) throw new WorktreeOperationError(409, "preview expired or is no longer valid; refresh it", "changed");
    if (!held.preview.allowed) throw new WorktreeOperationError(422, held.preview.blockers[0] ?? "operation is blocked", "blocked");
    const acknowledgementSet = new Set(acknowledgements);
    if (acknowledgementSet.size !== acknowledgements.length) {
      throw new WorktreeOperationError(422, "acknowledgement keys must be unique", "blocked");
    }
    const missing = held.preview.requiredAcknowledgements.filter((key) => !acknowledgements.includes(key));
    if (missing.length > 0) {
      throw new WorktreeOperationError(422, `missing acknowledgement: ${missing.join(", ")}`, "blocked");
    }
    const unexpected = acknowledgements.filter((key) => !held.preview.requiredAcknowledgements.includes(key));
    if (unexpected.length > 0) {
      throw new WorktreeOperationError(422, `unexpected acknowledgement: ${unexpected.join(", ")}`, "blocked");
    }
    return { held, acknowledgementSet };
  }

  private async perform(
    held: HeldPreview,
    acknowledgementSet: Set<WorktreeRiskKey>,
    operationId: string | null = null,
    removed: (target: WorktreeActionAffected) => void = () => {},
  ): Promise<WorktreeActionExecuteResult> {
    const startedAt = this.deps.now();
    const progress: OperationProgress = { finished: new Set(), moved: false, uncertain: false, settled: null };
    try {
      await this.manager.slotsSettled(
        held.preview.affected.filter((target) => target.provider === "mission").map((target) => target.id),
        SLOT_SETTLE_MS,
      );
      const prepared = await this.prepare(held.preview.request, operationId);
      if (cleanupOwned(held.preview.affected.map(target => target.path))) {
        throw new WorktreeOperationError(409, "Stop retries or close the Inbox review first.", "changed");
      }
      if (previewFingerprint(prepared.built) !== held.fingerprint) {
        throw new WorktreeOperationError(409, "worktree state changed after preview; refresh before executing", "changed");
      }
      // publishOnSuccess covers legacy-only actions where no native manager method calls
      // publish(). Supplying the service publisher also coalesces native mutations through the
      // same content-free invalidation path instead of emitting once from each dependency.
      await runAsWorktreeActor("operator", () => this.manager.runChangeBatch(
        () => prepared.run(held, acknowledgementSet, removed, progress),
        true,
        this.deps.notifyChanged,
      ));
    } catch (error) {
      const reason = compact(error instanceof Error ? error.message : String(error)) ?? "operation failed";
      const refused = error instanceof WorktreeOperationError && error.code !== "unavailable" && !progress.uncertain;
      const outcome = progress.moved || progress.finished.size > 0 ? "partial" : refused ? "refused" : "failed";
      this.recordOperation(held, operationId, startedAt, progress.settled ?? { outcome, reason }, progress);
      throw error;
    }
    this.recordOperation(held, operationId, startedAt, progress.settled ?? { outcome: "done", reason: null }, progress);
    if (held.preview.request.action === "legacyReturn") this.legacyVisibleRevision = null;
    return { ok: true, action: held.preview.request.action, message: this.successMessage(held.preview.request.action) };
  }

  /**
   * One row per slot a finished operation targeted, each with the whole operation's outcome. A
   * partly done row says which side of the stop its slot fell on. A task's other slots in a
   * Destroy are only returned, so their rows say Return. An Unowned trees removal has no slot,
   * so it is logged instead.
   */
  private recordOperation(
    { preview, removals }: HeldPreview,
    operationId: string | null,
    startedAt: number,
    { outcome, reason }: WorktreeOperationSettled,
    progress: OperationProgress,
  ): void {
    const { request } = preview;
    if (request.action === "removeUnowned") {
      console.log(`[worktrees] Unowned tree ${request.path}: ${outcome}${reason ? `: ${reason}` : ""}`);
      return;
    }
    const operation = historyOperation(request.action);
    if (!operation) return;
    const at = this.deps.now();
    for (const target of preview.affected) {
      if (target.provider !== "mission") continue;
      const stopped = outcome === "partial" && progress.settled === null;
      this.manager.recordOperation(target.id, {
        at,
        operation: request.action === "destroy" && !removals.has(target.id) ? "return" : operation,
        outcome,
        reason: !stopped
          ? reason
          : progress.finished.has(target.id)
            ? `This slot finished, and the operation stopped at a later step: ${reason}`
            : `The operation stopped partway, before this slot finished: ${reason}`,
        actor: "operator",
        durationMs: at - startedAt,
        meta: { operationId },
      });
    }
  }

  /**
   * One guarded Kill's entry. A process in a tree no slot holds is logged instead, as an Unowned
   * trees operation is. The entry names the PID and never the command, whose arguments can
   * carry what a claim variable held.
   */
  recordKill(kill: OrphanKillRecord): void {
    const { result, pid } = kill;
    const outcome = result.ok ? "done" : result.failed ? "failed" : "refused";
    const reason = result.ok ? `Stopped process ${pid} with ${result.signal}.` : result.error;
    const slotId = kill.slotId ?? this.manager.store.slots().find((slot) => slot.path === kill.path)?.id;
    if (!slotId) {
      console.log(`[worktrees] Kill in unowned tree ${kill.path}: ${outcome}: ${reason}`);
      return;
    }
    const at = this.deps.now();
    this.manager.recordOperation(slotId, {
      at,
      operation: "kill",
      outcome,
      reason,
      actor: "operator",
      durationMs: at - kill.startedAt,
      meta: { pid },
    });
    this.deps.notifyChanged();
  }

  /** `removed` hears each slot the moment its removal is confirmed, so a later failure is partial, not silent. */
  private async dispatch(
    held: HeldPreview,
    acknowledgements: Set<WorktreeRiskKey>,
    removed: (target: WorktreeActionAffected) => void,
    progress: OperationProgress,
    expectedWork?: string,
    expectedCommit?: string,
    recoverInPlace = false,
  ): Promise<void> {
    const { preview } = held;
    const request = preview.request;
    const finished = (target: WorktreeActionAffected): void => {
      progress.finished.add(target.id);
      removed(target);
    };
    if (request.action === "reconcile") {
      if (!(await this.manager.reconcilePoolById(request.poolId))) {
        throw new WorktreeOperationError(409, "native pool disappeared before reconciliation", "changed");
      }
      return;
    }
    if (request.action === "recover") {
      const target = preview.affected[0]!;
      if (recoverInPlace) {
        // The manager proves the slot again under its lock and changes no file.
        try {
          await this.manager.recoverQuarantineForOperator(target.id, target.version!);
        } catch (error) {
          throw new WorktreeOperationError(409, error instanceof Error ? error.message : String(error), "changed");
        }
        return;
      }
      const result = await this.manager.recoverSlot({
        slotId: target.id,
        expectedVersion: target.version ?? undefined,
        allowDirty: acknowledgements.has("dirty"),
        automatic: false,
        expectedWork,
      });
      progress.settled = this.manager.recoverySettled(target.id, target.version, result);
      if (result.outcome === "recovered") return;
      throw new WorktreeOperationError(
        result.outcome === "outcomeUnknown" ? 503 : 409,
        result.reason,
        result.outcome === "outcomeUnknown" ? "unavailable" : "changed",
      );
    }
    if (request.action === "rebuildLayer") {
      const target = preview.affected[0]!;
      try {
        await this.manager.rebuildLayer(target.id, target.version!);
      } catch (error) {
        throw new WorktreeOperationError(409, error instanceof Error ? error.message : String(error), "changed");
      }
      return;
    }
    if (request.action === "repair") {
      const target = preview.affected[0]!;
      // The operator's Repair is the only one that registers a folder again (S17).
      const result = await this.manager.repairSlot({
        slotId: target.id,
        expectedVersion: target.version ?? undefined,
        reregister: true,
        expectedCommit,
      });
      progress.settled = this.manager.recoverySettled(target.id, target.version, result);
      if (result.outcome === "recovered" || result.outcome === "heldWork") return;
      throw new WorktreeOperationError(
        result.outcome === "outcomeUnknown" ? 503 : 409,
        result.reason,
        result.outcome === "outcomeUnknown" ? "unavailable" : "changed",
      );
    }
    if (request.action === "forget") {
      const target = preview.affected[0]!;
      const result = await this.manager.forgetSlot({ slotId: target.id, expectedVersion: target.version ?? undefined });
      if (result.outcome === "forgotten") {
        finished(target);
        return;
      }
      // An unknown outcome past the write-ahead may have deleted part of the folder.
      progress.moved = result.outcome === "outcomeUnknown" && this.manager.store.slot(target.id)?.version !== target.version;
      throw new WorktreeOperationError(
        result.outcome === "outcomeUnknown" ? 503 : 409,
        result.reason,
        result.outcome === "outcomeUnknown" ? "unavailable" : "changed",
      );
    }
    if (request.action === "removeUnowned") {
      const refused = await this.deps.unownedTrees.discard(preview.affected[0]!.path);
      if (refused) throw new WorktreeOperationError(409, `Unowned tree was not removed: ${refused}`, "changed");
      return;
    }
    if (request.action === "prune" || request.action === "trimIdle") {
      for (const target of preview.affected) {
        const result = await this.manager.removeSlot({
          slotId: target.id,
          expectedVersion: target.version ?? undefined,
          allowDirty: false,
          allowUnmerged: false,
        });
        this.assertRemoved(result);
        finished(target);
      }
      return;
    }
    if (request.action === "legacyReturn") {
      // TaskManager owns agent quiescence, archive capture, durable task fields, and the
      // provider-aware teardown. Its daemon instance receives this same legacy service, so
      // reclaim reaches the exact conditional adapter once and clears task ownership only
      // after Treehouse confirms the path disappeared. Calling executeReturn here as well
      // would run after the durable owner was cleared and would turn success into a false
      // conflict. Check recovery owns the equivalent ordering for check leases.
      if (request.owner.kind === "task") await this.reclaimTask(request.owner.id, held, progress);
      else await this.recoverCheck(request.owner.id, progress);
      return;
    }
    const recoveredOwners = new Set<string>();
    for (const target of preview.affected) {
      const owner = target.owner;
      const parsedTask = owner?.kind === "task" ? taskIdentity(owner.key) : null;
      const ownerIdentity = owner
        ? owner.kind === "task"
          ? parsedTask ? `task:${parsedTask.id}` : null
          : `${owner.kind}:${owner.key}`
        : null;
      if (!owner || (ownerIdentity && recoveredOwners.has(ownerIdentity))) continue;
      if (owner.kind === "task") {
        if (!parsedTask) throw new WorktreeOperationError(409, "task owner changed after preview", "changed");
        await this.reclaimTask(parsedTask.id, held, progress);
      } else if (owner.kind === "check") {
        await this.recoverCheck(owner.key, progress);
      } else if (owner.kind === "warm") {
        throw new WorktreeOperationError(409, "worktree maintenance holds this slot and returns it when it ends", "changed");
      } else {
        const found = this.manager.lookupLease({ path: target.path, owner: { kind: "manual", key: owner.key } });
        if (found.state !== "active") throw new WorktreeOperationError(409, "manual lease changed after preview", "changed");
        const released = await this.manager.release(found.lease, {
          ownerAuthorized: true,
          requireClean: !acknowledgements.has("dirty"),
        });
        if (released.outcome !== "released" && released.outcome !== "alreadyReleased") {
          throw new WorktreeOperationError(released.outcome === "outcomeUnknown" ? 503 : 409, released.reason, released.outcome === "outcomeUnknown" ? "unavailable" : "changed");
        }
      }
      progress.moved = true;
      if (ownerIdentity) recoveredOwners.add(ownerIdentity);
    }
    if (request.action === "destroy") {
      for (const target of this.removalTargets(preview)) {
        const result = await this.manager.removeSlot({
          slotId: target.id,
          expectedVersion: target.owner ? undefined : target.version ?? undefined,
          allowStaleLease: target.owner === null,
          allowDirty: acknowledgements.has("dirty") ? "including-preserved" : false,
          allowUnmerged: acknowledgements.has("unlanded"),
          allowUnverifiable: acknowledgements.has("unverifiable") && held.unverifiable.has(target.id),
        });
        this.assertRemoved(result);
        finished(target);
      }
    }
  }

  /**
   * The exact slots an accepted preview will remove, fixed when it is accepted. Owners of
   * other affected paths are recovered, not removed. A retry after a partial failure is built
   * from this set, so nothing that joined a pool afterwards can ride along.
   */
  private removalTargets(preview: WorktreeActionPreview): WorktreeActionAffected[] {
    const request = preview.request;
    if (request.action === "prune" || request.action === "forget" || request.action === "trimIdle" || isLeftoverRequest(request)) return preview.affected;
    if (request.action !== "destroy") return [];
    return preview.affected.filter((target) => {
      if (target.provider !== "mission") return false;
      if (request.target.kind === "slot") return target.id === request.target.slotId;
      if (request.target.kind === "slots") return request.target.slotIds.includes(target.id);
      return this.manager.store.slot(target.id)?.poolId === request.target.poolId;
    });
  }

  /**
   * Reclaim a task, noting what came back for its history rows. Teardown attempts every tree and
   * reports the failures together, so a failed reclaim can still have returned some of them.
   */
  private async reclaimTask(id: string, { preview, removals }: HeldPreview, progress: OperationProgress): Promise<void> {
    const result = await this.deps.tasks.reclaim(id);
    const owned = preview.affected.filter(({ owner }) => owner?.kind === "task" && taskIdentity(owner.key)?.id === id);
    for (const target of result.ok ? owned : owned.filter(({ path }) => result.reclaimed?.includes(path))) {
      progress.moved = true;
      if (!removals.has(target.id)) progress.finished.add(target.id);
    }
    if (result.ok) return;
    if (result.reclaimed) progress.uncertain = true;
    throw new WorktreeOperationError(409, result.error ?? "task cleanup was refused", "changed");
  }

  private async recoverCheck(id: string, progress: OperationProgress): Promise<void> {
    const result = await this.deps.checks.recoverForOperator(id, this.deps.checkRecovery);
    if (result.outcome === "returned" || result.outcome === "lost") return;
    if (result.outcome === "retry") progress.uncertain = true;
    throw new WorktreeOperationError(409, result.reason, "changed");
  }

  private assertRemoved(result: Awaited<ReturnType<WorktreeManager["removeSlot"]>>): void {
    if (result.outcome === "removed" || result.outcome === "alreadyRemoved") return;
    throw new WorktreeOperationError(
      result.outcome === "outcomeUnknown" ? 503 : result.outcome === "refused" ? 422 : 409,
      result.reason,
      result.outcome === "outcomeUnknown" ? "unavailable" : result.outcome === "refused" ? "blocked" : "changed",
    );
  }

  async slotPath(slotId: string): Promise<string | null> {
    const pool = (await this.manager.status()).find((entry) =>
      entry.slots.some((slot) => slot.slot.id === slotId));
    if (!pool || !pool.identityValid || !pool.markerValid) return null;
    const slot = pool.slots.find((entry) => entry.slot.id === slotId);
    // A busy slot's own Git is not read, so its repository match is unknown. Opening a shell
    // writes nothing, and its exact pool path and Git registration still prove the folder.
    const repositoryProven = slot?.repositoryMatches === true || (slot?.busy != null && slot.repositoryMatches === null);
    return slot?.nativePath && slot.registered === true && repositoryProven
      ? slot.slot.path
      : null;
  }

  private pruneTokens(): void {
    const now = this.deps.now();
    for (const [token, held] of this.tokens) {
      if (held.preview.expiresAt <= now) this.tokens.delete(token);
    }
  }

  private successMessage(action: WorktreeActionRequest["action"]): string {
    switch (action) {
      case "return": return "Worktree returned to warm capacity.";
      case "recover": return "Quarantined worktree recovered to warm capacity.";
      case "repair": return "Registration repaired. A slot that holds work stays quarantined for Recover.";
      case "forget": return "Slot forgotten: its folder, registration and row are gone.";
      case "removeUnowned": return "Unowned tree discarded and removed.";
      case "rebuildLayer": return "Prepared layer cleared. Saved preservation paths are kept and the next lease reinstalls the layer.";
      case "prune": return "Safe candidate set pruned.";
      case "reconcile": return "Pool re-observed; uncertainty remains quarantined.";
      case "destroy": return "Fixed worktree target destroyed.";
      case "legacyReturn": return "Exact legacy lease returned through its domain owner.";
      case "warm": return "Warm finished.";
      case "trimIdle": return "Idle slots over the cache budget removed.";
      case "removeLeftovers": return "Leftover checkouts removed.";
      case "pruneRegistrations": return "Dead worktree registrations pruned.";
      case "removeEmptyOrdinals": return "Empty slot folders removed.";
    }
  }
}
