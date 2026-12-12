import type { TaskRepoRef } from "@shared/task-repos.ts";
import { removeOrphanedTaskCheckout, type OrphanRemovalGuard } from "./orphaned-task-checkout.ts";
import { storageUnitTouched, type StorageReason, type StorageUnitSink } from "../storage-unit-sink.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { HistoryResumeCheckout, HistoryResumeKeptReason } from "@shared/history.ts";
import { managedReturnAuthorizedForLease } from "../recovery/return-intents.ts";
import type { WorktreeClaim } from "@shared/protocol.ts";
import type { WorktreeProvider } from "@shared/types.ts";
import {
  isWorktreeOwnerKind,
  type WorktreeHistoryActor,
  type WorktreeOwnerKind,
  type WorktreeRecoveryCheck,
  type WorktreeRecoveryRefusalView,
  type WorktreeOperationOutcome,
} from "@shared/worktrees.ts";
import { cleanupAgentSubprocessEnv } from "../agent-subprocess-env.ts";
import { WORKTREE_POOLS_DIR, envVar } from "../config.ts";
import { openDb } from "../db.ts";
import { describeCommandFailure, run, unansweredOutcome } from "../util/exec.ts";
import { removeTree } from "../util/remove-tree.ts";
import { unref } from "../util/timers.ts";
import {
  worktreeRepositoryIdentity,
  type WorktreeRepositoryIdentity,
} from "../util/git.ts";
import {
  ClaimRegistry,
  claimEnvironment,
  claimFingerprint,
  claimSecrets,
  claimVariableNames,
  describeClaimFailure,
  encodeClaimFailure,
  readTreeBlobs,
  redactClaimValues,
  renderClaimArgv,
  runClaimStep,
  runClaimSteps,
  type ClaimEnvironment,
  type ClaimStepRequest,
  type ClaimStepResult,
  type RunningClaim,
  type TreeBlob,
  type WorktreeClaimWarning,
} from "./claim.ts";
import { currentWorktreeActor, runAsWorktreeActor } from "./actor.ts";
import { MANUAL_PICKUP_WINDOW_MS, ManualAcquireRequests } from "./manual-requests.ts";
import { resolveWorktreePolicy, type WorktreePolicy } from "./config.ts";
import { copyableEnvFiles, mainCheckoutEnvFiles, provisionEnvFiles, removeEnvCopies } from "./lease-env.ts";
import { ignoredSweepMode, leaseOwnedSlotState, type NativeReturnTarget, type NativeReturnRetention } from "./native-lease-return.ts";
import {
  deleteLeaseOutput,
  layerIntact,
  listIgnoredTopLevel,
  mountWithin,
  nextPreparedLayer,
  systemMountPoints,
  pendingLeaseOutput,
  removeLayer,
  type LeaseOutputFailure,
} from "./lease-output.ts";
import { installedRootFingerprint, pruneIgnoredEvidence, sweepIgnored } from "./ignored-sweep.ts";
import { inspectPooledCheckInputs, type ShippedNodePackageGo } from "./check-inputs.ts";
import {
  NativeWorktreeGit,
  isCheckoutBranchName,
  type BranchCheckoutMode,
  type GitResult,
  type WorktreeGit,
  type SelectiveReset,
  type PreparedWorktreeRemoval,
  type WorktreeRegistration,
} from "./git.ts";
import {
  ensureWorktreePoolMarker,
  observeWorktreePoolMarker,
  readWorktreePoolMarker,
  type WorktreePoolMarkerReading,
} from "./marker.ts";
import { bothAttempts, OBSERVATION_RETRY_DELAY_MS, pauseFor } from "./observation-retry.ts";
import {
  clearableQuarantineReason,
  INTERRUPTED_FORGET,
  OBSERVATION_FAILURE,
  observationFailureText,
  ORPHANED_SLOT_REASON,
  RECOVER_REFUSES_INTERRUPTED_FORGET,
  REGISTRATION_OR_IDENTITY,
  registrationOrIdentityQuarantine,
  registrationRepairQuarantine,
  REMOVAL_UNFINISHED,
  RESERVATION_NOT_HANDED_BACK,
  sameObservationFailure,
  splitObservationFailure,
  withObservationFailure,
  withoutObservationFailure,
} from "./quarantine-reasons.ts";
import {
  describeRegistrationFix,
  diagnoseRegistration,
  forgetCause,
  UNREGISTERED_SLOT,
  type RegistrationDiagnosis,
  type RegistrationFix,
} from "./registration-repair.ts";
import { repairStagingRoot, restoreStagedEntries, stagedRepairs, stageSlotEntries } from "./repair-staging.ts";
import { observeSlotOrphan, type SlotOrphanEvidence } from "./orphan.ts";
import { checkoutRegistration } from "./registration.ts";
import { taskOwner } from "./owners.ts";
import { trackedRun } from "./own-processes.ts";
import {
  defaultFileHolders,
  indexLockBlocker,
  inspectSlotIndexLock,
  lockCausedQuarantine,
  slotGitDirectory,
  type FileHolders,
  type SlotIndexLock,
} from "./index-lock.ts";
import {
  describeWorktreeResetWork,
  worktreeResetWork,
  worktreeResetWorkKey,
  type WorktreeResetWork,
} from "../git/worktree-return-safety.ts";
import {
  describeWorktreeOccupants,
  inspectWorktreeOccupancy,
  pathContains,
  type WorktreeOccupancy,
} from "./occupancy.ts";
import {
  WORKTREE_SLOT_STATES,
  WorktreeStore,
  countsTowardCapacity,
  isDepsWriteAhead,
  type WorktreeClaimSlotState,
  type WorktreeOperationEntry,
  quarantineAutoRecoverable,
  legacyGoQuarantine,
  quarantineRecoverable,
  neverProvisioned,
  rebuildOutlook,
  type WorktreePoolRow,
  type WorktreeQuarantineCategory,
  type TerminalTaskHandoff,
  type WorktreeSlotRow,
  type WorktreeTimingEntry,
} from "./store.ts";

const SHA = /^[0-9a-f]{40}$/;
const MAX_OWNER_BYTES = 512;
const MAX_ERROR_BYTES = 2048;
const DEFAULT_SWEEP_MS = 300_000;
// Cover automatic retries and short bursts of parallel checks with the same residue.
const CONTAMINATION_WINDOW_MS = 5 * 60_000;
const MIN_SWEEP_MS = 30_000;
const MAX_SWEEP_MS = 604_800_000;
const STOPPING_REASON = "the daemon is stopping, so no dependency claim can start";
const STOPPED_REASON = "the daemon stopped during this slot's dependency claim, so nothing was granted";

/** Where a removed dependency seed staged its clones, inside the pool's directory. */
const LEGACY_SEED_STAGING_DIRECTORY = ".seed-staging";

// `warm` is maintenance, never a task: a slot held for a moment by an operation running in this
// daemon. Its key is the operation's own id, and the owner is referenced exactly while that
// operation runs here. An older build's dependency seed held its source slot this way.
export type { WorktreeOwnerKind };
export interface WorktreeOwner {
  kind: WorktreeOwnerKind;
  key: string;
}

export interface NativeWorktreeLease {
  slotId: string;
  poolId: string;
  path: string;
  provider: Extract<WorktreeProvider, "mission">;
  leaseId: string;
  owner: WorktreeOwner;
  baseSha: string;
  slotVersion: number;
}

export interface WorktreeOwnerReference {
  slotId: string;
  leaseId: string;
  owner: WorktreeOwner;
}

export type WorktreeAcquireResult =
  | {
      outcome: "acquired";
      lease: NativeWorktreeLease;
      /**
       * Present only when the pool's dependency claim ran and failed. The lease is granted
       * anyway: a failed claim hands the slot over with this warning, never quarantines it.
       */
      claimWarning?: WorktreeClaimWarning;
      /**
       * The fingerprint paths of the claim that failed, beside `claimWarning` only. A check
       * decides who owns its failure by these, and reading them from the claim that actually
       * ran keeps a settings edit made meanwhile from changing the answer.
       */
      claimFingerprintPaths?: string[];
    }
  | { outcome: "notAcquired"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

/**
 * What one Warm did to its target slot.
 *
 * - `warmed`: held, fetched, reset to origin's default, claimed (or skipped on a matching
 *   fingerprint), and returned as available.
 * - `claimFailed`: the same, but the claim failed, timed out or was stopped; the slot was
 *   returned with the failure recorded, as any failed claim is.
 * - `skipped`: never touched, because the slot was not idle, or its pool could not be warmed.
 * - `cancelled`: Cancel landed before the slot was held, or before the claim began; a held
 *   slot was returned.
 * - `failed`: something other than the claim went wrong after the slot was held. The slot was
 *   quarantined, or is still held by a `warm` owner nobody references, which the next
 *   reconciliation returns or quarantines.
 */
export type WarmSlotResult =
  | { outcome: "warmed"; stepsSkipped: boolean }
  | { outcome: "claimFailed"; warning: WorktreeClaimWarning }
  | { outcome: "skipped"; reason: string }
  | { outcome: "cancelled"; reason: string }
  | { outcome: "failed"; reason: string };

export type WorktreeLeaseAsIsResult =
  | { outcome: "leased"; lease: NativeWorktreeLease }
  /** Leased, quarantined or gone: not the pool's to hand out, so no lease was taken. */
  | { outcome: "noLease" }
  | { outcome: "refused"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

export type WorktreeLeaseForResumeResult =
  | { outcome: "leased"; lease: NativeWorktreeLease; checkout: HistoryResumeCheckout }
  | { outcome: "refused"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

/**
 * What `returnResumed` did with a History Resume's slot once its session ended: handed it back,
 * kept it leased because it is not clean (and why), or found the launch no longer holds it.
 */
export type WorktreeResumeReturnResult =
  | { outcome: "released" }
  | { outcome: "kept"; reason: HistoryResumeKeptReason }
  | { outcome: "notHeld" }
  | { outcome: "refused"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

export type WorktreeReleaseResult =
  | { outcome: "released" }
  | { outcome: "alreadyReleased" }
  /** `processes` names what occupied the slot, when occupancy was the refusal. */
  | { outcome: "refused"; reason: string; processes?: WorktreeBlockingProcess[] }
  | { outcome: "outcomeUnknown"; reason: string };

type ReleaseBlocker = { reason: string; processes?: WorktreeBlockingProcess[] };

/**
 * Upstream's one-line refusal text, which names the occupants after the reason. A refused
 * release carries them in `processes` instead (fork:slot-resilience), so only a refusal with
 * no structured field reads them from its text.
 */
function blockerText(blocker: ReleaseBlocker | null): string | null {
  if (!blocker) return null;
  const named = blocker.processes && describeWorktreeOccupants(blocker.processes);
  return named ? `${blocker.reason}: ${named}` : blocker.reason;
}

/** A process found occupying a slot, as a refused release reports it. */
export interface WorktreeBlockingProcess {
  pid: number;
  command: string;
}

export type WorktreeRecoverResult =
  | { outcome: "recovered"; removedLock: string | null }
  /** `blocking` is the exact path that refused it: the first work entry, or the slot's `index.lock`. */
  | { outcome: "refused"; reason: string; blocking?: NonNullable<WorktreeRecoveryRefusalView["blocking"]> }
  | { outcome: "outcomeUnknown"; reason: string };

export type WorktreeRepairResult =
  | Extract<WorktreeRecoverResult, { outcome: "recovered" }>
  /**
   * `repair` says how far Git's fixes got before this ended, which no slot version can show,
   * because they change the registration and not the row: `attempted` when one ran and the
   * registration was not proven healthy after it, `proven` when it was.
   */
  | (Extract<WorktreeRecoverResult, { outcome: "refused" | "outcomeUnknown" }> & { repair?: "attempted" | "proven" })
  /** The registration is repaired, and the slot stays quarantined for the work it holds. */
  | { outcome: "heldWork"; reason: string };

export interface RepairInput {
  slotId: string;
  expectedVersion?: number;
  /** Register an unregistered folder again. Only an operator's Repair passes it (S17). */
  reregister?: boolean;
  /** The commit a re-registration's preview named; a different one now is refused. */
  expectedCommit?: string;
}

export type WorktreeForgetResult =
  | { outcome: "forgotten" }
  | { outcome: "refused"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

/** What Forget would act on, read fresh. Occupancy is here because a missing folder has its own read. */
export interface SlotForgetFacts {
  cause: string | null;
  /** Whether anything stands at the slot's path, and whether that is a real directory. */
  present: boolean;
  directory: boolean;
  /** The Git registrations that name the path, and whether a lock is on any of them. */
  registrations: number;
  locked: boolean;
  occupancy: WorktreeOccupancy;
}

/** What an operation came to, as its history entry says it. */
export type WorktreeOperationSettled =
  | { outcome: "done"; reason: null }
  | { outcome: Exclude<WorktreeOperationOutcome, "done">; reason: string };

export type NativeLeaseLookup =
  | { state: "active" | "released"; lease: NativeWorktreeLease }
  | { state: "missing" }
  | { state: "mismatch"; reason: string };

/**
 * How long a caller about to judge a slot waits for its current lock holders (`slotsSettled`). A
 * maintenance pass holds each slot only briefly; a holder still there after this is a real one.
 */
export const SLOT_SETTLE_MS = 10_000;

/** The operation holding a slot lock, as the slot card names it. */
type SlotLockHolder =
  | "lease acquisition"
  | "Warm"
  | "Return"
  | "Recover"
  | "Destroy"
  | "Repair"
  | "Forget"
  | "Rebuild layer"
  | "reconciliation";

export interface NativeSlotStatus {
  slot: WorktreeSlotRow;
  /**
   * What held this slot when inventory looked, or null. A busy slot's Git is not read: its
   * Git facts are null and `observedHead` is the last durable HEAD.
   */
  busy: string | null;
  nativePath: boolean;
  registered: boolean | null;
  repositoryMatches: boolean | null;
  observedHead: string | null;
  dirty: boolean | null;
  /** HEAD names a commit rather than a branch, or null when Git could not be read. */
  headDetached: boolean | null;
  occupancy: WorktreeOccupancy;
  ownerReferenced: boolean | null;
  mergedIntoDefault: boolean | null;
  /** The last automatic-recovery refusal of the quarantine this slot is in now, or null. */
  recoveryRefusal: WorktreeRecoveryRefusalView | null;
  /** On a quarantined slot, why Forget is its way out, or null when it is not. */
  forgetCause: string | null;
  /**
   * Proven only for an exact native path in a pool whose identity and marker hold, when a
   * `git worktree list` that answered does not name it. See `observeSlotOrphan`. Null is
   * "not proven", never "fine".
   */
  orphaned: SlotOrphanEvidence | null;
}

export interface NativePoolStatus {
  pool: WorktreePoolRow;
  policy: WorktreePolicy;
  identityValid: boolean;
  markerValid: boolean;
  observedDefaultSha: string | null;
  /**
   * The pool claim's fingerprint at `observedDefaultSha`, which is the last FETCHED default
   * ref: reading it never fetches. Null when the pool has no claim, its claim lists no
   * fingerprint paths, no default ref is known, or the tree could not be read. A slot whose
   * recorded fingerprint differs from this one is stale against the default branch.
   */
  defaultFingerprint: string | null;
  slots: NativeSlotStatus[];
}

interface TerminalTaskRemoval {
  slotId: string;
  expectedVersion: number;
  leaseId: string;
  ownerKey: string;
  handoff: TerminalTaskHandoff;
}

interface RemoveSlotOptions {
  slotId: string;
  expectedVersion?: number;
  allowDirty: boolean;
  allowUnmerged: boolean;
  /** Delete a slot Git no longer recognizes, whose files nothing can verify. */
  allowUnverifiable?: boolean;
  /** Preview-first Destroy alone may discard a positively unreferenced quarantine lease. */
  allowStaleLease?: boolean;
  /**
   * Skip observing the remote default for the merge proof. Only a rebuild asks: like a return,
   * it discards whatever the slot's HEAD holds, so an unreachable remote must not keep it.
   */
  skipMergeProof?: boolean;
  /**
   * Refuse while a volume is mounted at or below the slot, or the mount table cannot be read:
   * removal crosses mount points. Unattended removals ask (a rebuild, and a task slot's under
   * Lease-owned slot state); an operator's Destroy, chosen from its preview, does not.
   */
  refuseMounts?: boolean;
}

export type WorktreeRemoveResult =
  | { outcome: "removed" }
  | { outcome: "alreadyRemoved" }
  | { outcome: "refused"; reason: string }
  | { outcome: "conflict"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

export interface NativeMaintenanceCandidate {
  poolId: string;
  slotId: string;
  slotVersion: number;
  path: string;
  rightSize: boolean;
  safe: boolean;
  reason: string | null;
}

interface SetupResult {
  ok: boolean;
  reason: string | null;
  outcomeUnknown: boolean;
}

interface ContaminationFinding {
  fingerprint: string;
  reason: string;
  summary: string;
}

interface SweepPolicy {
  mode: "report-only" | "enforce";
  preservePaths: readonly string[];
}

export interface WorktreeManagerDeps {
  storageUnitSink?: StorageUnitSink;
  git: WorktreeGit;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  resolvePolicy: (commonDirectory: string) => WorktreePolicy;
  ownerReferenced: (reference: WorktreeOwnerReference) => Promise<boolean>;
  /** Reconciliation's read of a pool root's marker, which tells "absent" from "unreadable". */
  observeMarker: (poolPath: string) => Promise<WorktreePoolMarkerReading>;
  /**
   * `env` is the scrubbed check base with the pool's claim variables on top. The manager
   * builds it and releases its disposable home afterwards.
   */
  runSetup: (argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<SetupResult>;
  /** The scrubbed check base plus these names' values. */
  claimEnvironment: (names: readonly string[]) => Promise<ClaimEnvironment>;
  runClaimStep: (request: ClaimStepRequest) => Promise<ClaimStepResult>;
  /** The blobs recorded at a commit, read from objects, for the claim fingerprint. */
  treeBlobs: (cwd: string, sha: string) => Promise<GitResult<TreeBlob[]>>;
  /** Deletes a slot's folder for Forget. Never follows a symlink, in the tree or at its path. */
  removeTree: (path: string) => Promise<void>;
  publishChanged: () => void;
  now: () => number;
  randomId: () => string;
  poolsDirectory: string;
  /** How long a manual grant acquired in the background waits for its poller. */
  manualPickupWindowMs: number;
  /** Every pid holding one file open, or null when that could not be read. Recover asks it of `index.lock`. */
  fileHolders: FileHolders;
  /** The wait before an owner lookup that threw is tried once more. */
  pause: (ms: number) => Promise<void>;
  /**
   * The pinned shipped Go files a check slot's contamination scan exempts. The built-in list
   * unless a test pins its own fixture bytes.
   */
  shippedDependencyGo?: readonly ShippedNodePackageGo[];
  inspectCheckInputs?: typeof inspectPooledCheckInputs;
  sweepObservation?: Parameters<typeof sweepIgnored>[1];
  /**
   * Whether another owner, the guarded return of a managed end obligation, must finish this
   * lease's interrupted return. Reconciliation leaves such a slot alone.
   */
  managedReturnPending: (db: DatabaseSync, leaseId: string) => boolean;
  /**
   * Every mount point on the system, which an unattended rebuild checks before it removes a
   * slot. Defaults to the system mount table; a test can model a volume mounted in a slot.
   */
  mountPoints?: () => Promise<string[]>;
}

const DEFAULT_DEPS: WorktreeManagerDeps = {
  managedReturnPending: managedReturnAuthorizedForLease,
  git: new NativeWorktreeGit(),
  occupancy: inspectWorktreeOccupancy,
  resolvePolicy: resolveWorktreePolicy,
  // Focused callers may have no domain tables. Production injects the durable task/check
  // resolver so reconciliation never treats this permissive test seam as authority.
  ownerReferenced: async () => false,
  observeMarker: observeWorktreePoolMarker,
  runSetup: async (argv, cwd, env) => {
    const result = await run(argv[0]!, argv.slice(1), {
      cwd,
      env,
      timeoutMs: 120_000,
      maxBuffer: 64 * 1024,
    });
    const unanswered = unansweredOutcome(result);
    return result.code === 0 && !result.outcomeUnknown && !result.overflowed
      ? { ok: true, reason: null, outcomeUnknown: false }
      : {
          ok: false,
          reason: (unanswered ? `setup ${unanswered}` : result.stderr.trim()) ||
            (result.outcomeUnknown ? "setup outcome could not be proven" : `setup exited ${result.code}`),
          outcomeUnknown: result.outcomeUnknown,
        };
  },
  claimEnvironment,
  runClaimStep,
  treeBlobs: readTreeBlobs,
  // Never `fs.rm` for a slot's folder: under Electron it cannot delete a checkout's
  // `default_app.asar` (see `util/remove-tree.ts`).
  removeTree: (path) => removeTree(path),
  publishChanged: () => {},
  now: Date.now,
  randomId: randomUUID,
  poolsDirectory: WORKTREE_POOLS_DIR,
  manualPickupWindowMs: MANUAL_PICKUP_WINDOW_MS,
  fileHolders: defaultFileHolders,
  pause: pauseFor,
};

/** How a claim runs beyond its slot and commit. */
interface ClaimOptions {
  /** The state the slot holds while the claim writes: provisioning in an acquire, leased in a Warm. */
  slotState?: WorktreeClaimSlotState;
  /**
   * Told what the claim is doing and every step's redacted output, for a view that follows it
   * live. A promise it returns is backpressure on the running step's output.
   */
  output?: (text: string) => void | Promise<void>;
  /** Who the claim's history rows name: the lease's owner unless the operator ran it. */
  actor?: WorktreeHistoryActor;
  /** The pool's sweep preservation paths, when the sweep is on: the claim records its install roots under them. */
  preservePaths?: readonly string[];
  /** From `installPresent`: required, so no call site can fall back to the fingerprint alone. */
  installPresent: boolean;
}

type Say = (text: string) => void | Promise<void>;

/**
 * Tell a live view something, handing back any backpressure it asks for. A listener that
 * throws must never fail the claim it watches.
 */
function sayTo(output: Say | undefined): Say | null {
  if (!output) return null;
  return (text) => {
    try {
      return output(text);
    } catch (error) {
      console.warn(`[worktrees] claim output listener failed: ${bounded(String(error))}`);
      return undefined;
    }
  };
}

type ClaimRun =
  | { kind: "skipped" }
  | { kind: "succeeded" }
  | { kind: "failed"; warning: WorktreeClaimWarning }
  /** The daemon is stopping: nothing is recorded past the write-ahead and nothing is granted. */
  | { kind: "shutdown" }
  /** The write-ahead or its settlement could not be recorded. */
  | { kind: "unrecorded"; reason: string };

/** A claim's history row: its outcome and, when it failed, the step, never the step's output. */
function claimTiming(run: ClaimRun): Pick<WorktreeTimingEntry & { kind: "claim" }, "outcome" | "reason" | "detail"> {
  switch (run.kind) {
    case "failed":
      return {
        outcome: run.kind,
        reason: `step ${run.warning.step} of ${run.warning.stepCount} ${run.warning.reason}`,
        detail: renderClaimArgv(run.warning.argv),
      };
    case "unrecorded":
      return { outcome: run.kind, reason: run.reason, detail: null };
    default:
      return { outcome: run.kind, reason: null, detail: null };
  }
}

/** What `claimDisposableTree` did. */
export type DisposableClaimResult =
  /** The repository has no claim. The tree is used as it is. */
  | { kind: "none" }
  | { kind: "succeeded" }
  /** A step failed, timed out or was stopped. The tree is proven, but its dependencies are not. */
  | { kind: "failed"; warning: WorktreeClaimWarning; fingerprintPaths: string[] }
  /** The tree cannot be used: the daemon is stopping, or the final proof failed. */
  | { kind: "unproven"; reason: string };

/** The physical Git common directory of a repository, from Git itself, or why it could not be read. */
async function gitCommonDirectory(
  repositoryPath: string,
): Promise<{ ok: true; value: string } | { ok: false; reason: string }> {
  const result = await run(
    "git",
    ["-C", repositoryPath, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { timeoutMs: 15_000 },
  );
  const reported = result.stdout.trim();
  if (result.code !== 0 || result.outcomeUnknown || !reported) {
    return {
      ok: false,
      reason: bounded(describeCommandFailure("git rev-parse --git-common-dir", result)),
    };
  }
  try {
    return { ok: true, value: await realpath(reported) };
  } catch (error) {
    return { ok: false, reason: `the common directory ${reported} could not be resolved: ${bounded(String(error))}` };
  }
}

/**
 * Null when a disposable check tree is at exactly `sha`, detached, and clean with untracked
 * files counted, as a slot must be before its grant. Otherwise why not.
 */
async function proveDisposableTree(path: string, sha: string): Promise<string | null> {
  const [head, status, branch] = await Promise.all([
    run("git", ["-C", path, "rev-parse", "HEAD"], { timeoutMs: 15_000 }),
    run("git", ["-C", path, "status", "--porcelain=v1", "--untracked-files=all"], { timeoutMs: 15_000 }),
    run("git", ["-C", path, "symbolic-ref", "--quiet", "HEAD"], { timeoutMs: 15_000 }),
  ]);
  if (head.code !== 0 || head.outcomeUnknown || status.code !== 0 || status.outcomeUnknown || branch.outcomeUnknown) {
    return "the check worktree's state could not be read";
  }
  if (head.stdout.trim() !== sha) return "the check worktree is no longer at its exact commit";
  if (status.stdout.trim() !== "") return "the check worktree failed its cleanliness verification";
  if (branch.code === 0) return "the check worktree has a branch attached";
  return null;
}

/**
 * Make a claim's controller follow its caller's signal, and return the unsubscribe. A signal
 * that is already aborted aborts the claim at once, so a stop requested before the claim
 * registered still lands: its first step sees it and never starts.
 */
function followSignal(signal: AbortSignal | undefined, control: AbortController): () => void {
  if (!signal) return () => {};
  const abort = (): void => control.abort("stopped");
  if (signal.aborted) {
    abort();
    return () => {};
  }
  signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

/**
 * Tell a caller its claim is about to run. A hook that throws must not fail a claim, or leave a
 * slot reserved behind it, so its error is logged and dropped.
 */
function notifyClaimStart(onClaimStart: (() => void) | undefined): void {
  try {
    onClaimStart?.();
  } catch (error) {
    console.warn(`[worktrees] claim start hook failed: ${bounded(String(error))}`);
  }
}

const SLOT_OBSERVATION_CONCURRENCY = 8;

/**
 * How long an observation quarantine keeps its own automatic recovery before Lease-owned slot
 * state rebuilds it instead. An observation said nothing about the slot, so a later pass that
 * proves it idle usually recovers it; one still quarantined this long is not going to be.
 */
export const OBSERVATION_REBUILD_AFTER_MS = 30 * 60_000;

/**
 * Why a slot is to be rebuilt under Lease-owned slot state, or null when it is not maintenance's
 * to rebuild. The rebuildable-slot rule, in the parts the row can state:
 *
 * - only a quarantined slot, whatever its category, including a legacy uncategorized one;
 * - never one whose last lease, active or released, was a task: the task's completion archive
 *   is captured first, and `TaskManager.destroyTerminalQuarantines` alone removes those;
 * - an observation quarantine only once it has had `OBSERVATION_REBUILD_AFTER_MS` to recover.
 *
 * The rest of the rule is proved by the removal itself, under the slot lock: an active lease
 * must be one no domain owner references any longer (the stale lease Destroy may clear), and
 * process occupancy must be known and empty. A slot that fails either waits for a later pass.
 */
export function rebuildFinding(slot: WorktreeSlotRow, now: number, taskOwnerGone = false): string | null {
  if (slot.state !== "quarantined") return null;
  // A task's slot waits for its archive, and a manual lease for its operator (`rebuildOutlook`).
  if (rebuildOutlook(slot, taskOwnerGone) !== "rebuild") return null;
  if (slot.quarantineCategory === "observation" && slot.quarantinedAt !== null &&
      now - slot.quarantinedAt < OBSERVATION_REBUILD_AFTER_MS) return null;
  const kind = slot.quarantineCategory === null ? "an uncategorized legacy" : `a ${bounded(slot.quarantineCategory)}`;
  return bounded(`${kind} quarantine: ${slot.quarantineReason ?? "no reason was recorded"}`);
}

/** Maps with at most `limit` callbacks in flight, keeping the input order in the output. */
async function mapBounded<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = Array.from({ length: items.length });
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      output[index] = await map(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return output;
}

function bounded(value: string): string {
  return Buffer.from(value, "utf8").subarray(0, MAX_ERROR_BYTES).toString("utf8");
}

/** A log line that stays one line, whatever Git's stderr inside it spans. */
function oneLine(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function validOwner(owner: WorktreeOwner): boolean {
  return (
    isWorktreeOwnerKind(owner.kind) &&
    owner.key.length > 0 &&
    Buffer.byteLength(owner.key, "utf8") <= MAX_OWNER_BYTES
  );
}

/** Whether the automatic pass may judge this quarantined slot at all. */
function automaticRecoveryCandidate(slot: Pick<WorktreeSlotRow, "quarantineReason" | "lastError">): boolean {
  if (registrationOrIdentityQuarantine(slot.quarantineReason)) return false;
  return lockCausedQuarantine(slot.lastError) || clearableQuarantineReason(slot.quarantineReason);
}

/** Whether maintenance's automatic Repair or Recover selects this quarantined slot. */
function automaticRepairOrRecoverCandidate(slot: Pick<WorktreeSlotRow, "quarantineReason" | "lastError">): boolean {
  return registrationRepairQuarantine(slot.quarantineReason) || automaticRecoveryCandidate(slot);
}

/**
 * Whether the daemon may bring this quarantined slot back by itself: reconciliation's recovery of
 * a recoverable category (`quarantineAutoRecoverable`), or maintenance's automatic Repair or
 * Recover (`automaticRepairOrRecoverCandidate`, the rule `recoverQuarantines` selects by). Fork
 * (slot resilience): upstream's terminal-task cleanup (`TaskManager.destroyTerminalQuarantines`)
 * skips exactly these, so an always-on retention nudge never deletes a slot, its local work and
 * its warm install, that the next pass would have restored.
 */
export function automaticallyRestorableQuarantine(slot: Pick<WorktreeSlotRow,
  "path" | "quarantineReason" | "lastError" | "quarantineCategory" | "activeLeaseId" | "activeOwnerKind" | "activeOwnerKey">): boolean {
  // Reconciliation also recovers a retired Go-scan quarantine while the sweep enforces.
  return quarantineAutoRecoverable(slot, ignoredSweepMode() === "enforce") || automaticRepairOrRecoverCandidate(slot);
}

/** Why a reset-rule answer refuses a reset that may not discard work, or null when it does not. */
function resetWorkRefusal(
  work: WorktreeResetWork,
): { reason: string; blocking?: NonNullable<WorktreeRecoveryRefusalView["blocking"]> } | null {
  if (work.status === "clean") return null;
  if (work.status === "unknown") return { reason: `the slot's work could not be read: ${work.reason}` };
  const first = work.entries[0]!;
  return {
    reason: `the slot holds work Recover would discard: ${describeWorktreeResetWork(first)}`,
    blocking: { kind: first.kind, path: first.path },
  };
}

/** Every registration that names this path. Git can hold more than one. */
function registrationsFor(
  registrations: readonly WorktreeRegistration[],
  path: string,
): WorktreeRegistration[] {
  return registrations.filter((registration) => registration.path === path);
}

export { ORPHANED_SLOT_REASON };

const ORPHAN_NOT_PHYSICAL = "orphaned slot path is not its exact physical directory";

export async function pathAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
  }
}

/**
 * `exactSlotPath` compares strings, and every filesystem call resolves each component of the
 * path it is given. A symbolic link anywhere along it would aim a recursive delete outside the
 * pool, so the path must be a real directory that resolves to exactly itself (the same bar
 * `validateResetTarget` holds a reset to).
 */
async function physicalDirectory(path: string): Promise<boolean> {
  try {
    const [stat, physical] = await Promise.all([lstat(path), realpath(path)]);
    return stat.isDirectory() && !stat.isSymbolicLink() && physical === resolve(path);
  } catch {
    return false;
  }
}

function registrationFor(
  registrations: readonly WorktreeRegistration[],
  path: string,
): WorktreeRegistration | null {
  return registrationsFor(registrations, path)[0] ?? null;
}

function referenceFrom(
  slotId: string,
  leaseId: string | null,
  ownerKind: string | null,
  ownerKey: string | null,
): WorktreeOwnerReference | null | "invalid" {
  const fields = [leaseId, ownerKind, ownerKey];
  if (fields.every((field) => field === null)) return null;
  if (fields.some((field) => field === null)) return "invalid";
  const owner = { kind: ownerKind! as WorktreeOwnerKind, key: ownerKey! };
  if (!leaseId || !validOwner(owner)) return "invalid";
  return {
    slotId,
    leaseId,
    owner,
  };
}

function lastReference(slot: WorktreeSlotRow): WorktreeOwnerReference | null | "invalid" {
  return referenceFrom(
    slot.id,
    slot.lastReleasedLeaseId,
    slot.lastReleasedOwnerKind,
    slot.lastReleasedOwnerKey,
  );
}

function activeReference(slot: WorktreeSlotRow): WorktreeOwnerReference | null | "invalid" {
  return referenceFrom(
    slot.id,
    slot.activeLeaseId,
    slot.activeOwnerKind,
    slot.activeOwnerKey,
  );
}

function exactSlotPath(
  pool: WorktreePoolRow,
  identity: WorktreeRepositoryIdentity,
  slot: WorktreeSlotRow,
): boolean {
  return (
    identity.gitCommonDirectory === pool.gitCommonDirectory &&
    identity.poolPath === pool.poolPath &&
    pathContains(pool.poolPath, slot.path) &&
    slot.path === join(pool.poolPath, String(slot.ordinal), identity.repositoryName)
  );
}

/** Why `path` is not exactly the real directory it spells, or null when it is. */
async function physicalDirectoryProblem(path: string): Promise<string | null> {
  try {
    const [stat, physical] = await Promise.all([lstat(path), realpath(path)]);
    return !stat.isDirectory() || stat.isSymbolicLink() || physical !== resolve(path)
      ? "slot path is not an exact physical directory"
      : null;
  } catch (error) {
    return `slot path could not be physically verified: ${bounded(String(error))}`;
  }
}

/**
 * What decides whether a slot is idle: every fact the rule reads, however it was gathered.
 * Acquisition gathers them fresh under its screening; the inventory reads them from its last
 * observation. Both hand them to `idleSlotRefusal`, so the rule has one owner.
 */
export interface IdleSlotFacts {
  state: string;
  /** The slot's path is exactly the one its pool owns. */
  exactPath: boolean;
  activeIdentity: "none" | "present" | "invalid";
  /** The last-released owner: none, an incomplete identity, still referencing it, gone, or unreadable. */
  lastOwner: "none" | "invalid" | "referenced" | "absent" | "unknown";
  /** Why the last owner could not be read, when `lastOwner` is unknown. */
  lastOwnerError?: string | null;
  occupancy: WorktreeOccupancy | undefined;
  /** A Git registration that is not bare, locked or prunable. */
  registrationSafe: boolean;
  /**
   * The slot's Git state. Left out to check only the rules before it, so a caller can skip a
   * Git read for a slot an earlier rule already refuses: null then still needs these checks.
   */
  inspection?: { ok: true; pathMatches: boolean; dirty: boolean } | { ok: false; reason: string };
}

/**
 * Why a slot is not idle, and what acquisition does about it (`disposition`): a proven fault
 * is quarantined; a read that failed (`unknown`) leaves the slot as it is and records the
 * failure on it; a slot that is simply not available, is occupied, or whose last owner still
 * references it is passed over (`skip`).
 */
export interface IdleSlotRefusal {
  kind: "notAvailable" | "notIdle";
  reason: string;
  detail: string | null;
  disposition: "quarantine" | "unknown" | "skip";
}

/**
 * The one definition of an idle slot, which acquisition, Warm's own check when a slot's turn
 * comes, the Warm preview and the slot card's Warm action all share.
 * Null when every rule passes (and, with `inspection` left out, every rule before it).
 */
export function idleSlotRefusal(facts: IdleSlotFacts): IdleSlotRefusal | null {
  const refuse = (reason: string, detail: string | null = null): IdleSlotRefusal =>
    ({ kind: "notIdle", reason, detail, disposition: "quarantine" });
  const unknown = (reason: string, detail: string | null = null): IdleSlotRefusal =>
    ({ kind: "notIdle", reason, detail, disposition: "unknown" });
  if (facts.state !== "available") {
    return { kind: "notAvailable", reason: `the slot is ${facts.state}`, detail: null, disposition: "skip" };
  }
  if (!facts.exactPath) return refuse(REGISTRATION_OR_IDENTITY.inexactPath);
  if (facts.activeIdentity === "invalid") return refuse(REGISTRATION_OR_IDENTITY.incompleteAvailableIdentity);
  if (facts.activeIdentity === "present") return refuse(REGISTRATION_OR_IDENTITY.availableIdentity);
  if (facts.lastOwner === "invalid") return refuse(REGISTRATION_OR_IDENTITY.incompleteLastIdentity);
  if (facts.lastOwner === "referenced") {
    // The recoverable release/domain-row crash window. The slot stays available but is not
    // idle until the exact owner clears its durable row.
    return { kind: "notIdle", reason: "its last owner still references it", detail: null, disposition: "skip" };
  }
  if (facts.lastOwner === "unknown") return unknown(OBSERVATION_FAILURE.lastOwner, facts.lastOwnerError ?? null);
  if (!facts.occupancy || facts.occupancy.status === "unknown") {
    return unknown(OBSERVATION_FAILURE.occupancy, facts.occupancy?.status === "unknown" ? facts.occupancy.reason : null);
  }
  if (facts.occupancy.occupants.length > 0) {
    return refuse("an available slot has process occupancy");
  }
  if (!facts.registrationSafe) return refuse(REGISTRATION_OR_IDENTITY.noSafeRegistration);
  if (!facts.inspection) return null;
  if (!facts.inspection.ok) return unknown(OBSERVATION_FAILURE.git, facts.inspection.reason);
  if (!facts.inspection.pathMatches) return refuse(REGISTRATION_OR_IDENTITY.commonDirectory);
  if (facts.inspection.dirty) return refuse("available slot has dirty or untracked work");
  return null;
}

/** What `screenIdleSlots` found. `head` is the commit an idle slot was observed at. */
type IdleScreening =
  | {
      ok: true;
      idle: Array<{ slot: WorktreeSlotRow; head: string; headDetached: boolean }>;
      refused: Map<string, IdleSlotRefusal>;
      /** Why a slot could not be screened this pass, when one could not: acquisition defers on it. */
      unknown: string | null;
    }
  | { ok: false; reason: string };

/** Why a screening did not find this slot idle. */
function notIdleReason(screened: IdleScreening, slotId: string): string {
  if (!screened.ok) return screened.reason;
  const refusal = screened.refused.get(slotId);
  return refusal?.disposition === "quarantine"
    ? `the slot was quarantined: ${refusal.reason}`
    : `the slot is not idle: ${refusal?.reason ?? "it could not be proven idle"}`;
}

function identityFact(reference: WorktreeOwnerReference | null | "invalid"): IdleSlotFacts["activeIdentity"] {
  return reference === null ? "none" : reference === "invalid" ? "invalid" : "present";
}

/**
 * `idleSlotRefusal` over an inventory observation rather than a fresh screening. What the
 * observation could not read counts against the slot, as it would at acquisition.
 */
export function observedIdleRefusal(status: NativeSlotStatus): IdleSlotRefusal | null {
  const prior = lastReference(status.slot);
  return idleSlotRefusal({
    state: status.slot.state,
    exactPath: status.nativePath,
    activeIdentity: identityFact(activeReference(status.slot)),
    lastOwner: prior === null
      ? "none"
      : prior === "invalid"
        ? "invalid"
        : status.ownerReferenced === true
          ? "referenced"
          : status.ownerReferenced === false
            ? "absent"
            : "unknown",
    occupancy: status.occupancy,
    registrationSafe: status.registered === true,
    inspection: status.observedHead === null || status.dirty === null || status.repositoryMatches === null
      ? { ok: false, reason: "the slot's Git state could not be read" }
      : { ok: true, pathMatches: status.repositoryMatches, dirty: status.dirty },
  });
}

const ATTACHED_REFUSAL = "the slot is attached to a branch, which only a reset can undo";

/**
 * Why `leaseAsIs` or `leaseForResume` would refuse this slot, read from an inventory
 * observation: acquisition's idle rule, and then the detached HEAD those leases require because
 * they never reset. Null when the slot would be leased, as far as the observation can tell. A
 * HEAD that could not be read counts against the slot, as it would at the lease.
 */
export function observedAsIsRefusal(status: NativeSlotStatus): string | null {
  const idle = observedIdleRefusal(status);
  if (idle) return idle.reason;
  return status.headDetached === true ? null : status.headDetached === false ? ATTACHED_REFUSAL : "the slot's HEAD could not be read";
}

/** Native worktree sweep interval, or null when MISSION_WORKTREE_SWEEP_MS disables it. */
export function worktreeSweepIntervalMs(raw = envVar("WORKTREE_SWEEP_MS")): number | null {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SWEEP_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_SWEEP_MS;
  if (value <= 0) return null;
  return Math.min(Math.max(value, MIN_SWEEP_MS), MAX_SWEEP_MS);
}

/** What a lease under Lease-owned slot state carries from before setup to after the claim. */
interface PreparedLeaseLayer {
  ok: true;
  /** The recorded layer after the heal; null when it was unknown or was just removed. */
  previous: string[] | null;
  /** The slot's ignored entries just before setup and the claim ran. */
  before: string[];
  /** The env files this lease's copy actually wrote; never recorded as layer. */
  envCopies: string[];
}

/**
 * Whether the slot still holds what its last claim installed, so a matching fingerprint may
 * skip the claim. Without Lease-owned slot state (`layer` null) nothing deletes the install
 * between leases. Under it the prepared layer is the install's proof: an unknown layer was
 * deleted with the lease output, so the claim runs again whatever the fingerprint says.
 */
function installPresent(layer: PreparedLeaseLayer | null): boolean {
  return layer === null || layer.previous !== null;
}

/**
 * The daemon's single allocator authority for native pooled worktrees. Database state changes
 * are short and synchronous. Pool reservation locks cover only candidate CAS/allocation, while
 * per-slot locks and durable intent states isolate Git/process work to the exact slot.
 * New Git registrations serialize per repository because their metadata directory is shared.
 */
export class WorktreeManager {
  reportCheckoutChange(path: string, reason: StorageReason) {
    storageUnitTouched(path, reason, this.deps.storageUnitSink);
  }

  async removeOrphanedTaskCheckout(
    ref: TaskRepoRef, slotPath: string, expectedDigest: string | undefined,
    occupied: (path: string) => Promise<string | null>, guard: OrphanRemovalGuard,
  ) {
    const result = await removeOrphanedTaskCheckout(ref, slotPath, expectedDigest, occupied, guard);
    if (result === "removed") this.reportCheckoutChange(slotPath, "removed");
    return result;
  }

  readonly store: WorktreeStore;
  private readonly deps: WorktreeManagerDeps;
  private readonly db: DatabaseSync;
  private readonly queues = new Map<string, Promise<void>>();
  /** What holds each slot lock right now, by slot id. Inventory names it instead of reading Git. */
  private readonly slotHolders = new Map<string, { holder: SlotLockHolder }>();
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private maintenance: Promise<void> | null = null;
  private reclaimDomainLeases: () => Promise<void> = async () => {};
  private afterMaintenance: () => void | Promise<void> = () => {};
  private sweepOrphans: () => Promise<unknown> = async () => {};
  private startupSweep: Promise<void> | null = null;
  /** Grants protected until their task/check row durably records the random lease ID. */
  private readonly pendingDomainLeases = new Set<string>();
  /** Per slot, the env files its current lease's copy wrote, for that lease's return. */
  private readonly leaseEnvCopies = new Map<string, string[]>();
  /** Dependency claims running right now. Maintenance skips their slots; shutdown stops them. */
  readonly claims = new ClaimRegistry();
  /**
   * The last default-branch fingerprint per pool, keyed by the sha and claim it was taken
   * for. A default ref moves only on a fetch, so every observation in between reuses one
   * `ls-tree` instead of reading the whole tree again.
   */
  private readonly defaultFingerprints = new Map<string, { key: string; fingerprint: string | null }>();
  /** Retry suppression is daemon-local; the actual quarantines remain in the store. */
  private readonly recentContamination = new Map<string, {
    slotId: string; ordinal: number; path: string; version: number; expiresAt: number;
  }>();
  private readonly changeBatch = new AsyncLocalStorage<{ pending: boolean }>();
  /**
   * The `warm` owners whose operation is running in this daemon right now. In memory by
   * design: no maintenance operation survives a restart, so startup reconciliation, which runs
   * before anything can add to this, finds every `warm` owner definitely unreferenced.
   */
  private readonly liveWarmOwners = new Set<string>();
  /** Repair staging a re-registration in flight owns. Reconciliation finishes every other one. */
  private readonly liveRepairStaging = new Set<string>();
  /**
   * The last automatic-recovery refusal per slot, with the slot version it refused. Any change
   * to the slot moves its version, so a refusal is shown only for the quarantine it judged. In
   * memory: the next maintenance pass, which runs at startup, records it again.
   */
  private readonly recoveryRefusals = new Map<string, { version: number; refusal: WorktreeRecoveryRefusalView }>();
  /** Each slot's last unknown automatic outcome, so a pass repeating it writes no second entry. */
  private readonly recoveryFailures = new Map<string, string>();
  /**
   * Replacement slots being provisioned in the background after a rebuild, one per pool. Kept
   * so a second rebuild in the same pool does not start a second one, and so `stop` waits.
   */
  private readonly replacements = new Map<string, Promise<void>>();

  /**
   * Manual acquires running in the background because their pool has a claim. `make session`
   * polls them through the manual request route.
   */
  readonly manualRequests: ManualAcquireRequests;

  constructor(db: DatabaseSync = openDb(), deps: Partial<WorktreeManagerDeps> = {}) {
    this.db = db;
    this.store = new WorktreeStore(db);
    this.deps = { ...DEFAULT_DEPS, ...deps };
    this.manualRequests = new ManualAcquireRequests(this, {
      now: () => this.deps.now(),
      pickupWindowMs: this.deps.manualPickupWindowMs,
    });
  }

  /**
   * The dependency claim a lease of this repository would run, or null when its pool has none,
   * is disabled, or its policy cannot be read. The manual route asks before it acquires: a pool
   * with a claim is acquired in the background, and one without is answered synchronously.
   */
  poolClaim(repositoryPath: string): WorktreeClaim | null {
    const identity = this.identity(repositoryPath);
    if (!identity) return null;
    try {
      const policy = this.deps.resolvePolicy(identity.gitCommonDirectory);
      return policy.enabled ? policy.claim ?? null : null;
    } catch {
      return null;
    }
  }

  /** Plan the retention archive against the same default commit and roots as release. */
  async retentionReturnTarget(repositoryPath: string, lease?: { leaseId: string; path: string }): Promise<NativeReturnTarget | null> {
    const identity = this.identity(repositoryPath);
    if (!identity) throw new Error("Could not identify retention repository");
    // Lease-owned slot state exempts nothing: every untracked path is archived before the
    // reset's clean removes it, and ignored files are lease output, never archived.
    if (leaseOwnedSlotState()) return null;
    const policy = this.sweepPolicy(identity.gitCommonDirectory);
    const slot = lease ? this.store.slotByLeaseId(lease.leaseId) : null;
    if (slot?.state === "returning" && slot.activeLeaseId === lease?.leaseId && slot.path === lease.path &&
        this.store.poolForSlot(slot.id)?.gitCommonDirectory === identity.gitCommonDirectory) {
      const preservePaths = policy?.mode === "enforce" ? policy.preservePaths
        : this.interruptedOptOutPaths(slot, identity.gitCommonDirectory, policy);
      if (preservePaths === undefined) return null;
      if (!slot.requestedHeadSha || !SHA.test(slot.requestedHeadSha)) throw new Error("Interrupted return has no exact target HEAD");
      return { sha: slot.requestedHeadSha, preservePaths };
    }
    if (policy?.mode !== "enforce") return null;
    const target = await this.deps.git.fetchDefaultSha(identity);
    if (!target.ok) throw new Error(target.reason);
    return { sha: target.value, preservePaths: policy.preservePaths };
  }

  private async acquireLock(key: string): Promise<() => void> {
    const prior = this.queues.get(key) ?? Promise.resolve();
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const tail = prior.catch(() => {}).then(() => hold);
    this.queues.set(key, tail);
    await prior.catch(() => {});
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseHold();
      if (this.queues.get(key) === tail) this.queues.delete(key);
    };
  }

  private async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock(key);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private withPoolReservation<T>(commonDirectory: string, operation: () => Promise<T>): Promise<T> {
    return this.withLock(`pool:${commonDirectory}`, operation);
  }

  private async withSlot<T>(slotId: string, holder: SlotLockHolder, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireSlotLock(slotId, holder);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /** The holder is recorded once the lock is held, never while it is only queued for. */
  private async acquireSlotLock(slotId: string, holder: SlotLockHolder): Promise<() => void> {
    const release = await this.acquireLock(`slot:${slotId}`);
    const hold = { holder };
    this.slotHolders.set(slotId, hold);
    return () => {
      if (this.slotHolders.get(slotId) === hold) this.slotHolders.delete(slotId);
      release();
    };
  }

  /**
   * What makes a slot busy, or null when nothing does: a running dependency claim, or whatever
   * holds its slot lock. A claim is registered before its acquisition takes the lock, so it
   * counts from that moment. Read without taking the lock, which observation never does.
   */
  slotBusy(slotId: string): string | null {
    const claim = this.claims.get(slotId);
    if (claim) {
      return claim.step
        ? `dependency claim, step ${claim.step.step} of ${claim.step.stepCount}`
        : "dependency claim, reading its fingerprint";
    }
    return this.slotHolders.get(slotId)?.holder ?? null;
  }

  /**
   * Wait until every slot lock held or queued right now on these slots is released, for at most
   * `timeoutMs`. Takes no lock, and does not wait on a running claim, which may last for hours.
   * Execute's safety rebuild calls this so a short holder, such as a maintenance pass's
   * reconciliation, does not read as a changed slot.
   */
  async slotsSettled(slotIds: readonly string[], timeoutMs: number): Promise<void> {
    const pending = slotIds
      .filter((slotId) => !this.claims.has(slotId))
      .map((slotId) => this.queues.get(`slot:${slotId}`))
      .filter((tail): tail is Promise<void> => tail !== undefined)
      .map((tail) => tail.catch(() => {}));
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private deliverPublish(publishChanged: () => void = this.deps.publishChanged): void {
    try {
      publishChanged();
    } catch (error) {
      console.warn("[worktrees] change publication failed:", error);
    }
  }

  private publish(): void {
    const batch = this.changeBatch.getStore();
    if (batch) {
      batch.pending = true;
      return;
    }
    this.deliverPublish();
  }

  /** Coalesces every visible mutation in one operator action into one invalidation. */
  async runChangeBatch<T>(
    operation: () => Promise<T>,
    publishOnSuccess = true,
    publishChanged?: () => void,
  ): Promise<T> {
    if (this.changeBatch.getStore()) return operation();
    const batch = { pending: false };
    try {
      const result = await this.changeBatch.run(batch, operation);
      if (publishOnSuccess) batch.pending = true;
      return result;
    } finally {
      if (batch.pending) this.deliverPublish(publishChanged);
    }
  }

  private identity(repositoryPath: string): WorktreeRepositoryIdentity | null {
    return worktreeRepositoryIdentity(repositoryPath, this.deps.poolsDirectory);
  }

  private quarantine(
    slot: WorktreeSlotRow,
    category: WorktreeQuarantineCategory,
    reason: string,
    error: string | null = null,
    resetHead?: string,
  ): boolean {
    try {
      const quarantined = this.store.quarantine(
        slot.id,
        category,
        bounded(reason),
        error ? bounded(error) : null,
        this.deps.now(),
        slot.version,
        // A provisioning reservation was never granted. Drop only that exact reservation
        // in the quarantine CAS; a granted or returning lease still belongs to its owner.
        slot.state === "provisioning" ? slot.activeLeaseId ?? undefined : undefined,
        undefined,
        resetHead,
      );
      if (quarantined) {
        this.publish();
        this.logSlot(slot, "quarantined", reason, error);
        return true;
      }
    } catch (quarantineError) {
      console.error(`[worktrees] could not quarantine slot ${slot.id}:`, quarantineError);
    }
    return false;
  }

  private quarantineGitFailure(slot: WorktreeSlotRow, result: GitResult<unknown>, transition?: string, detail?: string) {
    if (!result.ok && "kind" in result && result.kind === "inventoryFailure") {
      this.quarantine(slot, "observation", result.reason);
    } else if (transition) {
      this.quarantine(slot, "transition", transition, result.ok ? detail : result.reason);
    }
  }

  private sweepPolicy(commonDirectory: string): SweepPolicy | undefined {
    // Lease-owned slot state takes precedence on native slots: their returns and acquisitions
    // take the legacy reset, then delete lease output whole instead of sweeping it.
    if (leaseOwnedSlotState()) return undefined;
    const mode = ignoredSweepMode();
    if (mode === "off") return undefined;
    // Swept setup output is rebuilt: a slot the sweep moved files out of runs setup at its next lease.
    return { mode, preservePaths: this.deps.resolvePolicy(commonDirectory).preservePaths ?? [] };
  }

  private interruptedOptOutPaths(slot: WorktreeSlotRow, commonDirectory: string, policy?: SweepPolicy) {
    return !policy && slot.returnCleanupIgnored !== null
      ? this.deps.resolvePolicy(commonDirectory).preservePaths ?? []
      : undefined;
  }

  private sweepPolicyBlocker(commonDirectory: string, expected: SweepPolicy | undefined,
    offPreservePaths?: readonly string[]): string | null {
    try {
      const sameSweep = JSON.stringify(this.sweepPolicy(commonDirectory)) === JSON.stringify(expected);
      if (sameSweep && (offPreservePaths === undefined ||
          JSON.stringify(this.deps.resolvePolicy(commonDirectory).preservePaths ?? []) === JSON.stringify(offPreservePaths))) {
        return null;
      }
    } catch {
      return "Pool sweep policy could not be verified. Retry after checking the saved settings.";
    }
    return "Pool sweep policy changed during preparation. Retry with the saved settings.";
  }

  private inspectIdleInstall(slot: WorktreeSlotRow, pool: WorktreePoolRow) {
    const policy = this.sweepPolicy(pool.gitCommonDirectory);
    const proof = policy?.mode !== "report-only" && !slot.activeLeaseId && slot.returnedInstallProof;
    return this.deps.git.inspect(slot.path, policy?.preservePaths, proof ? { expected: proof } : undefined);
  }

  private resetOptions(slot: WorktreeSlotRow, targetSha: string, policy?: SweepPolicy, omittedPaths?: readonly string[],
    preserveBeforeClean?: SelectiveReset["preserveBeforeClean"],
    cleanupProgress?: Pick<SelectiveReset, "recordCleanup" | "resumeCleanup" | "beforeResumedCleanup"> & {
      offPreservePaths?: readonly string[];
    }) {
    const { offPreservePaths, ...progress } = cleanupProgress ?? {};
    const preservePaths = policy?.preservePaths ?? offPreservePaths;
    if (preservePaths === undefined) {
      if (slot.depsFingerprint && (slot.depsRequireSelectiveReset || slot.returnedInstallProof)) {
        this.store.invalidateClaim(slot.id, slot.version);
      } else if (slot.depsInstalledRoots !== null && slot.depsFingerprint && slot.currentHeadSha !== targetSha) {
        return { invalidateLegacyClaim: () => this.store.invalidateClaim(slot.id, slot.version) };
      }
      return undefined;
    }
    const preserveBeforeCleanOrHold: SelectiveReset["preserveBeforeClean"] = !policy
      ? async () => ({ ok: false, category: "capacity",
        reason: "Pool sweep is off. Save preservation paths for the previously ignored output before retrying cleanup." })
      : preserveBeforeClean;
    return { ...progress, preservePaths, omittedPaths, preserveBeforeClean: preserveBeforeCleanOrHold,
      installedProof: slot.depsInstalledRoots,
      policyBlocker: () => {
        const pool = this.store.poolForSlot(slot.id);
        return pool ? this.sweepPolicyBlocker(pool.gitCommonDirectory, policy, offPreservePaths)
          : "Pool no longer exists. Retry after checking the slot.";
      },
      invalidateClaim: () => { if (slot.depsFingerprint) this.store.invalidateClaim(slot.id, slot.version); } };
  }

  private sweepSlot(slot: WorktreeSlotRow, pool: WorktreePoolRow, sha: string, policy: SweepPolicy,
    attribution: { lease: string | null; owner: string | null; kind: string | null }, phase: "beforeReset" | "afterReset", beforeMove: () => Promise<string | null>, formerlyIgnored?: string[]) {
    const policyBlocker = () => this.sweepPolicyBlocker(pool.gitCommonDirectory, policy);
    return sweepIgnored({ path: slot.path, pool: pool.poolPath, commonDirectory: pool.gitCommonDirectory, sha, preservePaths: policy.preservePaths,
      beforeReset: phase === "beforeReset", formerlyIgnored, reportOnly: policy.mode === "report-only", installedProof: slot.depsInstalledRoots,
      beforeMove: async (installChanged) => {
        const blocker = await beforeMove() ?? policyBlocker();
        if (!blocker && installChanged && slot.depsFingerprint) this.store.invalidateClaim(slot.id, slot.version);
        // Setup output may be among the moved files. Its next lease rebuilds it.
        if (!blocker) this.store.markSetupStale(slot.id);
        return blocker;
      },
      policyBlocker,
      log: (manifest) => this.logSlot(slot, "ignored_sweep", JSON.stringify(attribution), manifest),
    }, this.deps.sweepObservation);
  }

  private async sweepReturnSlot(slot: WorktreeSlotRow, pool: WorktreePoolRow, sha: string,
    policy: SweepPolicy, reference: WorktreeOwnerReference, phase: "beforeReset" | "afterReset", beforeMove: () => Promise<string | null>) {
    const attribution = { lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind };
    const result = await this.sweepSlot(slot, pool, sha, policy, attribution, phase, beforeMove);
    return this.returnSweepRefusal(slot, result, phase);
  }

  private returnSweepRefusal(slot: WorktreeSlotRow, result: Awaited<ReturnType<typeof sweepIgnored>>,
    phase: "beforeReset" | "beforeClean" | "afterReset") {
    if (result.ok) {
      if ("wouldSweep" in result && phase === "beforeClean") {
        return { outcome: "refused", reason: "Report-only sweep found previously ignored residue. Return deferred before cleanup." } as const;
      }
      // Reset can replace an ignored file or install ignore rules that let clean delete it.
      if ("wouldSweep" in result && result.wouldSweep && phase === "beforeReset") {
        return { outcome: "refused", reason: "Report-only sweep found ignored residue. Return deferred before reset." } as const;
      }
      return null;
    }
    if (result.category === "capacity") return { outcome: "refused", reason: result.reason } as const;
    if (result.category === "state") {
      const decision = this.quarantineContamination(slot, result);
      const reason = decision.status === "duplicate"
        ? decision.reason + " Lease return deferred. " + decision.remediation : decision.reason;
      return { outcome: "outcomeUnknown", reason } as const;
    }
    this.quarantine(slot, "observation", result.reason);
    return { outcome: "outcomeUnknown", reason: result.reason } as const;
  }

  /**
   * Why a reserved slot cannot be used, whether it is settled (quarantined or back to available),
   * and whether it was only report-only residue.
   */
  private checkInputRefusal(reservation: WorktreeSlotRow, leaseId: string,
    inputs: Awaited<ReturnType<typeof sweepIgnored | typeof inspectPooledCheckInputs>>, resetHead?: string,
  ): { reason: string; settled: boolean; residue?: true } | null {
    const cancel = (reason: string) => this.cancelledReservation(reservation, leaseId, reason, resetHead);
    if (!inputs.ok) {
      if (inputs.category === "state") {
        const decision = this.quarantineContamination(reservation, inputs, resetHead);
        if (decision.status === "quarantined") return { reason: decision.reason, settled: true };
        return cancel(decision.status === "duplicate"
          ? decision.reason + " Slot not used. " + decision.remediation : decision.reason);
      }
      if (inputs.category === "capacity") return cancel(inputs.reason);
      return this.quarantine(reservation, "observation", inputs.reason, null, resetHead)
        ? { reason: inputs.reason, settled: true }
        : cancel(inputs.reason + " The slot's quarantine could not be confirmed.");
    }
    if ("wouldSweep" in inputs && inputs.wouldSweep) {
      return { ...cancel("Report-only sweep found ignored residue. Slot not used."), residue: true };
    }
    return null;
  }

  private quarantineContamination(slot: WorktreeSlotRow, finding: ContaminationFinding, resetHead?: string) {
    const { fingerprint, reason, summary } = finding;
    const now = this.deps.now();
    const key = `${slot.poolId}:${fingerprint}`;
    for (const [seen, finding] of this.recentContamination) {
      if (finding.expiresAt <= now) this.recentContamination.delete(seen);
    }
    // This lookup and the quarantine CAS run synchronously in the single allocator, so
    // concurrent check scans cannot both quarantine a slot for the same finding.
    const prior = this.recentContamination.get(key);
    if (!prior) {
      const quarantinedReason = reason + " Slot quarantined. Inspect and preserve the artifacts before recovering or destroying the slot.";
      if (this.quarantine(slot, "state", quarantinedReason, null, resetHead)) {
        this.recentContamination.set(key, {
          slotId: slot.id, ordinal: slot.ordinal, path: slot.path, version: slot.version + 1,
          expiresAt: now + CONTAMINATION_WINDOW_MS,
        });
        return { status: "quarantined", reason: quarantinedReason } as const;
      }
      return { status: "unconfirmed", reason: reason + " The slot's quarantine could not be confirmed." } as const;
    }

    const earlier = this.store.slot(prior.slotId);
    const recovery = earlier?.state === "quarantined" && earlier.version === prior.version
      ? " Inspect that slot as well and use Recover once it is safe."
      : " The earlier quarantine has cleared.";
    return { status: "duplicate",
      reason: `Pool contamination in ${slot.path} matches the finding that quarantined slot ${prior.ordinal} (${prior.path}).`,
      remediation: "Inspect and preserve the artifacts in this checkout, then clear the residue before retrying." + recovery + ` Found ${summary}.`,
    } as const;
  }

  /** Cancel an unused reservation; settled when the slot is confirmed back to available. */
  private cancelledReservation(slot: WorktreeSlotRow, leaseId: string, reason: string, resetHead?: string) {
    const cancelled = this.cancelUnusedReservation(slot, leaseId, reason, resetHead);
    return { reason: cancelled, settled: cancelled === reason };
  }

  private cancelUnusedReservation(slot: WorktreeSlotRow, leaseId: string, reason: string, resetHead?: string): string {
    try {
      if (this.store.cancelReservation(slot.id, slot.version, leaseId, this.deps.now(), resetHead)) {
        this.logSlot(slot, "reservation_cancelled", reason);
        this.publish();
        return reason;
      }
    } catch (error) {
      console.error(`[worktrees] could not cancel unused reservation for slot ${slot.id}:`, error);
    }
    return reason + " The slot's reservation could not be confirmed cancelled.";
  }

  /** "<pool> slot <n>", as the log names a slot. */
  private slotLabel(slot: WorktreeSlotRow): string {
    const pool = this.store.pool(slot.poolId);
    return `${pool ? basename(pool.mainCheckoutRoot) : slot.poolId} slot ${slot.ordinal}`;
  }

  /** `updateObserved` after a successful read, which also clears a failed-read note. */
  private recordObserved(slot: WorktreeSlotRow, head: string, lastError: string | null, now: number): void {
    this.store.updateObserved(slot.id, head, lastError, now);
    if (lastError !== slot.lastError && splitObservationFailure(slot.lastError).failure !== null) this.publish();
  }

  /**
   * A reservation taken from an available slot was refused before anything in the slot
   * changed (`refusal`), so the slot goes back to available as it was found (`prior`), with
   * `failure` recorded when a read was what refused it. Only if that cannot be recorded is it
   * quarantined, under a reason of its own: whether the hand-back landed is unknown, which is
   * not a failed read, so it must never match `OBSERVATION_FAILURE_REASONS`. True when the slot
   * is available again, false when it was quarantined instead.
   */
  private returnReservation(
    reservation: WorktreeSlotRow,
    prior: WorktreeSlotRow,
    refusal: string,
    failure: { reason: string; detail: string | null } | null,
    actor?: WorktreeHistoryActor,
  ): boolean {
    const text = failure && bounded(observationFailureText(failure.reason, failure.detail));
    let returned: WorktreeSlotRow | null = null;
    try {
      returned = this.store.releaseReservation({
        slotId: reservation.id,
        version: reservation.version,
        leaseId: reservation.activeLeaseId ?? "",
        requestedHeadSha: prior.requestedHeadSha,
        lastError: text ? withObservationFailure(prior.lastError, text) : withoutObservationFailure(prior.lastError),
        now: this.deps.now(),
        actor,
      });
    } catch (error) {
      console.error(`[worktrees] could not return the reservation of slot ${reservation.id}:`, error);
    }
    if (!returned) {
      this.quarantineReservation(
        reservation,
        RESERVATION_NOT_HANDED_BACK,
        failure?.detail ? `${refusal}: ${failure.detail}` : refusal,
      );
      return false;
    }
    this.publish();
    if (failure && text && !sameObservationFailure(splitObservationFailure(prior.lastError).failure, failure.reason)) {
      console.warn(oneLine(`[worktrees] left ${this.slotLabel(prior)} available after a failed read: ${text}`));
    }
    return true;
  }

  /**
   * Quarantine a reservation whose lease was never granted. Its owner never received the
   * lease ID, so no domain row can ever release it; keeping the active identity would leave a
   * slot that Return, Destroy and Reconcile all refuse forever. `quarantine` drops a
   * provisioning slot's reservation in the same compare-and-swap.
   */
  private quarantineReservation(
    slot: WorktreeSlotRow,
    reason: string,
    error: string | null = null,
    category: WorktreeQuarantineCategory = "transition",
  ): void {
    this.quarantine(slot, category, reason, error);
  }

  /** One `[worktrees]` line naming the pool and slot, as JSON. */
  private logSlot(slot: WorktreeSlotRow, event: string, reason: string, detail: string | null = null): void {
    console.info(`[worktrees] ${JSON.stringify({ event, poolId: slot.poolId, slotOrdinal: slot.ordinal,
      reason: bounded(reason), detail: detail ? bounded(detail) : null })}`);
  }

  private async occupancy(paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> {
    try {
      return await this.deps.occupancy(paths);
    } catch (error) {
      const reason = `slot occupancy query failed: ${bounded(String(error))}`;
      return new Map(paths.map((path) => [path, { status: "unknown" as const, reason }]));
    }
  }

  private async releaseBlocker(
    reference: WorktreeOwnerReference,
    path: string,
  ): Promise<ReleaseBlocker | null> {
    try {
      if (await this.ownerReferenced(reference)) {
        return { reason: "domain owner still references this lease" };
      }
    } catch (error) {
      return { reason: `domain ownership is unknown: ${bounded(String(error))}` };
    }
    return this.occupancyRefusal(path);
  }

  /**
   * A point check before a mutation. Only the process read itself takes the observation
   * lock, so it cannot overlap an inventory observation's Git reads inside this slot; the
   * mutation around it runs unlocked, so a slow removal never holds up a preview.
   */
  private async occupancyRefusal(path: string): Promise<ReleaseBlocker | null> {
    const occupancy = (await this.withObservation(() => this.occupancy([path]))).get(path);
    if (!occupancy || occupancy.status === "unknown") {
      return { reason: occupancy?.status === "unknown" ? occupancy.reason : "slot occupancy is unknown" };
    }
    return occupancy.occupants.length > 0
      ? {
        reason: "one or more processes still occupy the worktree",
        processes: occupancy.occupants.map(({ pid, command }) => ({ pid, command })),
      }
      : null;
  }

  private async occupancyBlocker(path: string): Promise<string | null> {
    return blockerText(await this.occupancyRefusal(path));
  }

  /** A domain lookup that throws is tried once more (`observation-retry.ts`) before it is unknown. */
  private async ownerReferenced(reference: WorktreeOwnerReference): Promise<boolean> {
    if (this.pendingDomainLeases.has(reference.leaseId)) return true;
    // A `warm` owner has no domain row: its operation's life in this daemon is its reference.
    if (reference.owner.kind === "warm") return this.liveWarmOwners.has(reference.owner.key);
    try {
      return await this.deps.ownerReferenced(reference);
    } catch (first) {
      await this.deps.pause(OBSERVATION_RETRY_DELAY_MS);
      try {
        return await this.deps.ownerReferenced(reference);
      } catch (second) {
        const text = (error: unknown) => (error instanceof Error ? error.message : String(error));
        throw new Error(bothAttempts(text(first), text(second)));
      }
    }
  }

  /** Whether this `warm` owner's operation is running in this daemon right now. */
  warmOwnerLive(key: string): boolean {
    return this.liveWarmOwners.has(key);
  }

  /** Complete the in-memory handoff after a task/check row durably records this lease. */
  settleDomainLease(leaseId: string): void {
    this.pendingDomainLeases.delete(leaseId);
  }

  private async validateResetTarget(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
  ): Promise<GitResult<void>> {
    const physical = await physicalDirectoryProblem(slot.path);
    if (physical) return { ok: false, reason: physical, outcomeUnknown: false };

    let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      listed = await this.deps.git.list(identity);
    } catch (error) {
      return {
        ok: false,
        reason: `Git worktree registrations could not be read: ${bounded(String(error))}`,
        outcomeUnknown: true,
      };
    }
    if (!listed.ok) return listed;
    const registration = registrationFor(listed.value, slot.path);
    if (!registration || registration.bare || registration.locked || registration.prunable) {
      return {
        ok: false,
        reason: REGISTRATION_OR_IDENTITY.noSafeRegistration,
        outcomeUnknown: false,
      };
    }

    let inspected: Awaited<ReturnType<WorktreeGit["inspect"]>>;
    try {
      inspected = await this.deps.git.inspect(slot.path);
    } catch (error) {
      return {
        ok: false,
        reason: `slot Git state could not be inspected: ${bounded(String(error))}`,
        outcomeUnknown: true,
      };
    }
    if (!inspected.ok) return inspected;
    if (
      inspected.value.path !== slot.path ||
      inspected.value.commonDirectory !== pool.gitCommonDirectory
    ) {
      return {
        ok: false,
        reason: "slot is not the registered worktree owned by its native pool",
        outcomeUnknown: false,
      };
    }
    return { ok: true, value: undefined };
  }

  /**
   * Which of these available slots are idle: the one definition acquisition and Warm share. A
   * slot is quarantined here only for a positively bad fact: a wrong path or common directory,
   * lease identity an available slot must not carry, an occupant, an unsafe registration, or
   * dirty work. An incomplete preview dependency inventory records observation quarantine for
   * that slot. A general probe that did not answer - the registration list, the process listing,
   * a domain-ownership lookup, or a Git read - is not evidence against any slot, so it only makes
   * that slot ineligible for this screen; `unknown` names why, and the caller defers rather than
   * growing the pool or falling back. A slot whose last owner still references it stays
   * available but is not idle. `head` is the commit each idle slot was observed at.
   */
  private async screenIdleSlots(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    available: readonly WorktreeSlotRow[],
  ): Promise<IdleScreening> {
    if (available.length === 0) return { ok: true, idle: [], refused: new Map(), unknown: null };
    let registrations: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      registrations = await this.deps.git.list(identity);
    } catch (error) {
      registrations = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (!registrations.ok) {
      return { ok: false, reason: `Git registrations could not be read: ${registrations.reason}` };
    }
    const occupancy = await this.occupancy(available.map((slot) => slot.path));
    const idle: Array<{ slot: WorktreeSlotRow; head: string; headDetached: boolean }> = [];
    const refused = new Map<string, IdleSlotRefusal>();
    for (const slot of available) {
      const priorReference = lastReference(slot);
      let lastOwner: IdleSlotFacts["lastOwner"] = priorReference === null
        ? "none"
        : priorReference === "invalid" ? "invalid" : "absent";
      let lastOwnerError: string | null = null;
      if (priorReference && priorReference !== "invalid" && exactSlotPath(pool, identity, slot) && activeReference(slot) === null) {
        try {
          if (await this.ownerReferenced(priorReference)) lastOwner = "referenced";
        } catch (error) {
          lastOwner = "unknown";
          lastOwnerError = String(error);
        }
      }
      const registration = registrationFor(registrations.value, slot.path);
      const facts: IdleSlotFacts = {
        state: slot.state,
        exactPath: exactSlotPath(pool, identity, slot),
        activeIdentity: identityFact(activeReference(slot)),
        lastOwner,
        lastOwnerError,
        occupancy: occupancy.get(slot.path),
        registrationSafe: Boolean(registration && !registration.bare && !registration.locked && !registration.prunable),
      };
      // The rules before the Git state first, so a slot one of them refuses costs no Git read.
      let refusal = idleSlotRefusal(facts);
      let head: string | null = null;
      let headDetached = false;
      if (!refusal) {
        let inspected: IdleSlotFacts["inspection"];
        try {
          const inspection = await this.inspectIdleInstall(slot, pool);
          // An incomplete dependency inventory is upstream's observation quarantine.
          if (!inspection.ok) this.quarantineGitFailure(slot, inspection);
          inspected = inspection.ok
            ? {
                ok: true,
                pathMatches: inspection.value.path === slot.path &&
                  inspection.value.commonDirectory === identity.gitCommonDirectory,
                dirty: inspection.value.dirty,
              }
            : { ok: false, reason: inspection.reason };
          if (inspection.ok) {
            head = inspection.value.head;
            headDetached = inspection.value.detached;
          }
        } catch (error) {
          inspected = { ok: false, reason: String(error) };
        }
        refusal = idleSlotRefusal({ ...facts, inspection: inspected });
      }
      if (refusal) refused.set(slot.id, refusal);
      if (refusal?.disposition === "quarantine") {
        this.quarantine(slot, "state", refusal.reason, refusal.detail);
        continue;
      }
      if (refusal) continue;
      idle.push({ slot, head: head!, headDetached });
    }
    // An idle slot that could not be observed is not proof the pool is out of idle slots, so
    // acquisition defers on it rather than adding a slot beside it.
    const unknown = [...refused.values()].find((refusal) => refusal.disposition === "unknown");
    return { ok: true, idle, refused, unknown: unknown ? bounded(unknown.detail ? `${unknown.reason}: ${unknown.detail}` : unknown.reason) : null };
  }

  /**
   * Null when no process entered a reserved, formerly available slot. `before` names what the
   * reservation was about to do. An occupant is a positive fact, so the slot is quarantined.
   * An occupancy read that did not answer says nothing about the slot, and nothing has touched
   * it yet, so the reservation is undone and the slot goes back to available as it was
   * screened (`returned`). Only a reservation that cannot be undone is quarantined, as an
   * unproven transition. Either way the reason comes back, and nothing is granted.
   */
  private async enteredSinceReservation(
    reservation: WorktreeSlotRow,
    _prior: WorktreeSlotRow,
    before: string,
    _actor?: WorktreeHistoryActor,
  ): Promise<{ reason: string; returned: boolean } | null> {
    const fresh = (await this.occupancy([reservation.path])).get(reservation.path);
    if (!fresh || fresh.status === "unknown") {
      const reason = fresh?.status === "unknown" ? fresh.reason : "slot occupancy was not observed";
      const leaseId = reservation.activeLeaseId;
      const cancelled = leaseId !== null
        ? this.store.cancelReservation(reservation.id, reservation.version, leaseId, this.deps.now())
        : null;
      if (cancelled) {
        this.logSlot(reservation, "reservation_cancelled", `slot occupancy became unknown before ${before}`, reason);
        this.publish();
        return { reason, returned: true };
      }
      this.quarantineReservation(reservation, `slot occupancy became unknown before ${before}`, reason);
      return { reason, returned: false };
    }
    if (fresh.occupants.length > 0) {
      const reason = `a process entered the available slot before ${before}`;
      this.quarantineReservation(reservation, reason, null, "state");
      return { reason, returned: false };
    }
    return null;
  }

  async acquire(input: {
    repositoryPath: string;
    baseSha: string;
    owner: WorktreeOwner;
    /** Protect the grant until its task/check row is durably written. */
    awaitingDomainRecord?: boolean;
    /**
     * Run the pool's dependency claim inside this lease. Task dispatch, check attempts and the
     * background manual acquire ask for it. The synchronous manual acquire, for a pool with no
     * claim, does not.
     */
    runClaim?: boolean;
    /**
     * Told once, synchronously, when the claim's steps are about to run: after the fingerprint
     * check decided they must, before the write-ahead. Never told for a claim that is skipped.
     * A check attempt gives up its check-concurrency slot here, since an install is not a build.
     */
    onClaimStart?: () => void;
    /**
     * The caller's own stop for this lease's claim. The claim follows it from the moment it
     * registers: aborted already, the claim stops before its first step; aborted later, the
     * running step is stopped. Either way it settles as a failed claim and the lease is granted
     * with the warning, as for a Stop. A check attempt passes its run's cancel here.
     */
    signal?: AbortSignal;
    /**
     * Asked once, as the claim registers: true stops it as `signal` would. A task dispatch
     * passes whether its task is cancelled, since a cancel that finished before the claim
     * registered had no claim for `stopTaskClaims` to find.
     */
    abandoned?: () => boolean;
    /**
     * Create a new slot rather than reuse an available one. Only a rebuild's replacement asks:
     * it exists to give back the warm slot the rebuild removed.
     */
    freshSlot?: boolean;
  }): Promise<WorktreeAcquireResult> {
    if (!SHA.test(input.baseSha)) {
      return { outcome: "notAcquired", reason: "baseSha must be a full 40-character commit id" };
    }
    if (!validOwner(input.owner)) {
      return { outcome: "notAcquired", reason: "owner kind/key is invalid or exceeds its bound" };
    }
    const identity = this.identity(input.repositoryPath);
    if (!identity) {
      return { outcome: "notAcquired", reason: "repository ownership cannot be proven" };
    }
    let policy: WorktreePolicy;
    try {
      policy = this.deps.resolvePolicy(identity.gitCommonDirectory);
    } catch (error) {
      return { outcome: "notAcquired", reason: `native worktree policy is invalid: ${bounded(String(error))}` };
    }
    if (!policy.enabled) return { outcome: "notAcquired", reason: "native worktrees are disabled for this repository" };
    const claim = input.runClaim ? policy.claim ?? null : null;
    if (claim && this.claims.stopping) {
      // Not `notAcquired`: a task refused that way falls back to a disposable worktree, and
      // the daemon is going away, not declining this repository.
      return { outcome: "outcomeUnknown", reason: STOPPING_REASON };
    }

    const now = this.deps.now();
    let pool: WorktreePoolRow;
    try {
      pool = this.store.ensurePool({
        id: this.deps.randomId(),
        gitCommonDirectory: identity.gitCommonDirectory,
        mainCheckoutRoot: identity.mainCheckoutRoot,
        poolPath: identity.poolPath,
        now,
      });
      await ensureWorktreePoolMarker(pool.poolPath, pool.id);
    } catch (error) {
      return { outcome: "notAcquired", reason: bounded(String(error)) };
    }

    const screened = input.freshSlot
      ? { ok: true as const, idle: [], unknown: null }
      : await this.screenIdleSlots(
        pool,
        identity,
        this.store.slots(pool.id).filter((slot) => slot.state === "available"),
      );
    if (!screened.ok) return { outcome: "outcomeUnknown", reason: screened.reason };
    const skipped: string[] = [];
    for (;;) {
      const result = await this.acquireCandidate(input, identity, pool, policy, claim, screened);
      if (result.outcome !== "skipSlot") {
        if (result.outcome !== "notAcquired" || !skipped.length) return result;
        // Skipped slots were left unreserved or quarantined. A task falls back to a disposable
        // worktree; a check keeps failing closed rather than running beside a held slot.
        const reason = bounded(`${result.reason}; skipped ${skipped.join("; ")}`);
        return { outcome: input.owner.kind === "task" ? "notAcquired" : "outcomeUnknown", reason };
      }
      skipped.push(result.reason);
    }
  }

  private async acquireCandidate(input: Parameters<WorktreeManager["acquire"]>[0], identity: WorktreeRepositoryIdentity,
    pool: WorktreePoolRow, policy: WorktreePolicy, claim: WorktreeClaim | null,
    screened: { idle: Array<{ slot: WorktreeSlotRow; head: string }>; unknown: string | null },
  ): Promise<WorktreeAcquireResult | { outcome: "skipSlot"; reason: string }> {
    const leaseId = this.deps.randomId();
    let allocation: { reservation: WorktreeSlotRow | null; screenedSlot?: { slot: WorktreeSlotRow; head: string } };
    try {
      allocation = await this.withPoolReservation(identity.gitCommonDirectory, async () => {
        let reservation: WorktreeSlotRow | null = null;
        while (screened.idle.length) {
          const candidate = screened.idle.shift()!;
          reservation = this.store.reserveAvailable({
            slotId: candidate.slot.id,
            version: candidate.slot.version,
            leaseId,
            ownerKind: input.owner.kind,
            ownerKey: input.owner.key,
            requestedHeadSha: input.baseSha,
            now: this.deps.now(),
          });
          if (reservation) return { reservation, screenedSlot: candidate };
        }
        // An unobserved idle slot is not proof that the pool needs more capacity.
        if (screened.unknown !== null) return { reservation: null };
        const slotId = this.deps.randomId();
        reservation = this.store.reserveNew({
          poolId: pool.id,
          maxSlots: policy.maxSlots,
          id: slotId,
          pathForOrdinal: (ordinal) => join(pool.poolPath, String(ordinal), identity.repositoryName),
          leaseId,
          ownerKind: input.owner.kind,
          ownerKey: input.owner.key,
          requestedHeadSha: input.baseSha,
          now: this.deps.now(),
          excludeQuarantined: leaseOwnedSlotState(),
        });
        return { reservation };
      });
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    const { reservation, screenedSlot } = allocation;
    if (!reservation) {
      return screened.unknown !== null
        ? { outcome: "outcomeUnknown", reason: screened.unknown }
        : { outcome: "notAcquired", reason: `native pool capacity ${policy.maxSlots} is exhausted` };
    }
    const created = !screenedSlot;
    // Registered BEFORE the slot lock is taken, in the same synchronous run as the
    // reservation's return: maintenance asks the registry before it queues on a slot lock, so
    // it can never queue behind a claim it did not see.
    const claimControl = claim ? this.claims.register(reservation.id, input.owner, this.deps.now()) : null;
    if (claim && !claimControl) {
      // Shutdown began between the check above and the reservation. Startup quarantines the
      // provisioning reservation; nothing was granted and nothing ran.
      return { outcome: "outcomeUnknown", reason: STOPPING_REASON };
    }
    const unfollow = claimControl ? followSignal(input.signal, claimControl) : () => {};
    if (claimControl && input.abandoned?.()) claimControl.abort("stopped");
    return this.withSlot(reservation.id, "lease acquisition", async () => {
      try {
        const leaseOwned = leaseOwnedSlotState();
        const sweepPolicy = leaseOwned ? undefined : this.sweepPolicy(pool.gitCommonDirectory);
        // A reused slot is swept before and after its reset for every owner, so debris goes to evidence.
        const preview = created ? undefined : sweepPolicy;
        const attribution = { lease: reservation.lastReleasedLeaseId, owner: reservation.lastReleasedOwnerKey, kind: reservation.lastReleasedOwnerKind };
        // A settled slot can be passed over for other capacity. A task must start, so it passes over
        // any settled slot; a check keeps its one-finding-per-attempt contamination breaker.
        const skipOrFail = (refusal: { reason: string; settled: boolean; residue?: true }) =>
          refusal.settled && (input.owner.kind === "task" || refusal.residue)
          ? { outcome: "skipSlot", reason: `slot ${reservation.ordinal}: ${refusal.reason}` } as const
          : { outcome: "outcomeUnknown", reason: refusal.reason } as const;
        if (screenedSlot) {
          const current = await this.inspectIdleInstall(screenedSlot.slot, pool);
          if (!current.ok) {
            const quarantined = current.kind === "inventoryFailure" &&
              this.quarantine(reservation, "observation", current.reason);
            return { outcome: "outcomeUnknown", reason: quarantined
              ? current.reason
              : this.cancelUnusedReservation(reservation, leaseId, current.reason) };
          }
          if (current.value.dirty || current.value.head !== screenedSlot.head ||
              current.value.path !== reservation.path || current.value.commonDirectory !== pool.gitCommonDirectory) {
            const reason = "idle checkout changed before the reservation could reset it";
            this.quarantine(reservation, "state", reason);
            return { outcome: "outcomeUnknown", reason };
          }
          const entered = await this.enteredSinceReservation(reservation, screenedSlot.slot, "reset");
          // Nothing was granted either way, and nothing proves the pool is out of idle slots, so
          // the caller defers rather than falling back.
          if (entered) return { outcome: "outcomeUnknown", reason: entered.reason };
          const inspectInputs = this.deps.inspectCheckInputs ?? inspectPooledCheckInputs;
          const inputs = preview
            ? await this.sweepSlot(reservation, pool, input.baseSha, preview, attribution, "beforeReset", () => this.occupancyBlocker(reservation.path))
            // Lease-owned slot state deletes ignored entries whole, so there is nothing to scan.
            : input.owner.kind === "check" && !leaseOwned
              ? await inspectInputs(reservation.path, this.deps.shippedDependencyGo, { poolId: reservation.poolId })
              : null;
          if (inputs) {
            const refusal = this.checkInputRefusal(reservation, leaseId, inputs);
            if (refusal) return skipOrFail(refusal);
            // The scan can take seconds. Do not reset using the earlier occupancy proof.
            const enteredAfterScan = await this.enteredSinceReservation(reservation, screenedSlot.slot, "reset");
            if (enteredAfterScan) return { outcome: "outcomeUnknown", reason: enteredAfterScan.reason };
          }
          const blocker = this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy);
          if (blocker) return { outcome: "outcomeUnknown", reason: this.cancelUnusedReservation(reservation, leaseId, blocker) };
        }

        const mutation: Awaited<ReturnType<WorktreeGit["reset"]>> = created
          // Git can enumerate another add's registration before its commondir is written.
          // Serialize only creation, separately from the short pool reservation lock.
          ? await this.withLock(`git-add:${identity.gitCommonDirectory}`, () =>
              this.deps.git.add(identity, reservation.path, input.baseSha))
          : await this.deps.git.reset(reservation.path, input.baseSha, this.resetOptions(reservation, input.baseSha, sweepPolicy, undefined,
              preview ? entries => this.sweepSlot(reservation, pool, input.baseSha, preview, attribution, "afterReset",
                () => this.occupancyBlocker(reservation.path), entries) : undefined));
        if (!mutation.ok) {
          if (mutation.kind === "sweepRefused") {
            const refusal = this.checkInputRefusal(reservation, leaseId, mutation.sweep, mutation.beforeCheckout ? undefined : input.baseSha);
            return refusal ? skipOrFail(refusal) : { outcome: "outcomeUnknown", reason: mutation.reason };
          }
          this.quarantineGitFailure(reservation, mutation, created ? "worktree creation failed" : "worktree reset failed");
          return { outcome: "outcomeUnknown", reason: mutation.reason };
        }

        // Reset installs the target's .gitignore files. Its clean leaves newly
        // ignored residue in place, so inventory it before claims, setup or check commands run.
        if (preview) {
          const inputs = await this.sweepSlot(reservation, pool, input.baseSha, preview, attribution, "afterReset",
            () => this.occupancyBlocker(reservation.path));
          const refusal = this.checkInputRefusal(reservation, leaseId, inputs, input.baseSha);
          if (refusal) return skipOrFail(refusal);
        }

        // Lease-owned slot state: delete the last lease's output, heal the layer, then list what
        // the slot holds before setup and the claim run, so only what they produce is recorded.
        let leaseLayer: PreparedLeaseLayer | null = null;
        if (leaseOwned) {
          const prepared = await this.prepareLeaseLayer(reservation, leaseId, created, input.baseSha, pool.mainCheckoutRoot);
          if (!prepared.ok) return skipOrFail(prepared.refusal);
          leaseLayer = prepared;
        }

        // Setup normally runs once per slot. A sweep that moved files may have taken its output,
        // and an unknown prepared layer was deleted with the lease output, setup's included.
        const setupStale = !created && (this.store.slot(reservation.id)?.setupStale === true ||
          leaseLayer?.previous === null);
        if ((created || setupStale) && policy.setupArgv) {
          // The same base as a claim step, with the union of every name the pool's claim
          // lists. A setup command that relied on an unlisted credential from the daemon's
          // environment no longer receives it.
          const setupEnvironment = await this.deps.claimEnvironment(claimVariableNames(policy.claim));
          const setupSecrets = claimSecrets(setupEnvironment);
          let setup: SetupResult;
          try {
            setup = await this.deps.runSetup(policy.setupArgv, reservation.path, setupEnvironment.env);
          } finally {
            cleanupAgentSubprocessEnv(setupEnvironment.env);
          }
          if (!setup.ok || setup.outcomeUnknown) {
            // Setup runs with the claim's variables, and its stderr is this reason, which the
            // slot row and its history keep.
            const reason = redactClaimValues(
              setup.reason ?? (setup.outcomeUnknown ? "setup outcome could not be proven" : "setup failed"),
              setupSecrets,
            );
            if (setupStale) {
              // A rerun can fail transiently (a registry outage). A slot it left clean stays
              // available and stale, so its next lease retries setup.
              const left = await this.deps.git.inspect(reservation.path, sweepPolicy?.preservePaths);
              if (!left.ok) {
                // An unanswered inspection proves nothing about the files; reconciliation can recover it.
                const unanswered = `Setup argv failed on a swept slot and Git could not inspect it afterwards. ${reason}`;
                return skipOrFail({ reason: unanswered, settled: this.quarantine(reservation, "observation", left.reason, reason, input.baseSha) });
              }
              if (!left.value.dirty) {
                return skipOrFail(this.cancelledReservation(reservation, leaseId,
                  `Setup argv failed on a swept slot; it will run again at the slot's next lease. ${reason}`, input.baseSha));
              }
              // Files the failed run left that Git tracks or does not ignore are kept in place.
              const held = `Setup argv failed on a swept slot and left changes Git does not ignore; the slot is held with them. ${reason}`;
              return skipOrFail({ reason: held, settled: this.quarantine(reservation, "state", held, reason, input.baseSha) });
            }
            this.quarantineReservation(
              reservation,
              setup.outcomeUnknown
                ? "operator-authored setup command outcome is unknown"
                : "operator-authored setup command failed",
              reason,
            );
            return { outcome: "outcomeUnknown", reason };
          }
        }

        let claimWarning: WorktreeClaimWarning | undefined;
        if (claim && claimControl) {
          const claimed = await this.claimDependencies(
            reservation,
            claim,
            input.baseSha,
            claimControl,
            input.onClaimStart,
            { preservePaths: sweepPolicy?.preservePaths, installPresent: installPresent(leaseLayer) },
          );
          if (claimed.kind === "shutdown") {
            // Left exactly as the write-ahead left it. Startup finds the slot provisioning with
            // `deps_state = claiming`, quarantines it and marks it interrupted: the same cost a
            // restart during setup has.
            return { outcome: "outcomeUnknown", reason: STOPPED_REASON };
          }
          if (claimed.kind === "unrecorded") {
            this.quarantineReservation(reservation, "dependency claim state could not be recorded", claimed.reason);
            return { outcome: "outcomeUnknown", reason: claimed.reason };
          }
          if (claimed.kind === "failed") claimWarning = claimed.warning;
        }
        if (leaseLayer) {
          if (claimWarning) await this.discardLeaseLayer(reservation, leaseLayer.previous ?? []);
          else await this.recordLeaseLayer(reservation, leaseLayer, policy.preservePaths ?? []);
        }

        // A claim step that modified a tracked file, or attached a branch, fails this proof and
        // quarantines the slot like any other unproven materialization.
        const inspection = await this.deps.git.inspect(reservation.path, sweepPolicy?.preservePaths);
        if (
          !inspection.ok ||
          inspection.value.path !== reservation.path ||
          inspection.value.commonDirectory !== identity.gitCommonDirectory ||
          inspection.value.head !== input.baseSha ||
          inspection.value.dirty ||
          // Independent of `add`/`reset` having reported success. Creation detaches and the
          // pool reset now detaches, but this is the durable proof taken immediately before
          // the grant, so a slot can only be leased attached if BOTH the mutation and this
          // observation are wrong at once. A warm slot left branch-attached by an older
          // build is repaired by that reset and then proved here, on its next use.
          !inspection.value.detached
        ) {
          const reason = inspection.ok
            ? "materialized slot failed path, repository, exact HEAD, cleanliness, or detached-HEAD verification"
            : inspection.reason;
          this.quarantineGitFailure(reservation, inspection, "materialized slot verification failed", reason);
          return { outcome: "outcomeUnknown", reason };
        }
        // Shutdown grants no claimed lease, including one whose claim finished just before it.
        if (claim && this.claims.stopping) return { outcome: "outcomeUnknown", reason: STOPPED_REASON };

        const grantedAt = this.deps.now();
        const leased = this.store.finalizeLease(
          reservation.id,
          reservation.version,
          input.baseSha,
          grantedAt,
          undefined,
          input.owner.kind === "task" ? checkoutRegistration(reservation.path, identity.gitCommonDirectory) : null,
          inspection.value.hasUntrackedDependencies,
        );
        if (!leased) {
          this.quarantineReservation(reservation, "lease commit lost its slot compare-and-swap");
          return { outcome: "outcomeUnknown", reason: "lease commit could not be proven" };
        }
        this.recordTiming(leased, {
          kind: "provisioning",
          at: grantedAt,
          durationMs: grantedAt - reservation.updatedAt,
          outcome: created ? "new" : "reused",
          reason: null,
          actor: "owner",
        });
        this.reportCheckoutChange(dirname(leased.path), created ? "created" : "reset");
        this.publish();
        if (input.awaitingDomainRecord) this.pendingDomainLeases.add(leaseId);
        return {
          outcome: "acquired",
          lease: {
            slotId: leased.id,
            poolId: pool.id,
            path: leased.path,
            provider: "mission",
            leaseId,
            owner: input.owner,
            baseSha: input.baseSha,
            slotVersion: leased.version,
          },
          ...(claimWarning && claim
            ? { claimWarning, claimFingerprintPaths: [...claim.fingerprintPaths] }
            : {}),
        };
      } catch (error) {
        const reason = bounded(String(error));
        this.quarantineReservation(reservation, "native worktree materialization outcome is unknown", reason);
        return { outcome: "outcomeUnknown", reason };
      } finally {
        unfollow();
        if (claimControl) this.claims.unregister(reservation.id, claimControl);
      }
    });
  }

  /** `leaseAsIs`'s answer for a slot it need not screen, or null for an available one. */
  private leaseAsIsAnswer(slotId: string): WorktreeLeaseAsIsResult | null {
    const slot = this.store.slot(slotId);
    if (!slot || slot.state === "leased" || slot.state === "quarantined") return { outcome: "noLease" };
    return slot.state === "available" ? null : { outcome: "refused", reason: `the slot is ${slot.state}` };
  }

  /**
   * Lease-owned slot state, run under the reservation's slot lock right after its reset (or,
   * for a new slot, right after `git worktree add`), in this fixed order:
   *
   * 1. the last lease's output is deleted, keeping the recorded layer;
   * 2. the layer is checked: one with a recorded path missing is removed whole and forgotten,
   *    and so is an unknown one, which also retires the claim fingerprint that could skip it;
   * 3. the main checkout's Git-ignored env files are copied in (`provisionEnvFiles`);
   * 4. the slot's ignored entries are listed as `before`.
   *
   * Because the env files arrive before `before`, they are lease output and never layer, so
   * the return deletes them and no later lease inherits them. At a path at or inside a layer
   * path, the main checkout's file replaces the one the slot holds; the return removes that copy
   * (`removeEnvCopies`), and the layer is recorded whole, never with a copy as one of its paths.
   * Their copy never fails a lease.
   *
   * A failure of any other step quarantines through today's categories and is settled like a
   * sweep refusal.
   */
  private async prepareLeaseLayer(reservation: WorktreeSlotRow, leaseId: string, created: boolean, baseSha: string,
    mainCheckoutRoot: string,
  ): Promise<PreparedLeaseLayer | { ok: false; refusal: { reason: string; settled: boolean } }> {
    const refuse = (category: WorktreeQuarantineCategory, reason: string) => ({
      ok: false as const,
      refusal: { reason, settled: this.quarantine(reservation, category, reason, null, baseSha) },
    });
    let previous = created ? null : this.store.slot(reservation.id)?.preparedLayer ?? null;
    const envFiles = await this.leaseEnvFiles(reservation, mainCheckoutRoot);
    if (!created) {
      // The reset can take a while: never delete beside a process that entered meanwhile.
      const blocker = await this.occupancyBlocker(reservation.path);
      if (blocker) return { ok: false, refusal: this.cancelledReservation(reservation, leaseId, blocker, baseSha) };
      const deleted = await deleteLeaseOutput(reservation.path, previous ?? []);
      if (!deleted.ok) return refuse(deleted.category, `Lease output could not be deleted before the lease: ${deleted.reason}`);
      if (deleted.deleted) this.logSlot(reservation, "lease_output_deleted", "before the lease", JSON.stringify({ deleted: deleted.deleted }));
    }
    if (previous !== null) {
      let intact: boolean;
      try {
        intact = await layerIntact(reservation.path, previous);
      } catch (error) {
        return refuse("observation", `The prepared layer could not be checked: ${bounded(String(error))}`);
      }
      if (!intact) {
        const removed = await removeLayer(reservation.path, previous);
        if (!removed.ok) return refuse(removed.category, `An incomplete prepared layer could not be removed: ${removed.reason}`);
        this.logSlot(reservation, "layer_healed", "a recorded prepared layer path was missing; the layer is reinstalled");
        previous = null;
      }
    }
    if (previous === null && !this.store.clearPreparedLayer(reservation.id, reservation.version)) {
      return refuse("transition", "prepared layer state could not be recorded");
    }
    const envCopies = await this.provisionLeaseEnv(reservation, mainCheckoutRoot, previous ?? [], envFiles);
    let before: string[];
    try {
      before = await listIgnoredTopLevel(reservation.path);
    } catch (error) {
      return refuse("observation", `The slot's ignored entries could not be listed before setup: ${bounded(String(error))}`);
    }
    return { ok: true, previous, before, envCopies };
  }

  /** The main checkout's env files; none, logged, when they cannot be listed. */
  private async leaseEnvFiles(reservation: WorktreeSlotRow, mainCheckoutRoot: string): Promise<string[]> {
    try {
      return await mainCheckoutEnvFiles(mainCheckoutRoot);
    } catch (error) {
      this.logSlot(reservation, "env_provision_failed", "the main checkout's env files could not be listed", bounded(String(error)));
      return [];
    }
  }

  /**
   * Copy the main checkout's current env files into the slot. Only relative paths and counts
   * are logged, never what a file holds. Nothing here quarantines a slot or fails a lease.
   */
  private async provisionLeaseEnv(reservation: WorktreeSlotRow, mainCheckoutRoot: string, layer: readonly string[],
    candidates: readonly string[]): Promise<string[]> {
    const provisioned = await provisionEnvFiles(mainCheckoutRoot, reservation.path, { layer, candidates });
    // Remembered for the return, which removes exactly these copies inside the layer: never a
    // candidate that was skipped, so setup's own file at that path is kept.
    this.leaseEnvCopies.set(reservation.id, provisioned.copied);
    if (provisioned.copied.length) {
      this.logSlot(reservation, "env_provisioned", `${provisioned.copied.length} env file(s) copied from the main checkout`,
        JSON.stringify({ paths: provisioned.copied }));
    }
    for (const failure of provisioned.failed) {
      this.logSlot(reservation, "env_provision_failed", `${failure.path} was not copied from the main checkout`, failure.reason);
    }
    return provisioned.copied;
  }

  /** Setup and the claim succeeded, or did not run: record what the slot keeps from now on. */
  private async recordLeaseLayer(reservation: WorktreeSlotRow, layer: PreparedLeaseLayer, preservePaths: readonly string[]): Promise<void> {
    try {
      const after = await listIgnoredTopLevel(reservation.path);
      // A layer path that this lease's copy wrote replaced what setup left there: it is lease
      // output, never layer. A candidate that was skipped keeps setup's file, which stays layer.
      // Every other layer path is recorded whole, whatever env files setup or the claim put inside.
      const copies = new Set(layer.envCopies);
      const next = (await nextPreparedLayer(reservation.path, { previous: layer.previous ?? [], before: layer.before, after, preservePaths }))
        .filter((path) => !copies.has(path));
      if (!this.store.recordPreparedLayer(reservation.id, reservation.version, next)) throw new Error("the slot changed before its layer was recorded");
      this.publish();
    } catch (error) {
      // Unknown is always safe: this lease's return deletes it all, and the next lease reinstalls.
      console.warn(`[worktrees] prepared layer of ${reservation.path} could not be recorded: ${bounded(String(error))}`);
      this.store.clearPreparedLayer(reservation.id, reservation.version);
    }
  }

  /**
   * The claim failed: the layer it was meant to refresh is removed and forgotten, so the next
   * lease installs from scratch. Never a quarantine; the lease is granted with the claim warning.
   */
  private async discardLeaseLayer(reservation: WorktreeSlotRow, previous: readonly string[]): Promise<void> {
    const removed = await removeLayer(reservation.path, previous);
    if (!removed.ok) console.warn(`[worktrees] prepared layer of ${reservation.path} could not be removed after a failed claim: ${removed.reason}`);
    if (!this.store.clearPreparedLayer(reservation.id, reservation.version)) {
      console.warn(`[worktrees] prepared layer of ${reservation.path} could not be cleared after a failed claim`);
    }
    this.publish();
  }

  /**
   * Env file copies inside the prepared layer leave with their lease: the deletion of lease
   * output keeps the layer, so they are removed here, at exactly the paths this lease's copy
   * wrote. A daemon restart loses that record; the return then uses the main checkout's env
   * files a lease would copy. A file the slot's commit tracks is never removed. A failure is
   * logged and never holds the return.
   */
  private async returnEnvCopies(returning: WorktreeSlotRow, layer: readonly string[]): Promise<void> {
    const recorded = this.leaseEnvCopies.get(returning.id);
    this.leaseEnvCopies.delete(returning.id);
    if (!layer.length) return;
    let paths = recorded;
    if (!paths) {
      const pool = this.store.poolForSlot(returning.id);
      paths = pool ? await copyableEnvFiles(pool.mainCheckoutRoot, await this.leaseEnvFiles(returning, pool.mainCheckoutRoot)) : [];
    }
    const result = await removeEnvCopies(returning.path, layer, paths);
    if (result.removed.length) {
      this.logSlot(returning, "env_copies_removed", "env file copies inside the prepared layer leave with their lease",
        JSON.stringify({ paths: result.removed }));
    }
    for (const failure of result.failed) {
      this.logSlot(returning, "env_provision_failed", `${failure.path} could not be removed from the prepared layer`, failure.reason);
    }
  }

  /**
   * Return under Lease-owned slot state: delete every ignored entry outside the prepared layer.
   * `observe` only refuses when there is something to delete, for a resume whose exclusive
   * access lapsed. A failed deletion quarantines through today's categories.
   */
  private async returnLeaseOutput(returning: WorktreeSlotRow, reference: WorktreeOwnerReference,
    mode: "delete" | "observe", recheck: () => Promise<string | null>): Promise<WorktreeReleaseResult | null> {
    const layer = this.store.slot(returning.id)?.preparedLayer ?? [];
    const failed = (result: LeaseOutputFailure): WorktreeReleaseResult => {
      this.quarantine(returning, result.category, `Lease output could not be deleted at return: ${result.reason}`);
      return { outcome: "outcomeUnknown", reason: result.reason };
    };
    if (mode === "observe") {
      const pending = await pendingLeaseOutput(returning.path, layer);
      if (!pending.ok) return failed(pending);
      return pending.paths.length
        ? { outcome: "refused", reason: "Ignored files appeared in the slot after its interrupted reset, while exclusive access had lapsed. The slot stays unavailable and its files are kept." }
        : null;
    }
    const blocker = await recheck();
    if (blocker) return { outcome: "refused", reason: blocker };
    await this.returnEnvCopies(returning, layer);
    const deleted = await deleteLeaseOutput(returning.path, layer);
    if (!deleted.ok) return failed(deleted);
    if (deleted.deleted) {
      this.logSlot(returning, "lease_output_deleted", "at return", JSON.stringify({
        deleted: deleted.deleted, lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind,
      }));
    }
    return null;
  }

  /**
   * Rebuild layer, for an available slot holding no lease: remove its prepared layer and forget
   * it, with the claim fingerprint that could skip reinstalling it. The slot's next lease runs
   * its setup and claim again. A convenience only: a layer heals itself without it.
   */
  async rebuildLayer(slotId: string, expectedVersion: number): Promise<void> {
    await this.withSlot(slotId, "Rebuild layer", async () => {
      if (!leaseOwnedSlotState()) throw new Error("Lease-owned slot state is off");
      const slot = this.store.slot(slotId);
      if (!slot || slot.version !== expectedVersion) throw new Error("the slot changed after the preview");
      if (slot.state !== "available" || slot.activeLeaseId !== null) {
        throw new Error("only an available slot holding no lease can rebuild its layer");
      }
      // The same proof a return needs before it resets: this is the pool's own registered
      // worktree at its exact physical path, so a slot path replaced by a link to some other
      // directory can never aim the removal there.
      const pool = this.store.poolForSlot(slot.id);
      if (!pool) throw new Error("native slot no longer exists");
      const identity = this.identity(pool.mainCheckoutRoot);
      if (!identity || !exactSlotPath(pool, identity, slot)) throw new Error("pool repository identity can no longer be proven");
      if ((await readWorktreePoolMarker(pool.poolPath))?.poolId !== pool.id) {
        throw new Error("native pool marker is missing or does not match");
      }
      const physical = await this.validateResetTarget(pool, identity, slot);
      if (!physical.ok) throw new Error(physical.reason);
      const blocker = await this.occupancyBlocker(slot.path);
      if (blocker) throw new Error(blocker);
      const removed = await removeLayer(slot.path, slot.preparedLayer ?? []);
      if (!removed.ok) throw new Error(removed.reason);
      if (!this.store.clearPreparedLayer(slot.id, slot.version)) throw new Error("the slot changed before its layer was cleared");
      this.logSlot(slot, "layer_rebuilt", "the operator removed the prepared layer; the next lease reinstalls it");
      this.publish();
    });
  }

  /**
   * Lease an available slot exactly as it stands, for a person about to work in it: no reset
   * and no claim, so HEAD and every file stay as they were. A slot acquisition would not hand
   * out is refused, and the screening deals with it as acquisition's would.
   *
   * The state is read before the slot lock as well as under it, because an acquire or a Warm
   * holds that lock for its whole claim, which is no wait to put a request through. With no
   * reset to repair an attached slot, the one thing acquisition proves after its reset that
   * screening does not is checked here.
   */
  async leaseAsIs(slotId: string, owner: WorktreeOwner): Promise<WorktreeLeaseAsIsResult> {
    if (!validOwner(owner)) return { outcome: "refused", reason: "owner kind/key is invalid or exceeds its bound" };
    const answer = this.leaseAsIsAnswer(slotId);
    if (answer) return answer;
    return this.withSlot(slotId, "lease acquisition", async () => {
      const reserved = await this.reserveIdleDetached(slotId, owner);
      if (!("reservation" in reserved)) return reserved;
      const { pool, idle, reservation, leaseId } = reserved;
      try {
        const entered = await this.enteredSinceReservation(reservation, idle.slot, "it was leased", "operator");
        if (entered) return { outcome: entered.returned ? "refused" : "outcomeUnknown", reason: entered.reason };
        const leased = this.store.finalizeLease(reservation.id, reservation.version, idle.head, this.deps.now(), "operator");
        if (!leased) {
          this.quarantineReservation(reservation, "lease commit lost its slot compare-and-swap");
          return { outcome: "outcomeUnknown", reason: "lease commit could not be proven" };
        }
        this.publish();
        return {
          outcome: "leased",
          lease: {
            slotId,
            poolId: pool.id,
            path: leased.path,
            provider: "mission",
            leaseId,
            owner,
            baseSha: idle.head,
            slotVersion: leased.version,
          },
        };
      } catch (error) {
        const reason = bounded(String(error));
        this.quarantineReservation(reservation, "as-is lease outcome is unknown", reason);
        return { outcome: "outcomeUnknown", reason };
      }
    });
  }

  /**
   * Screen one available slot exactly as acquisition would, then reserve it for `owner` at the
   * HEAD it was observed at. The caller holds the slot lock. Only a detached slot is reserved:
   * with no reset to repair an attached slot, the one thing acquisition proves after its reset
   * that screening does not is checked here.
   */
  private async reserveIdleDetached(
    slotId: string,
    owner: WorktreeOwner,
  ): Promise<
    | { outcome: "noLease" }
    | { outcome: "refused" | "outcomeUnknown"; reason: string }
    | {
        pool: WorktreePoolRow;
        identity: WorktreeRepositoryIdentity;
        idle: { slot: WorktreeSlotRow; head: string };
        reservation: WorktreeSlotRow;
        leaseId: string;
      }
  > {
    const settled = this.leaseAsIsAnswer(slotId);
    if (settled) return settled as { outcome: "noLease" } | { outcome: "refused"; reason: string };
    const slot = this.store.slot(slotId)!;
    const pool = this.store.poolForSlot(slotId);
    const identity = pool ? this.identity(pool.mainCheckoutRoot) : null;
    if (!pool || !identity || identity.gitCommonDirectory !== pool.gitCommonDirectory || identity.poolPath !== pool.poolPath) {
      return { outcome: "refused", reason: "the pool's repository identity can no longer be proven" };
    }
    const marker = await readWorktreePoolMarker(pool.poolPath);
    if (marker?.poolId !== pool.id) {
      return { outcome: "refused", reason: "native pool marker is missing or does not match" };
    }
    const screened = await this.screenIdleSlots(pool, identity, [slot]);
    const idle = screened.ok ? screened.idle.find((entry) => entry.slot.id === slotId) ?? null : null;
    if (!idle) return { outcome: "refused", reason: notIdleReason(screened, slotId) };
    if (!idle.headDetached) return { outcome: "refused", reason: ATTACHED_REFUSAL };
    const leaseId = this.deps.randomId();
    let reservation: WorktreeSlotRow | null;
    try {
      reservation = await this.withPoolReservation(pool.gitCommonDirectory, async () =>
        this.store.reserveAvailable({
          slotId,
          version: idle.slot.version,
          leaseId,
          ownerKind: owner.kind,
          ownerKey: owner.key,
          requestedHeadSha: idle.head,
          now: this.deps.now(),
          actor: "operator",
        }));
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!reservation) return { outcome: "refused", reason: "the slot was leased by something else first" };
    return { pool, identity, idle, reservation, leaseId };
  }

  /**
   * Lease an idle slot for a History Resume and check out the session's recorded `branch` in
   * it. Only an idle, detached slot is leased, exactly as `leaseAsIs` would, so this never
   * relaxes its refusal of an attached slot.
   *
   * Git refuses to check out a branch another worktree holds, so `git worktree list` is read
   * before the slot is touched. Idle slots are detached, so a worktree holding the branch is
   * one the pool does not hand out: then the slot checks out the branch's tip detached, and
   * commits made in it will not move the branch. A branch with no local or remote-tracking ref
   * here, or no usable branch recorded at all, leaves the slot detached as it stands.
   *
   * A checkout that failed and left the slot exactly as it was observed hands the reservation
   * back, so the slot stays available; anything else quarantines it for reconciliation.
   */
  async leaseForResume(slotId: string, owner: WorktreeOwner, branch: string | null): Promise<WorktreeLeaseForResumeResult> {
    if (!validOwner(owner)) return { outcome: "refused", reason: "owner kind/key is invalid or exceeds its bound" };
    const answer = this.leaseAsIsAnswer(slotId);
    if (answer?.outcome === "refused") return answer;
    if (answer) return { outcome: "refused", reason: "it is leased, quarantined or gone" };
    return this.withSlot(slotId, "lease acquisition", async () => {
      const reserved = await this.reserveIdleDetached(slotId, owner);
      if (!("reservation" in reserved)) {
        return reserved.outcome === "noLease" ? { outcome: "refused", reason: "it is leased, quarantined or gone" } : reserved;
      }
      const { pool, identity, idle, reservation, leaseId } = reserved;
      const handBack = (reason: string): WorktreeLeaseForResumeResult => {
        const returned = this.returnReservation(reservation, idle.slot, reason, null, "operator");
        return { outcome: returned ? "refused" : "outcomeUnknown", reason };
      };
      try {
        const entered = await this.enteredSinceReservation(reservation, idle.slot, "it was leased", "operator");
        if (entered) return { outcome: entered.returned ? "refused" : "outcomeUnknown", reason: entered.reason };

        // A recorded value that is no branch name is never looked up, and the result says so.
        let checkout: HistoryResumeCheckout = { state: "missing", branch: isCheckoutBranchName(branch) ? branch : null };
        let mode: BranchCheckoutMode | null = null;
        if (isCheckoutBranchName(branch)) {
          const listed = await this.deps.git.list(identity);
          if (!listed.ok) return handBack(listed.reason);
          const holder = listed.value.find((entry) => entry.branch === `refs/heads/${branch}` && entry.path !== reservation.path);
          const tips = await this.deps.git.branchTips(identity, branch);
          if (!tips.ok) return handBack(tips.reason);
          if (holder && tips.value.local) {
            checkout = { state: "elsewhere", branch, path: holder.path };
            mode = "detach";
          } else if (tips.value.local) {
            checkout = { state: "branch", branch };
            mode = "attach";
          } else if (tips.value.remote) {
            checkout = { state: "branch", branch };
            mode = "track";
          }
        }

        let head = idle.head;
        if (mode) {
          const switched = await this.deps.git.checkoutBranch(reservation.path, branch!, mode);
          const inspection = await this.deps.git.inspect(reservation.path);
          const expectDetached = mode === "detach";
          if (!switched.ok) {
            const untouched = inspection.ok && inspection.value.head === idle.head && inspection.value.detached &&
              !inspection.value.dirty && !switched.outcomeUnknown;
            if (untouched) return handBack(switched.reason);
            this.quarantineReservation(reservation, "History resume checkout outcome is unknown", switched.reason);
            return { outcome: "outcomeUnknown", reason: switched.reason };
          }
          if (!inspection.ok || inspection.value.dirty || inspection.value.detached !== expectDetached ||
            inspection.value.commonDirectory !== pool.gitCommonDirectory) {
            const reason = inspection.ok ? `slot did not settle on ${branch} after its checkout` : inspection.reason;
            this.quarantineReservation(reservation, "History resume checkout verification failed", reason);
            return { outcome: "outcomeUnknown", reason };
          }
          head = inspection.value.head;
        }

        const leased = this.store.finalizeLease(reservation.id, reservation.version, head, this.deps.now(), "operator");
        if (!leased) {
          this.quarantineReservation(reservation, "lease commit lost its slot compare-and-swap");
          return { outcome: "outcomeUnknown", reason: "lease commit could not be proven" };
        }
        this.publish();
        return {
          outcome: "leased",
          lease: {
            slotId,
            poolId: pool.id,
            path: leased.path,
            provider: "mission",
            leaseId,
            owner,
            baseSha: head,
            slotVersion: leased.version,
          },
          checkout,
        };
      } catch (error) {
        const reason = bounded(String(error));
        this.quarantineReservation(reservation, "History resume lease outcome is unknown", reason);
        return { outcome: "outcomeUnknown", reason };
      }
    });
  }

  /**
   * Whether `slotId` is still held by the lease `leaseId`, or by `owner`, as its active lease.
   * Read from the slot row alone, so it answers at once and never waits on the slot lock. A
   * caller that recorded only who it leased for (and not yet the lease id) asks by owner.
   */
  holds(slotId: string, leaseId: string | null, owner: WorktreeOwner): boolean {
    const slot = this.store.slot(slotId);
    if (!slot || slot.activeLeaseId === null) return false;
    if (leaseId !== null && slot.activeLeaseId === leaseId) return true;
    return slot.activeOwnerKind === owner.kind && slot.activeOwnerKey === owner.key;
  }

  /**
   * Hand a History Resume's slot back to the pool once its session ended, when the slot is
   * clean: no uncommitted changes, and no commit at `HEAD` that no branch, tag or
   * remote-tracking ref holds, so work made on a detached `HEAD` is never reset away to the
   * reflog. A slot that is not clean stays leased and the answer says why. Clean is read before
   * the return fetches, and again under the slot lock just before the reset intent is persisted,
   * so work that lands in between is kept too.
   *
   * The lease is the one `leaseId` names, or the one `owner` holds when no lease was recorded.
   */
  async returnResumed(slotId: string, leaseId: string | null, owner: WorktreeOwner): Promise<WorktreeResumeReturnResult> {
    if (!this.holds(slotId, leaseId, owner)) return { outcome: "notHeld" };
    const active = this.store.slot(slotId)?.activeLeaseId;
    if (!active) return { outcome: "notHeld" };
    const found = this.lookupLease({ leaseId: active, owner });
    if (found.state === "mismatch") return { outcome: "refused", reason: found.reason };
    if (found.state !== "active") return { outcome: "notHeld" };
    const { lease } = found;
    try {
      const kept = await this.resumeKeptReason(lease.path);
      if (!kept.ok) return { outcome: kept.outcomeUnknown ? "outcomeUnknown" : "refused", reason: kept.reason };
      if (kept.value) return { outcome: "kept", reason: kept.value };
      // Assigned inside the callback; typed by assertion so the read below is not narrowed away.
      let lateKept = null as HistoryResumeKeptReason | null;
      const released = await this.release(lease, {
        ownerAuthorized: true,
        actor: "automatic",
        beforeReset: async () => {
          const again = await this.resumeKeptReason(lease.path);
          if (!again.ok) return again.reason;
          lateKept = again.value;
          return lateKept ? "the slot is no longer clean" : null;
        },
      });
      if (lateKept) return { outcome: "kept", reason: lateKept };
      if (released.outcome === "released" || released.outcome === "alreadyReleased") return { outcome: "released" };
      return { outcome: released.outcome, reason: released.reason };
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
  }

  /** Why a resumed session's slot is not clean enough to hand back, or null when it is. */
  private async resumeKeptReason(path: string): Promise<GitResult<HistoryResumeKeptReason | null>> {
    const inspected = await this.deps.git.inspect(path);
    if (!inspected.ok) return inspected;
    if (inspected.value.dirty) return { ok: true, value: "uncommitted" };
    const unbranched = await this.deps.git.unbranchedCommits(path);
    if (!unbranched.ok) return unbranched;
    return { ok: true, value: unbranched.value ? "unbranched_commits" : null };
  }

  /**
   * Give back a `leaseAsIs` lease nothing used, because the launcher refused before it tried.
   * Nothing touched the slot, so unlike a return this neither fetches nor resets: it takes the
   * ordinary two transitions at the HEAD the lease recorded. False when the slot moved on since,
   * so the lease stands. Cut off between the two, the slot is an interrupted return, which
   * reconcile already finishes.
   */
  async handBackAsIs(lease: NativeWorktreeLease): Promise<boolean> {
    return this.withSlot(lease.slotId, "Return", async () => {
      try {
        const returning = this.store.markReturning(lease.slotId, lease.slotVersion, lease.baseSha, this.deps.now(), "operator");
        if (!returning) return false;
        const returned = this.store.completeRelease(returning.id, returning.version, lease.baseSha, this.deps.now(), "operator");
        if (!returned) return false;
        this.publish();
        return true;
      } catch (error) {
        console.error(`[worktrees] could not hand back the lease on slot ${lease.slotId}:`, error);
        return false;
      }
    });
  }

  /**
   * A timing only reports on a step that already happened, so a row that cannot be written costs
   * that row and never the lease or the claim it describes.
   */
  private recordTiming(slot: WorktreeSlotRow, entry: WorktreeTimingEntry): void {
    try {
      this.store.recordTiming(slot, entry);
    } catch (error) {
      console.warn(`[worktrees] the ${entry.kind} timing of ${slot.path} was not recorded: ${bounded(String(error))}`);
    }
  }

  /** The one place a claim ends, whichever way it does: `runClaim`, and its history row. */
  private async claimDependencies(
    reservation: WorktreeSlotRow,
    claim: WorktreeClaim,
    sha: string,
    control: AbortController,
    onClaimStart: (() => void) | undefined,
    options: ClaimOptions,
  ): Promise<ClaimRun> {
    const startedAt = this.deps.now();
    const run = await this.runClaim(reservation, claim, sha, control, onClaimStart, options);
    const at = this.deps.now();
    this.recordTiming(reservation, {
      kind: "claim",
      at,
      durationMs: at - startedAt,
      actor: options.actor ?? "owner",
      ...claimTiming(run),
    });
    return run;
  }

  /**
   * The claim, under the reservation's slot lock. A slot whose recorded fingerprint matches
   * this commit's skips the steps, while the caller reports the install still present. Otherwise one durable write records the intent and clears
   * the fingerprint before anything touches the tree, so a crash anywhere after it leaves
   * nothing for a later lease to trust. Success records `current` with the new fingerprint;
   * failure records `failed` and comes back as a warning, never as a quarantine.
   */
  private async runClaim(
    reservation: WorktreeSlotRow,
    claim: WorktreeClaim,
    sha: string,
    control: AbortController,
    onClaimStart: (() => void) | undefined,
    options: ClaimOptions,
  ): Promise<ClaimRun> {
    const slotState = options.slotState ?? "provisioning";
    const preservePaths = options.preservePaths;
    const say = sayTo(options.output);
    const fingerprint = await this.commitFingerprint(reservation.path, claim, sha);
    const recorded = this.store.slot(reservation.id);
    if (
      options.installPresent &&
      fingerprint !== null &&
      recorded?.depsState === "current" &&
      recorded.depsFingerprint === fingerprint &&
      (preservePaths === undefined ||
        recorded.depsInstalledRoots && recorded.depsInstalledRoots === await installedRootFingerprint(reservation.path, sha, preservePaths))
    ) {
      say?.("The slot's dependencies already match this commit, so the claim's steps are skipped.\n");
      return { kind: "skipped" };
    }
    notifyClaimStart(onClaimStart);
    // The whole claim spends one deadline.
    const deadline = this.deps.now() + claim.timeoutMinutes * 60_000;
    if (!this.store.beginClaim(reservation.id, reservation.version, this.deps.now(), slotState)) {
      return { kind: "unrecorded", reason: "the dependency claim intent could not be recorded" };
    }
    this.publish();
    const settleFailed = (warning: WorktreeClaimWarning): ClaimRun => {
      const settled = this.store.finishClaim(
        reservation.id,
        reservation.version,
        { state: "failed", error: encodeClaimFailure(warning) },
        this.deps.now(),
        slotState,
      );
      if (!settled) return { kind: "unrecorded", reason: "the dependency claim outcome could not be recorded" };
      this.publish();
      const summary = describeClaimFailure(warning).split("\n", 1)[0];
      console.warn(`[worktrees] dependency claim failed in ${reservation.path}: ${summary}`);
      return { kind: "failed", warning };
    };

    const outcome = await runClaimSteps({
      claim,
      cwd: reservation.path,
      signal: control.signal,
      environment: this.deps.claimEnvironment,
      runStep: this.deps.runClaimStep,
      now: this.deps.now,
      deadline,
      // Settings shows the running step and how long it has run. The registry holds it, and a
      // bump per step is what tells the dashboard to read it again.
      onStep: (step) => {
        this.claims.progress(reservation.id, control, step);
        this.publish();
      },
      ...(say ? { onOutput: say } : {}),
    });
    if (!outcome.ok && this.claims.stopping) return { kind: "shutdown" };
    if (!outcome.ok) return settleFailed(outcome.warning);
    // An empty proof cannot authorize a preview skip. It still identifies an
    // install created under the preview if the next reset uses legacy cleanup.
    const installedRoots = fingerprint && preservePaths
      ? await installedRootFingerprint(reservation.path, sha, preservePaths) ?? ""
      : null;
    const settled = this.store.finishClaim(
      reservation.id,
      reservation.version,
      { state: "current", fingerprint, installedRoots, sha },
      this.deps.now(),
      slotState,
    );
    if (!settled) return { kind: "unrecorded", reason: "the dependency claim outcome could not be recorded" };
    this.publish();
    return { kind: "succeeded" };
  }

  /**
   * The claim's fingerprint at `sha`, read from objects. Null when the claim lists no
   * fingerprint paths or the tree cannot be read: then the steps run, and nothing a later lease
   * could skip on is recorded.
   */
  private async commitFingerprint(cwd: string, claim: WorktreeClaim, sha: string): Promise<string | null> {
    if (claim.fingerprintPaths.length === 0) return null;
    let blobs: GitResult<TreeBlob[]>;
    try {
      blobs = await this.deps.treeBlobs(cwd, sha);
    } catch (error) {
      blobs = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (blobs.ok) return claimFingerprint(claim, blobs.value);
    console.warn(`[worktrees] claim fingerprint unavailable for ${cwd}: ${blobs.reason}`);
    return null;
  }


  /**
   * Warm one available slot ahead of time, for the Warm operation `operationId`.
   *
   * The slot is held under a `warm` lease owned by `warm:<operationId>`, through the ordinary
   * reservation and `finalizeLease`, so nothing can lease, reset or quarantine it meanwhile and
   * the occupancy rule never sees the claim's processes inside an available slot. Then origin is
   * fetched, the slot is reset to its current default branch, the pool's claim runs under its
   * ordinary rules (skip on a matching fingerprint, else the steps), the tree gets the same proof an acquired slot gets, and the slot goes back through
   * the ordinary owner-authorized return.
   *
   * The claim runs in the leased state, so a crash leaves the slot leased to a `warm` owner with
   * its write-ahead, and startup returns it through the ordinary return path as `interrupted`.
   *
   * Only a slot that is available and idle by acquisition's own screening is touched. Anything
   * else, including one that was leased after the Warm was queued, is skipped untouched.
   *
   * `signal` is Cancel. Before the slot is held it skips the slot; while the claim runs it stops
   * the step's process group (the slot records `failed`, the Stop rule), and either way the slot
   * is returned as available.
   */
  async warmSlot(input: {
    slotId: string;
    operationId: string;
    signal: AbortSignal;
    /** Told what the Warm is doing and the claim's redacted output; a promise is backpressure. */
    output: (text: string) => void | Promise<void>;
    /**
     * Recorded on the slot row once the slot is held, as its most recent Warm log, so the slot
     * card can reach it after a restart. Called first, so the file exists before it is named.
     */
    log: { path: string; open: () => void } | null;
  }): Promise<WarmSlotResult> {
    const say = sayTo(input.output)!;
    const owner: WorktreeOwner = { kind: "warm", key: input.operationId };
    if (!validOwner(owner)) return { outcome: "skipped", reason: "the Warm operation id is invalid" };
    const slot = this.store.slot(input.slotId);
    if (!slot) return { outcome: "skipped", reason: "the slot no longer exists" };
    if (slot.state !== "available") {
      return { outcome: "skipped", reason: `the slot is ${slot.state}, and Warm never touches a slot that is not available` };
    }
    const pool = this.store.poolForSlot(slot.id);
    if (!pool) return { outcome: "skipped", reason: "the slot's pool no longer exists" };
    const identity = this.identity(pool.mainCheckoutRoot);
    if (!identity || identity.gitCommonDirectory !== pool.gitCommonDirectory || identity.poolPath !== pool.poolPath) {
      return { outcome: "skipped", reason: "the pool's repository identity can no longer be proven" };
    }
    let policy: WorktreePolicy;
    try {
      policy = this.deps.resolvePolicy(identity.gitCommonDirectory);
    } catch (error) {
      return { outcome: "skipped", reason: `the pool's policy is invalid: ${bounded(String(error))}` };
    }
    if (!policy.enabled) return { outcome: "skipped", reason: "native worktrees are disabled for this repository" };
    const claim = policy.claim ?? null;
    if (!claim) return { outcome: "skipped", reason: "the pool has no dependency claim configured" };
    if (this.claims.stopping) return { outcome: "skipped", reason: STOPPING_REASON };
    if (input.signal.aborted) return { outcome: "cancelled", reason: "cancelled before the slot was held" };

    this.liveWarmOwners.add(owner.key);
    try {
      // Acquisition's own screening: a slot it would refuse or quarantine is never warmed.
      const screened = await this.screenIdleSlots(pool, identity, [slot]);
      const idle = screened.ok ? screened.idle.find((entry) => entry.slot.id === slot.id) ?? null : null;
      if (!idle) return { outcome: "skipped", reason: notIdleReason(screened, slot.id) };
      if (input.signal.aborted) return { outcome: "cancelled", reason: "cancelled before the slot was held" };
      const leaseId = this.deps.randomId();
      let reservation: WorktreeSlotRow | null;
      try {
        reservation = await this.withPoolReservation(pool.gitCommonDirectory, async () =>
          this.store.reserveAvailable({
            slotId: idle.slot.id,
            version: idle.slot.version,
            leaseId,
            ownerKind: owner.kind,
            ownerKey: owner.key,
            requestedHeadSha: idle.head,
            now: this.deps.now(),
            actor: "operator",
          }));
      } catch (error) {
        return { outcome: "failed", reason: `the slot could not be reserved: ${bounded(String(error))}` };
      }
      if (!reservation) return { outcome: "skipped", reason: "the slot was leased by something else first" };
      const reserved = reservation;
      // Registered in the same synchronous run as the reservation, as acquisition does, so
      // maintenance skips this slot rather than queueing behind a Warm it did not see, and Stop
      // and shutdown find the Warm's claim.
      const control = this.claims.register(reserved.id, owner, this.deps.now());
      if (!control) {
        // Shutdown began between the check above and the reservation. Held but untouched, so
        // startup returns it through the ordinary path.
        this.store.finalizeLease(reserved.id, reserved.version, idle.head, this.deps.now(), "operator");
        return { outcome: "failed", reason: STOPPING_REASON };
      }
      const unfollow = followSignal(input.signal, control);
      try {
        return await this.withSlot(reserved.id, "Warm", () => this.warmHeld({
          reservation: reserved,
          prior: idle.slot,
          head: idle.head,
          leaseId,
          owner,
          pool,
          identity,
          policy,
          claim,
          control,
          log: input.log,
          signal: input.signal,
          say,
        }));
      } finally {
        unfollow();
        this.claims.unregister(reserved.id, control);
      }
    } finally {
      this.liveWarmOwners.delete(owner.key);
    }
  }

  /** `warmSlot`, under the slot lock, once the slot is reserved to the Warm. */
  private async warmHeld(input: {
    reservation: WorktreeSlotRow;
    /** The slot as it was reserved, which it goes back to if refused before anything changed. */
    prior: WorktreeSlotRow;
    head: string;
    leaseId: string;
    owner: WorktreeOwner;
    pool: WorktreePoolRow;
    identity: WorktreeRepositoryIdentity;
    policy: WorktreePolicy;
    claim: WorktreeClaim;
    control: AbortController;
    log: { path: string; open: () => void } | null;
    signal: AbortSignal;
    say: Say;
  }): Promise<WarmSlotResult> {
    const { reservation, pool, identity, claim, say } = input;
    const entered = await this.enteredSinceReservation(reservation, input.prior, "it was warmed", "operator");
    if (entered) return { outcome: entered.returned ? "skipped" : "failed", reason: entered.reason };
    let leased: WorktreeSlotRow | null;
    try {
      leased = this.store.finalizeLease(reservation.id, reservation.version, input.head, this.deps.now(), "operator");
    } catch (error) {
      this.quarantineReservation(reservation, "Warm lease outcome is unknown", bounded(String(error)));
      return { outcome: "failed", reason: "the Warm lease could not be recorded" };
    }
    if (!leased) {
      this.quarantineReservation(reservation, "Warm lease lost its slot compare-and-swap");
      return { outcome: "failed", reason: "the Warm lease could not be recorded" };
    }
    const held = leased;
    this.publish();
    if (input.log) {
      try {
        input.log.open();
        if (this.store.setDepsLogPath(held.id, input.leaseId, input.log.path, this.deps.now())) this.publish();
      } catch (error) {
        console.warn(`[worktrees] Warm log for ${held.path} could not be recorded: ${bounded(String(error))}`);
      }
    }
    say(`Warming slot ${held.ordinal} at ${held.path}\n`);
    const lease: NativeWorktreeLease = {
      slotId: held.id,
      poolId: pool.id,
      path: held.path,
      provider: "mission",
      leaseId: input.leaseId,
      owner: input.owner,
      baseSha: input.head,
      slotVersion: held.version,
    };
    // The ordinary owner-authorized return: occupancy, a fresh fetch, the reset to origin's
    // default, and the clean, detached proof. Nothing is returned while the daemon stops:
    // startup does that, through the same path.
    //
    // `discardStepChanges` is for a Cancel: the return's reset then discards whatever the
    // stopped step left in the tree, tracked changes included, instead of refusing a dirty
    // slot. Only this Warm's own step ran here since the slot was held idle and clean, so there
    // is no one else's work to lose. The return still proves the reset tree clean and detached,
    // and quarantines the slot if it cannot.
    const giveBack = async (discardStepChanges: boolean): Promise<string | null> => {
      if (this.claims.stopping) return STOPPED_REASON;
      say(discardStepChanges
        ? "Returning the slot to the pool, discarding what the stopped step changed\n"
        : "Returning the slot to the pool\n");
      try {
        const released = await this.releaseLocked(lease, { ownerAuthorized: true, requireClean: !discardStepChanges, actor: "operator" });
        return released.outcome === "released" || released.outcome === "alreadyReleased" ? null : released.reason;
      } catch (error) {
        return bounded(String(error));
      }
    };
    const returnedAfter = async (outcome: WarmSlotResult, discardStepChanges = false): Promise<WarmSlotResult> => {
      const refused = await giveBack(discardStepChanges);
      if (!refused) return outcome;
      say(`The slot could not be returned: ${refused}\n`);
      return { outcome: "failed", reason: `the slot could not be returned to the pool: ${refused}` };
    };

    say("Fetching origin's default branch\n");
    let target: GitResult<string>;
    try {
      target = await this.deps.git.fetchDefaultSha(identity);
    } catch (error) {
      target = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (!target.ok) {
      say(`The fetch failed: ${target.reason}\n`);
      return returnedAfter({ outcome: "failed", reason: `origin's default branch could not be fetched: ${target.reason}` });
    }
    if (input.signal.aborted) return returnedAfter({ outcome: "cancelled", reason: "cancelled before the claim began" });
    const sha = target.value;
    say(`Resetting to origin's default branch at ${sha.slice(0, 12)}\n`);
    let reset: Awaited<ReturnType<WorktreeGit["reset"]>>;
    try {
      // No sweep runs here, so `resetOptions` only retires a claim this plain reset could
      // displace; the claim below then installs again.
      reset = await this.deps.git.reset(held.path, sha, this.resetOptions(held, sha));
    } catch (error) {
      reset = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (!reset.ok) {
      this.quarantine(held, "transition", "Warm reset failed", reset.reason);
      return { outcome: "failed", reason: `the slot could not be reset: ${reset.reason}` };
    }

    const claimed = await this.claimDependencies(
      held,
      claim,
      sha,
      input.control,
      undefined,
      // The sweep's preservation paths, so the install roots this claim records let the next
      // acquisition under the sweep skip the claim, as a lease's own claim would.
      // Under Lease-owned slot state nothing here proves the slot's prepared layer is intact, so
      // the fingerprint alone never skips the claim.
      { slotState: "leased", output: say, actor: "operator", preservePaths: this.sweepPolicy(pool.gitCommonDirectory)?.preservePaths,
        installPresent: !leaseOwnedSlotState() },
    );
    if (claimed.kind === "shutdown") {
      // Left leased to this Warm with its write-ahead. Startup marks it interrupted and returns
      // it through the ordinary path.
      return { outcome: "failed", reason: STOPPED_REASON };
    }
    if (claimed.kind === "unrecorded") {
      this.quarantine(held, "transition", "dependency claim state could not be recorded", claimed.reason);
      return { outcome: "failed", reason: claimed.reason };
    }

    // Cancel returns the slot as available, whatever its stopped step left behind: straight to
    // the ordinary return, whose reset puts the tree back and whose own proof decides. The
    // claim already recorded `deps_state` by the Stop rule.
    if (claimed.kind === "failed" && input.signal.aborted) {
      const { warning } = claimed;
      return returnedAfter(
        { outcome: "cancelled", reason: `cancelled while the claim ran: step ${warning.step} of ${warning.stepCount} ${warning.reason}` },
        true,
      );
    }

    // The proof an acquired slot gets before its grant. A claim step that modified a tracked
    // file, or attached a branch, is quarantined here as it would be there.
    let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>>;
    try {
      inspection = await this.deps.git.inspect(held.path);
    } catch (error) {
      inspection = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (
      !inspection.ok ||
      inspection.value.path !== held.path ||
      inspection.value.commonDirectory !== identity.gitCommonDirectory ||
      inspection.value.head !== sha ||
      inspection.value.dirty ||
      !inspection.value.detached
    ) {
      const reason = inspection.ok
        ? "warmed slot failed path, repository, exact HEAD, cleanliness, or detached-HEAD verification"
        : inspection.reason;
      this.quarantine(held, "transition", "warmed slot verification failed", reason);
      say(`The warmed slot failed its verification and was quarantined: ${reason}\n`);
      return { outcome: "failed", reason };
    }
    if (claimed.kind === "failed") return returnedAfter({ outcome: "claimFailed", warning: claimed.warning });
    return returnedAfter({ outcome: "warmed", stepsSkipped: claimed.kind === "skipped" });
  }

  /**
   * A claim's write-ahead with no claim running behind it: the daemon that wrote it is gone.
   * The write already cleared the fingerprint, so nothing can skip on it; this records that the
   * claim was interrupted, and the slot's next claim starts cold. Called under the slot lock on
   * every reconciliation path, the pool-wide failure included, before any quarantine decision.
   */
  private markInterruptedClaim(slot: WorktreeSlotRow, now: number): void {
    if (!isDepsWriteAhead(slot.depsState) || this.claims.has(slot.id)) return;
    if (this.store.markClaimInterrupted(slot.id, now)) this.publish();
  }

  /** Shutdown: stop every running claim and start none. Called before anything else stops. */
  stopClaims(): void {
    this.claims.stopAll();
  }

  /**
   * Stop one running claim, found through the claim registry by its slot and its own id. The
   * step's process group is killed and the claim fails, so its acquire hands the slot over
   * with a warning, as for any failed claim: `deps_state` becomes `failed` and the next claim
   * reruns the steps in place. Null when that claim is no longer running.
   */
  stopClaim(slotId: string, claimId: string): RunningClaim | null {
    const stopped = this.claims.stop(slotId, claimId);
    if (stopped) {
      console.warn(
        `[worktrees] dependency claim stopped in slot ${slotId} (${stopped.owner.kind} ${stopped.owner.key})`,
      );
    }
    return stopped;
  }

  /**
   * Stop every claim a task's dispatch is waiting on, across all of its repositories. Task
   * cancel calls this once the task is cancelled, so the dispatch stops waiting the claim out
   * and tears down as it does for any cancel it notices.
   */
  stopTaskClaims(taskId: string): RunningClaim[] {
    const stopped = this.claims.stopOwned(
      (owner) => owner.kind === "task" && taskOwner(owner.key)?.taskId === taskId,
    );
    for (const claim of stopped) {
      console.warn(`[worktrees] dependency claim stopped in slot ${claim.slotId}: task ${taskId} was cancelled`);
    }
    return stopped;
  }

  /**
   * The claim a task's dispatch is waiting on right now, with the repository position it
   * belongs to, or null. A dispatch provisions its repositories one at a time, so at most one
   * of a task's claims runs at once.
   */
  runningTaskClaim(taskId: string): { claim: RunningClaim; position: number } | null {
    for (const claim of this.claims.list()) {
      if (claim.owner.kind !== "task") continue;
      const owner = taskOwner(claim.owner.key);
      if (owner?.taskId === taskId) return { claim, position: owner.position };
    }
    return null;
  }

  /** The claim running for exactly this owner right now, or null. */
  runningClaimFor(owner: WorktreeOwner): RunningClaim | null {
    return this.claims.list().find((claim) =>
      claim.owner.kind === owner.kind && claim.owner.key === owner.key) ?? null;
  }

  /** Told whenever any claim starts, moves to its next step, or ends. Returns the unsubscribe. */
  onClaimChange(listener: (claim: RunningClaim) => void): () => void {
    return this.claims.subscribe(listener);
  }

  /**
   * The pool's claim, run against a tree the pool does not own: the cold, disposable worktree
   * a check falls back to when the pool refuses it. The same steps, environment, deadline, Stop
   * and shutdown rules as a slot's claim. What it lacks is a slot row, so nothing is recorded
   * about it and nothing durable is written ahead: the tree was created for this one attempt
   * and is removed with it. It is therefore always cold, and always runs every step.
   *
   * Runs whenever the repository's policy carries a claim, whether or not native pooling is
   * enabled for it, since the claim describes the repository's dependencies rather than the
   * pool. It fails closed: a repository whose common directory or policy cannot be read is
   * `unproven`, never `none`, because only a policy that was read and has no claim says the
   * Command may run without one. The common directory comes from the pool's own identity when
   * that resolves, and from Git otherwise, so a repository the pool refuses because its
   * metadata is relocated still finds the claim configured for it.
   */
  async claimDisposableTree(input: {
    repositoryPath: string;
    path: string;
    baseSha: string;
    owner: WorktreeOwner;
    onClaimStart?: () => void;
    /** As for `acquire`: the claim follows it from the moment it registers. */
    signal?: AbortSignal;
  }): Promise<DisposableClaimResult> {
    const pooled = this.identity(input.repositoryPath)?.gitCommonDirectory;
    const commonDirectory = pooled
      ? { ok: true as const, value: pooled }
      : await gitCommonDirectory(input.repositoryPath);
    if (!commonDirectory.ok) {
      return {
        kind: "unproven",
        reason: `the repository's dependency claim could not be looked up: ${commonDirectory.reason}`,
      };
    }
    let claim: WorktreeClaim | null;
    try {
      claim = this.deps.resolvePolicy(commonDirectory.value).claim ?? null;
    } catch (error) {
      return {
        kind: "unproven",
        reason: `the repository's dependency claim could not be looked up: ${bounded(String(error))}`,
      };
    }
    if (!claim) return { kind: "none" };
    // Keyed by the tree's path, which no slot id can equal. Maintenance and the slot view look
    // only at slot ids, while shutdown and a run cancel find this claim like any other.
    const key = `disposable:${input.path}`;
    const control = this.claims.register(key, input.owner, this.deps.now());
    if (!control) return { kind: "unproven", reason: STOPPING_REASON };
    const unfollow = followSignal(input.signal, control);
    try {
      notifyClaimStart(input.onClaimStart);
      const deadline = this.deps.now() + claim.timeoutMinutes * 60_000;
      const outcome = await runClaimSteps({
        claim,
        cwd: input.path,
        signal: control.signal,
        environment: this.deps.claimEnvironment,
        runStep: this.deps.runClaimStep,
        now: this.deps.now,
        deadline,
        onStep: (step) => this.claims.progress(key, control, step),
      });
      if (!outcome.ok && this.claims.stopping) return { kind: "unproven", reason: STOPPED_REASON };
      if (!outcome.ok) {
        // A failed claim is reported as one, with its tail, even when the step also left the
        // tree dirty: the Command does not run either way, and the tree is removed with the
        // attempt, so the proof below has nothing left to protect.
        const summary = describeClaimFailure(outcome.warning).split("\n", 1)[0];
        console.warn(`[worktrees] dependency claim failed in ${input.path}: ${summary}`);
        return { kind: "failed", warning: outcome.warning, fingerprintPaths: [...claim.fingerprintPaths] };
      }
      // The same proof a slot takes before its grant, asked of Git directly because this tree
      // is not the pool's: a step that rewrote a tracked file, left an untracked file Git does
      // not ignore, moved HEAD or attached a branch has left a tree the Command must not run in.
      const proof = await proveDisposableTree(input.path, input.baseSha);
      if (proof) return { kind: "unproven", reason: `${proof} after its dependency claim` };
      return { kind: "succeeded" };
    } finally {
      unfollow();
      this.claims.unregister(key, control);
    }
  }

  /**
   * Resolve durable consumer identity back to the allocator's full compare-and-swap lease.
   * Task and check rows intentionally persist only the random lease ID; slot/version remain
   * allocator facts and are re-read immediately before release.
   */
  lookupLease(input: {
    leaseId?: string;
    path?: string;
    owner?: WorktreeOwner;
  }): NativeLeaseLookup {
    const slot = input.leaseId
      ? this.store.slotByLeaseId(input.leaseId)
      : input.path
        ? this.store.slotByPath(resolve(input.path))
        : null;
    if (!slot) return { state: "missing" };
    if (input.path && slot.path !== resolve(input.path)) {
      return { state: "mismatch", reason: "lease path no longer matches the native slot" };
    }
    const active = activeReference(slot);
    const released = lastReference(slot);
    if (active === "invalid" || released === "invalid") {
      return { state: "mismatch", reason: "native lease identity is incomplete" };
    }
    const wanted = input.leaseId ?? active?.leaseId;
    const match = active?.leaseId === wanted ? active : released?.leaseId === wanted ? released : null;
    if (!match) return { state: "mismatch", reason: "lease ID is not active or last released" };
    if (
      input.owner &&
      (match.owner.kind !== input.owner.kind || match.owner.key !== input.owner.key)
    ) {
      return { state: "mismatch", reason: "native lease owner no longer matches" };
    }
    const pool = this.store.poolForSlot(slot.id);
    if (!pool) return { state: "mismatch", reason: "native lease pool no longer exists" };
    const baseSha = slot.requestedHeadSha ?? slot.currentHeadSha;
    if (!baseSha || !SHA.test(baseSha)) {
      return { state: "mismatch", reason: "native lease exact commit is unavailable" };
    }
    return {
      state: match === active ? "active" : "released",
      lease: {
        slotId: slot.id,
        poolId: pool.id,
        path: slot.path,
        provider: "mission",
        leaseId: match.leaseId,
        owner: match.owner,
        baseSha,
        slotVersion: slot.version,
      },
    };
  }

  /** Whether this exact lease's slot is mid-return (its reset intent is persisted). */
  returningLease(lease: NativeWorktreeLease): boolean {
    const slot = this.store.slot(lease.slotId);
    return slot?.state === "returning" && slot.activeLeaseId === lease.leaseId && slot.version === lease.slotVersion;
  }

  async release(
    lease: NativeWorktreeLease,
    options: {
      ownerAuthorized?: boolean;
      requireClean?: boolean;
      retainedUnder?: NativeReturnRetention;
      /**
       * Task policy rechecked under the slot lock, after all provider awaits, against the reset's
       * target. An orphaned slot is released without a reset, so it is asked with no target.
       */
      beforeReset?: (target?: string) => Promise<string | null>;
      /**
       * Rechecked after the final Git verification and immediately before the slot is published
       * as available. A blocker leaves the slot `returning` (unavailable) with its verified
       * target, so a later release through the same lease finishes the accounting without
       * another reset.
       */
      beforePublish?: () => Promise<string | null>;
      /** Written in the same transaction that publishes availability. */
      releaseReceipt?: (released: WorktreeSlotRow, db: DatabaseSync) => void;
      /**
       * Resume an interrupted return only when nothing destructive is left: the checkout must
       * already be clean at the recorded target with no pending cleanup and no ignored file to
       * move. For a caller whose write exclusion lapsed between attempts, so nothing establishes
       * what was written to the slot since its reset began.
       */
      accountingOnly?: boolean;
      /** Who the slot's history names, when it is not the lease's owner. */
      actor?: WorktreeHistoryActor;
    } = {},
  ): Promise<WorktreeReleaseResult> {
    if (lease.provider !== "mission") return { outcome: "refused", reason: "lease provider is not mission" };
    if (!this.store.poolForSlot(lease.slotId)) return { outcome: "refused", reason: "native slot no longer exists" };
    return this.withSlot(lease.slotId, "Return", () => this.releaseLocked(lease, options));
  }

  /** `release`, for a caller that already holds this slot's lock. */
  private async releaseLocked(
    lease: NativeWorktreeLease,
    options: Parameters<WorktreeManager["release"]>[1] = {},
  ): Promise<WorktreeReleaseResult> {
    const pool = this.store.poolForSlot(lease.slotId);
    if (!pool) return { outcome: "refused", reason: "native slot no longer exists" };
    const slot = this.store.slot(lease.slotId);
    if (!slot) return { outcome: "refused", reason: "native slot no longer exists" };
    if (
      slot.lastReleasedLeaseId === lease.leaseId &&
      slot.lastReleasedOwnerKind === lease.owner.kind &&
      slot.lastReleasedOwnerKey === lease.owner.key
    ) {
      return { outcome: "alreadyReleased" };
    }
    // Quarantine blocks reuse, not exact owner-authorized disposal. Destroy first asks
    // the domain owner to release its lease, and every path, marker, registration,
    // process, and Git check below is repeated before the reset intent is persisted.
    // Refusing solely because a prior observation was uncertain made an exact
    // quarantined lease impossible to destroy through the only UI that offers it.
    const resuming = slot.state === "returning";
    if (
      (!resuming && slot.state !== "leased" && slot.state !== "quarantined") ||
      slot.path !== lease.path ||
      pool.id !== lease.poolId ||
      slot.activeLeaseId !== lease.leaseId ||
      slot.activeOwnerKind !== lease.owner.kind ||
      slot.activeOwnerKey !== lease.owner.key ||
      slot.version !== lease.slotVersion
    ) {
      return { outcome: "refused", reason: "slot, lease ID, owner, or observed version no longer matches" };
    }
    const reference = activeReference(slot);
    if (!reference || reference === "invalid") {
      return { outcome: "refused", reason: "active lease identity is incomplete or invalid" };
    }
    const initialBlocker = options.ownerAuthorized
      ? await this.occupancyRefusal(slot.path)
      : await this.releaseBlocker(reference, slot.path);
    if (initialBlocker) return { outcome: "refused", ...initialBlocker };

    const identity = this.identity(pool.mainCheckoutRoot);
    if (!identity || !exactSlotPath(pool, identity, slot)) {
      return { outcome: "refused", reason: "pool repository identity can no longer be proven" };
    }
    const marker = await readWorktreePoolMarker(pool.poolPath);
    if (marker?.poolId !== pool.id) {
      return { outcome: "refused", reason: "native pool marker is missing or does not match" };
    }
    if (resuming) {
      const safe = await this.validateResetTarget(pool, identity, slot);
      if (!safe.ok) return { outcome: safe.outcomeUnknown ? "outcomeUnknown" : "refused", reason: safe.reason };
      return this.resumeReturning(slot, pool, reference, options);
    }
    if (options.ownerAuthorized) {
      // A slot Git no longer recognizes can never be reset, so the reset below would refuse
      // forever and pin its owner's lease with it. Release the owner and keep the files.
      const orphaned = await this.orphanEvidence(identity, slot);
      if (orphaned) return this.releaseOrphanedLocked(slot, lease, orphaned, options);
    }
    const leaseOwned = leaseOwnedSlotState();
    const sweepPolicy = leaseOwned ? undefined : this.sweepPolicy(pool.gitCommonDirectory);
    const expected = options.retainedUnder;
    // Fetch, target validation and the sweep may take long enough for a process or domain
    // reference to appear, so each is asked again immediately before anything moves.
    const blocker = async (): Promise<ReleaseBlocker | null> => options.ownerAuthorized
      ? await this.occupancyRefusal(slot.path)
      : await this.releaseBlocker(reference, slot.path);
    return this.resetToDefault(pool, identity, slot, async (target) => {
      const freshBlocker = await blocker();
      if (freshBlocker) return { outcome: "refused", ...freshBlocker };
      if (expected && (sweepPolicy?.mode !== "enforce" || expected.sha !== target ||
          JSON.stringify(expected.preservePaths) !== JSON.stringify(sweepPolicy.preservePaths))) {
        return { outcome: "refused", reason: "pool return target or dependency policy changed after local work was archived" };
      }
      if (options.requireClean) {
        let clean: Awaited<ReturnType<WorktreeGit["inspect"]>>;
        try {
          clean = await this.deps.git.inspect(slot.path, sweepPolicy?.preservePaths);
        } catch (error) {
          return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
        }
        if (!clean.ok) {
          return clean.outcomeUnknown
            ? { outcome: "outcomeUnknown", reason: clean.reason }
            : { outcome: "refused", reason: clean.reason };
        }
        if (clean.value.dirty) {
          return { outcome: "refused", reason: "manual worktree is dirty" };
        }
      }
      const policyBlocker = await options.beforeReset?.(target);
      if (policyBlocker) return { outcome: "refused", reason: policyBlocker };
      return null;
    }, options.actor ?? currentWorktreeActor(), {
      reference,
      sweepPolicy,
      leaseOwned,
      recheck: async (target) => blockerText(await blocker()) ?? await options.beforeReset?.(target) ??
        this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy),
      omittedPaths: expected?.omittedPaths,
      publish: options,
    });
  }

  /**
   * The owner-authorized reset every return ends in: fetch origin's default, validate the slot
   * as a reset target, give `beforeIntent` the last word (with the fetched target, so a check
   * of what the reset discards is a check of this reset), persist the return intent, reset,
   * prove the result exact, clean and detached, and record the slot available. Anything the
   * reset or its proof cannot establish quarantines the slot.
   *
   * `lease` is a lease's own return: the pool's ignored-file sweep runs before and after the
   * reset, as upstream's release does, and its publication guards apply. Recover passes none,
   * so its reset sweeps nothing and only retires a dependency claim the reset could displace.
   */
  private async resetToDefault(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
    beforeIntent: (target: string) => Promise<WorktreeReleaseResult | null>,
    actor?: WorktreeHistoryActor,
    lease?: {
      reference: WorktreeOwnerReference;
      sweepPolicy: SweepPolicy | undefined;
      /** Lease-owned slot state: the return deletes every ignored entry outside the prepared layer. */
      leaseOwned?: boolean;
      /** The sweep's guard before it moves anything, against the fetched target. */
      recheck: (target: string) => Promise<string | null>;
      omittedPaths?: readonly string[];
      publish: Pick<NonNullable<Parameters<WorktreeManager["release"]>[1]>, "beforePublish" | "releaseReceipt">;
    },
  ): Promise<WorktreeReleaseResult> {
    let target: Awaited<ReturnType<WorktreeGit["fetchDefaultSha"]>>;
    try {
      target = await this.deps.git.fetchDefaultSha(identity);
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!target.ok) {
      return target.outcomeUnknown
        ? { outcome: "outcomeUnknown", reason: target.reason }
        : { outcome: "refused", reason: target.reason };
    }
    const resetTarget = await this.validateResetTarget(pool, identity, slot);
    if (!resetTarget.ok) {
      return resetTarget.outcomeUnknown
        ? { outcome: "outcomeUnknown", reason: resetTarget.reason }
        : { outcome: "refused", reason: resetTarget.reason };
    }
    const blocked = await beforeIntent(target.value);
    if (blocked) return blocked;
    const sweepPolicy = lease?.sweepPolicy;
    const recheck = async () => (await lease?.recheck(target.value)) ?? null;
    if (lease && sweepPolicy) {
      const refusal = await this.sweepReturnSlot(slot, pool, target.value, sweepPolicy, lease.reference, "beforeReset", recheck);
      if (refusal) return refusal;
      const blocker = await recheck();
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    let returning: WorktreeSlotRow | null;
    try {
      returning = this.store.markReturning(slot.id, slot.version, target.value, this.deps.now(), actor);
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!returning) return { outcome: "outcomeUnknown", reason: "return intent could not be persisted" };
    const intent = returning;
    let reset: Awaited<ReturnType<WorktreeGit["reset"]>>;
    try {
      reset = await this.deps.git.reset(slot.path, target.value, lease
        ? this.resetOptions(intent, target.value, sweepPolicy, lease.omittedPaths,
          sweepPolicy ? entries => this.sweepSlot(intent, pool, target.value, sweepPolicy,
            { lease: lease.reference.leaseId, owner: lease.reference.owner.key, kind: lease.reference.owner.kind },
            "afterReset", recheck, entries) : undefined,
          { recordCleanup: ignored => {
            if (!this.store.recordReturnCleanup(intent.id, intent.version, ignored)) {
              throw new Error("return cleanup progress could not be persisted");
            }
          } })
        : this.resetOptions(intent, target.value));
    } catch (error) {
      const reason = bounded(String(error));
      this.quarantine(returning, "transition", "return reset failed", reason);
      return { outcome: "outcomeUnknown", reason };
    }
    if (!reset.ok) {
      if (reset.kind === "sweepRefused") {
        if (reset.beforeCheckout) {
          if (!this.store.cancelReturnBeforeCheckout(slot, returning.version, this.deps.now())) {
            return { outcome: "outcomeUnknown", reason: "unstarted return could not be cancelled" };
          }
          this.publish();
        }
        return this.returnSweepRefusal(returning, reset.sweep, "beforeClean") ?? { outcome: "outcomeUnknown", reason: reset.reason };
      }
      this.quarantineGitFailure(returning, reset, "return reset failed");
      return { outcome: "outcomeUnknown", reason: reset.reason };
    }
    return this.finishReturning(returning, pool, target.value, sweepPolicy, lease?.reference ?? null, recheck,
      undefined, undefined, lease?.publish, actor, lease?.leaseOwned ? "delete" : undefined);
  }

  /** Finish the persisted return without fetching a newer target or resetting the checkout again. */
  private async resumeReturning(slot: WorktreeSlotRow, pool: WorktreePoolRow, reference: WorktreeOwnerReference,
    options: Parameters<WorktreeManager["release"]>[1] = {},
    authorizeSweep?: () => Promise<string | null>): Promise<WorktreeReleaseResult> {
    const { beforeReset, retainedUnder, requireClean, accountingOnly } = options;
    const target = slot.requestedHeadSha;
    const actor = options.actor ?? currentWorktreeActor();
    const leaseOwned = leaseOwnedSlotState();
    const policy = leaseOwned ? undefined : this.sweepPolicy(pool.gitCommonDirectory);
    if (accountingOnly && slot.returnCleanupIgnored !== null) {
      return { outcome: "refused", reason: "The interrupted reset still has cleanup to run, and exclusive access lapsed since it stopped. The slot stays unavailable and its files are kept." };
    }
    // The write-ahead already passed authorization for this lease. The same domain reference
    // can remain until the caller observes completion; the checkout still has to be empty.
    const occupancy = async () => await this.occupancyBlocker(slot.path) ?? await beforeReset?.(target ?? undefined) ?? null;
    const pending = slot.returnCleanupIgnored;
    // Only a fresh release through the exact lease may clean ordinary files.
    // Reconciliation can still complete a return whose checkout is already clean.
    const resumeCleanup = pending !== null && !authorizeSweep;
    // A return that already reset can finish selective cleanup after an opt-out.
    // The legacy clean would discard paths the original return meant to keep.
    const offPreservePaths = resumeCleanup ? this.interruptedOptOutPaths(slot, pool.gitCommonDirectory, policy) : undefined;
    const archivePaths = policy?.mode === "enforce" ? policy.preservePaths : offPreservePaths;
    if (retainedUnder && (archivePaths === undefined || retainedUnder.sha !== target ||
        JSON.stringify(retainedUnder.preservePaths) !== JSON.stringify(archivePaths))) {
      return { outcome: "refused", reason: "pool return target or dependency policy changed after local work was archived" };
    }
    const verify = async (allowPendingCleanup = false): Promise<string | null> => {
      const observed = await this.deps.git.inspect(slot.path, policy?.preservePaths ?? offPreservePaths);
      if (!observed.ok) return observed.reason;
      const checkout = observed.value;
      if (checkout.path !== slot.path || checkout.commonDirectory !== pool.gitCommonDirectory ||
          !checkout.detached || checkout.head !== target ||
          (checkout.dirty && !(allowPendingCleanup && !requireClean && checkout.trackedDirty === false))) {
        return "interrupted return failed exact verification";
      }
      return occupancy();
    };
    try {
      if (!target || !SHA.test(target)) return { outcome: "refused", reason: "interrupted return has no exact target HEAD" };
      const blocker = await verify(resumeCleanup);
      if (blocker) return { outcome: "refused", reason: blocker };
      if (resumeCleanup) {
        const outgoingIgnored: unknown = JSON.parse(pending);
        if (!Array.isArray(outgoingIgnored) || !outgoingIgnored.every(path => typeof path === "string")) {
          return { outcome: "refused", reason: "interrupted return has an invalid cleanup inventory" };
        }
        const recheck = async () => await verify(true) ?? this.sweepPolicyBlocker(pool.gitCommonDirectory, policy, offPreservePaths);
        const reset = await this.deps.git.reset(slot.path, target, this.resetOptions(slot, target, policy, retainedUnder?.omittedPaths,
          policy && (entries => this.sweepSlot(slot, pool, target, policy,
            { lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind }, "afterReset", recheck, entries)),
          { resumeCleanup: outgoingIgnored, beforeResumedCleanup: recheck, offPreservePaths }));
        if (!reset.ok) {
          if (reset.kind === "sweepRefused") {
            return this.returnSweepRefusal(slot, reset.sweep, "beforeClean") ?? { outcome: "outcomeUnknown", reason: reset.reason };
          }
          this.quarantineGitFailure(slot, reset, "return cleanup failed");
          return { outcome: "outcomeUnknown", reason: reset.reason };
        }
      }
      const beforeSweep = async () => await authorizeSweep?.() ?? await verify();
      if (accountingOnly && policy) {
        // Observe only: a file written since the reset began must not be moved by this resume.
        const residue = await this.sweepSlot(slot, pool, target, { ...policy, mode: "report-only" },
          { lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind }, "afterReset", beforeSweep);
        if (!residue.ok) return this.returnSweepRefusal(slot, residue, "afterReset") ?? { outcome: "outcomeUnknown", reason: residue.reason };
        if ("wouldSweep" in residue && residue.wouldSweep) {
          return { outcome: "refused", reason: "Ignored files appeared in the slot after its interrupted reset, while exclusive access had lapsed. The slot stays unavailable and its files are kept." };
        }
      }
      // Successful cleanup changes the archive's activity fingerprint itself.
      // Recheck occupancy before committing the return, and require the full
      // guard again if the final sweep still needs to move files.
      const beforeRelease = resumeCleanup ? () => this.occupancyBlocker(slot.path) : occupancy;
      return await this.finishReturning(slot, pool, target, policy, reference, beforeSweep, beforeRelease, offPreservePaths, options, actor,
        // A resume whose exclusive access lapsed may only observe: what appeared since is kept.
        leaseOwned ? accountingOnly ? "observe" : "delete" : undefined);
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
  }

  /**
   * Sweep what the reset target newly ignores, prove the slot exact, clean and detached, and
   * publish it available. `reference` is the lease the sweep attributes files to; a Recover has
   * none and passes no sweep policy.
   */
  private async finishReturning(returning: WorktreeSlotRow, pool: WorktreePoolRow, target: string,
    sweepPolicy: SweepPolicy | undefined, reference: WorktreeOwnerReference | null,
    recheck: () => Promise<string | null>, resumeGuard?: () => Promise<string | null>,
    offPreservePaths?: readonly string[],
    publish: Pick<NonNullable<Parameters<WorktreeManager["release"]>[1]>, "beforePublish" | "releaseReceipt"> = {},
    actor?: WorktreeHistoryActor,
    leaseOutput?: "delete" | "observe"): Promise<WorktreeReleaseResult> {
    if (leaseOutput && reference) {
      // Lease-owned slot state: everything ignored outside the prepared layer leaves with the
      // lease, while the returning row still holds it and before the slot is made available.
      const refusal = await this.returnLeaseOutput(returning, reference, leaseOutput, recheck);
      if (refusal) return refusal;
    }
    if (sweepPolicy && reference) {
      // The reset target can introduce ignore rules. Attribute those files while
      // the returning row still holds the exact lease and before making it available.
      const refusal = await this.sweepReturnSlot(returning, pool, target, sweepPolicy, reference, "afterReset", recheck);
      if (refusal) return refusal;
    }
    let inspected: Awaited<ReturnType<WorktreeGit["inspect"]>>;
    try {
      inspected = await this.deps.git.inspect(returning.path, sweepPolicy?.preservePaths ?? offPreservePaths, { capture: true });
    } catch (error) {
      const reason = bounded(String(error));
      this.quarantine(returning, "transition", "return verification failed", reason);
      return { outcome: "outcomeUnknown", reason };
    }
    const policyBlocker = this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy, offPreservePaths);
    if (policyBlocker) return { outcome: "refused", reason: policyBlocker };
    if (
      !inspected.ok ||
      inspected.value.path !== returning.path ||
      inspected.value.head !== target ||
      inspected.value.dirty ||
      inspected.value.commonDirectory !== pool.gitCommonDirectory ||
      // A slot goes back into the warm pool holding no branch, so the next acquisition
      // starts from the same shape a brand-new slot does. Proved here as well as at
      // acquisition because the two transitions are days apart in wall-clock time and
      // either one alone would let an attached slot sit in the pool looking available.
      !inspected.value.detached
    ) {
      const reason = inspected.ok ? "returned slot failed exact verification" : inspected.reason;
      this.quarantineGitFailure(returning, inspected, resumeGuard && inspected.ok ? reason : "return verification failed", reason);
      return { outcome: "outcomeUnknown", reason };
    }
    if (resumeGuard) {
      const blocker = await resumeGuard() ?? this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy, offPreservePaths);
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    if (publish.beforePublish) {
      // A guarded caller may defer publication after this point. Record that cleanup is done so
      // its replay finishes the accounting without running the reset's cleanup again.
      if (!this.store.completeReturnCleanup(returning.id, returning.version)) {
        return { outcome: "outcomeUnknown", reason: "verified return cleanup could not be recorded" };
      }
      const unpublished = await publish.beforePublish();
      if (unpublished) return { outcome: "refused", reason: unpublished };
    }
    let available: WorktreeSlotRow | null;
    try {
      available = this.store.completeRelease(
        returning.id,
        returning.version,
        target,
        this.deps.now(),
        actor,
        inspected.value.returnedInstallProof,
        publish.releaseReceipt,
      );
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!available) return { outcome: "outcomeUnknown", reason: "completed return could not be recorded" };
    this.reportCheckoutChange(dirname(available.path), "released");
    this.logSlot(available, "released", "return reset positively verified");
    this.publish();
    return { outcome: "released" };
  }

  /**
   * Recover one quarantined slot that no live owner references: run the owner-authorized reset,
   * removing a stale `index.lock` from its Git directory as the reset's last check, and the
   * slot is available. A refusal leaves the lock where it was.
   *
   * The lock goes only when no Git process has its working directory in the slot and `lsof`
   * shows nothing holding it. Work counts by the reset rule against the commit the reset
   * fetched, so ignored files the target keeps ignored and untracked are not work. An
   * operator's Recover discards work only with `allowDirty`, which its preview's dirty
   * acknowledgement grants, and with `expectedWork` it refuses a work set
   * (`worktreeResetWorkKey`) that differs from the preview's, as when the default moved.
   *
   * The automatic pass (`automatic`) never discards work. It takes only a quarantine a fresh
   * read can disprove (`automaticRecoveryCandidate`), judges the reset rule before the reset as
   * well as inside it, and judges `index.lock` only for a lock-caused quarantine, where the
   * lock must also be `INDEX_LOCK_STALE_MS` old. Any other quarantine leaves a lock alone: a
   * reset it then refuses records Git's text, which makes the slot lock-caused.
   */
  async recoverSlot(input: {
    slotId: string;
    expectedVersion?: number;
    allowDirty: boolean;
    automatic: boolean;
    expectedWork?: string;
  }): Promise<WorktreeRecoverResult> {
    if (!this.store.poolForSlot(input.slotId)) return { outcome: "refused", reason: "native slot no longer exists" };
    return this.withSlot(input.slotId, "Recover", () => this.recoverLocked(input));
  }

  private async recoverLocked(
    input: Parameters<WorktreeManager["recoverSlot"]>[0] & { repaired?: boolean },
  ): Promise<WorktreeRecoverResult> {
    const pool = this.store.poolForSlot(input.slotId);
    const slot = this.store.slot(input.slotId);
    if (!pool || !slot) return { outcome: "refused", reason: "native slot no longer exists" };
    if (slot.state !== "quarantined") return { outcome: "refused", reason: `slot is ${slot.state}, not quarantined` };
    if (input.expectedVersion !== undefined && slot.version !== input.expectedVersion) {
      return { outcome: "refused", reason: "slot changed after it was observed" };
    }
    if (slot.quarantineReason === INTERRUPTED_FORGET) return { outcome: "refused", reason: RECOVER_REFUSES_INTERRUPTED_FORGET };
    const staged = await this.stagedRepairBlocker(pool, slot);
    if (staged) return { outcome: "refused", reason: staged };
    if (input.automatic && !input.repaired && !automaticRecoveryCandidate(slot)) {
      return { outcome: "refused", reason: "automatic recovery does not clear this quarantine" };
    }
    const judgesLock = !input.automatic || lockCausedQuarantine(slot.lastError);
    const proof = await this.quarantinedSlotProof(pool, slot);
    if (typeof proof === "string") return { outcome: "refused", reason: proof };
    const { identity } = proof;

    const occupancy = (await this.withObservation(() => this.occupancy([slot.path]))).get(slot.path);
    if (judgesLock) {
      const lock = await inspectSlotIndexLock({
        slotPath: slot.path,
        commonDirectory: pool.gitCommonDirectory,
        occupancy,
        now: this.deps.now(),
        fileHolders: this.deps.fileHolders,
      });
      const lockBlocker = indexLockBlocker(lock, input.automatic);
      if (lockBlocker) {
        return lock.path === null
          ? { outcome: "refused", reason: lockBlocker }
          : { outcome: "refused", reason: lockBlocker, blocking: { kind: "lock", path: lock.path } };
      }
    }
    if (!occupancy || occupancy.status === "unknown") {
      return { outcome: "refused", reason: occupancy?.status === "unknown" ? occupancy.reason : "slot occupancy is unknown" };
    }
    if (occupancy.occupants.length > 0) {
      return { outcome: "refused", reason: "one or more processes still occupy the worktree" };
    }
    // After the lock check, never before it: the work read is Git in the slot, and it reads with
    // `--no-optional-locks` so it cannot itself take the lock it is judging. An operator's
    // Recover reads its work once the target is fetched, below.
    if (input.automatic) {
      const refusal = resetWorkRefusal(await this.slotResetWork(slot));
      if (refusal) return { outcome: "refused", ...refusal };
    }
    let removedLock: string | null = null;
    let blocking: NonNullable<WorktreeRecoveryRefusalView["blocking"]> | undefined;
    const reset = await this.resetToDefault(pool, identity, slot, async (target) => {
      // Recover's refusal keeps the plain reason: its card lists the occupants on their own lines.
      const freshBlocker = (await this.occupancyRefusal(slot.path))?.reason;
      if (freshBlocker) return { outcome: "refused", reason: freshBlocker };
      // The automatic pass read this before the fetch. The default may have moved since, and
      // this is the commit the reset moves to.
      const work = await this.resetWork(slot.path, target);
      if (input.expectedWork !== undefined && worktreeResetWorkKey(work) !== input.expectedWork) {
        return {
          outcome: "refused",
          reason: `the slot's work changed since the preview, against origin's default at ${target.slice(0, 12)}; preview Recover again`,
        };
      }
      const refusal = input.allowDirty ? null : resetWorkRefusal(work);
      if (refusal) {
        blocking = refusal.blocking;
        return { outcome: "refused", reason: refusal.reason };
      }
      if (!judgesLock) return null;
      // The lock goes last, so a refusal above leaves the slot exactly as it was. The fetch may
      // have taken a while, so the lock is judged again right before it is removed.
      const current = await this.slotIndexLockNow(slot, pool.gitCommonDirectory);
      const stillBlocked = indexLockBlocker(current, input.automatic);
      if (stillBlocked) {
        if (current.path !== null) blocking = { kind: "lock", path: current.path };
        return { outcome: "refused", reason: stillBlocked };
      }
      if (!current.exists || !current.path) return null;
      try {
        await unlink(current.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return { outcome: "refused", reason: `index.lock could not be removed: ${bounded(String(error))}` };
        }
      }
      removedLock = current.path;
      return null;
    }, currentWorktreeActor() ?? (input.automatic ? "automatic" : "operator"));
    if (reset.outcome === "released" || reset.outcome === "alreadyReleased") {
      console.log(oneLine(
        `[worktrees] recovered ${this.slotLabel(slot)}${input.automatic ? " automatically" : ""}` +
          ` from its quarantine (${slot.quarantineReason ?? "no reason recorded"})` +
          (removedLock ? `, removing a stale ${removedLock}` : ""),
      ));
      return { outcome: "recovered", removedLock };
    }
    return reset.outcome === "refused" && blocking ? { outcome: "refused", reason: reset.reason, blocking } : reset;
  }

  /** What Recover and Repair each prove before they touch a quarantined slot, or why they cannot. */
  private async quarantinedSlotProof(
    pool: WorktreePoolRow,
    slot: WorktreeSlotRow,
  ): Promise<{ identity: WorktreeRepositoryIdentity } | string> {
    const ownerBlocker = await this.recoverOwnerBlocker(slot);
    if (ownerBlocker) return ownerBlocker;
    const identity = this.identity(pool.mainCheckoutRoot);
    if (!identity || !exactSlotPath(pool, identity, slot)) return "pool repository identity can no longer be proven";
    const marker = await readWorktreePoolMarker(pool.poolPath);
    if (marker?.poolId !== pool.id) return "native pool marker is missing or does not match";
    return { identity };
  }

  /**
   * Repair one slot quarantined for its registration: apply Git's own fixes, prove the
   * registration healthy, then run automatic recovery's checks and reset, which never discard
   * work. A slot with no owner, occupant or claim whose registration already reads healthy goes
   * straight to those checks, so a repair whose recovery was refused is finished by a later pass.
   * A slot that holds work stays quarantined as `repairedHoldsWork`, for a manual Recover.
   *
   * A claim holds the slot lock for hours, so it is refused here rather than waited on.
   * Re-registration moves files, so it runs only with `reregister`, which only an operator's
   * Repair passes; `expectedCommit` is the commit its preview named.
   */
  async repairSlot(input: RepairInput): Promise<WorktreeRepairResult> {
    if (!this.store.poolForSlot(input.slotId)) return { outcome: "refused", reason: "native slot no longer exists" };
    if (this.claims.has(input.slotId)) return { outcome: "refused", reason: "a dependency claim is running in this slot" };
    return this.withSlot(input.slotId, "Repair", () => this.repairLocked(input));
  }

  private async repairLocked(input: RepairInput): Promise<WorktreeRepairResult> {
    const pool = this.store.poolForSlot(input.slotId);
    const slot = this.store.slot(input.slotId);
    if (!pool || !slot) return { outcome: "refused", reason: "native slot no longer exists" };
    if (slot.state !== "quarantined") return { outcome: "refused", reason: `slot is ${slot.state}, not quarantined` };
    if (input.expectedVersion !== undefined && slot.version !== input.expectedVersion) {
      return { outcome: "refused", reason: "slot changed after it was observed" };
    }
    if (!registrationRepairQuarantine(slot.quarantineReason)) {
      return { outcome: "refused", reason: "this quarantine is not about the slot's Git registration" };
    }
    const proof = await this.quarantinedSlotProof(pool, slot);
    if (typeof proof === "string") return { outcome: "refused", reason: proof };
    const { identity } = proof;
    const occupancy = (await this.withObservation(() => this.occupancy([slot.path]))).get(slot.path);
    if (!occupancy || occupancy.status === "unknown") {
      return { outcome: "refused", reason: occupancy?.status === "unknown" ? occupancy.reason : "slot occupancy is unknown" };
    }
    if (occupancy.occupants.length > 0) {
      return { outcome: "refused", reason: "one or more processes still occupy the worktree" };
    }
    const diagnosis = await this.readRegistration(pool, identity, slot);
    if (!diagnosis.ok) return { outcome: "outcomeUnknown", reason: diagnosis.reason };
    if (diagnosis.value.status === "refused") return { outcome: "refused", reason: diagnosis.value.reason };
    if (diagnosis.value.status === "unregistered" && !input.reregister) return { outcome: "refused", reason: UNREGISTERED_SLOT };
    if (diagnosis.value.status !== "healthy") {
      let done: string;
      if (diagnosis.value.status === "fixable") {
        const { fixes } = diagnosis.value;
        for (const [index, fix] of fixes.entries()) {
          const fixed = await this.applyRegistrationFix(identity, slot.path, fix);
          // Git's own refusal of the first fix is the one failure that changed nothing.
          if (fixed) return fixed.outcome === "refused" && index === 0 ? fixed : { ...fixed, repair: "attempted" };
        }
        done = fixes.map(describeRegistrationFix).join("; ");
      } else {
        const registered = await this.reregisterLocked(pool, identity, slot, input.expectedCommit);
        if (typeof registered !== "string") return registered;
        done = `registered its folder again at ${registered.slice(0, 12)}, keeping every file`;
      }
      const repaired = await this.readRegistration(pool, identity, slot);
      if (!repaired.ok) return { outcome: "outcomeUnknown", reason: repaired.reason, repair: "attempted" };
      if (repaired.value.status !== "healthy") {
        return { outcome: "refused", reason: "Git's repair did not leave the registration healthy", repair: "attempted" };
      }
      console.log(oneLine(`[worktrees] repaired ${this.slotLabel(slot)}: ${done}`));
    }
    const fixedRegistration = diagnosis.value.status !== "healthy";
    const recovered = await this.recoverLocked({
      slotId: slot.id,
      expectedVersion: slot.version,
      allowDirty: false,
      automatic: true,
      repaired: true,
    });
    if (recovered.outcome === "recovered") return recovered;
    if (recovered.outcome !== "refused" || !recovered.blocking || recovered.blocking.kind === "lock") {
      return fixedRegistration ? { ...recovered, repair: "proven" } : recovered;
    }
    const current = this.store.slot(slot.id);
    if (current?.version === slot.version) {
      // Already quarantined, so this is the Repair's own relabel rather than a new quarantine.
      if (this.store.requarantine(current.id, REGISTRATION_OR_IDENTITY.repairedHoldsWork, bounded(recovered.reason), this.deps.now(), current.version)) {
        this.publish();
      }
    }
    return { outcome: "heldWork", reason: recovered.reason };
  }

  /**
   * Forget one quarantined slot, the fallback when Repair refuses or cannot prove a result: delete
   * its folder, remove any registration that names its path, then delete its row. Every proof
   * Recover needs about the owner, the pool and the occupancy is taken again here, under the slot
   * lock. It records `INTERRUPTED_FORGET` before its first delete, so a delete that stops partway,
   * or a restart during it, leaves a slot that still offers Forget even once the `.git` file a cause
   * was read from is gone, and it can always be finished. It never runs without an operator: no pass
   * calls this, because it discards whatever the folder holds.
   */
  async forgetSlot(input: { slotId: string; expectedVersion?: number }): Promise<WorktreeForgetResult> {
    if (!this.store.poolForSlot(input.slotId)) return { outcome: "refused", reason: "native slot no longer exists" };
    if (this.claims.has(input.slotId)) return { outcome: "refused", reason: "a dependency claim is running in this slot" };
    return this.withSlot(input.slotId, "Forget", () => this.forgetLocked(input));
  }

  private async forgetLocked(input: { slotId: string; expectedVersion?: number }): Promise<WorktreeForgetResult> {
    const pool = this.store.poolForSlot(input.slotId);
    const slot = this.store.slot(input.slotId);
    if (!pool || !slot) return { outcome: "refused", reason: "native slot no longer exists" };
    if (slot.state !== "quarantined") return { outcome: "refused", reason: `slot is ${slot.state}, not quarantined` };
    if (input.expectedVersion !== undefined && slot.version !== input.expectedVersion) {
      return { outcome: "refused", reason: "slot changed after it was observed" };
    }
    const proof = await this.quarantinedSlotProof(pool, slot);
    if (typeof proof === "string") return { outcome: "refused", reason: proof };
    const { identity } = proof;
    const read = await this.readForgetFacts(pool, identity, slot);
    if (!read.ok) return { outcome: "outcomeUnknown", reason: read.reason };
    const { cause, occupancy } = read.value;
    if (cause === null) return { outcome: "refused", reason: "this slot has a way out that keeps its folder" };
    if (occupancy.status === "unknown") return { outcome: "refused", reason: occupancy.reason };
    if (occupancy.occupants.length > 0) {
      return { outcome: "refused", reason: "one or more processes still occupy the worktree" };
    }
    // The path is proven against the pool as spelled, so a symlinked parent is what is left.
    const parent = await realpath(dirname(slot.path)).catch(() => null);
    if (parent !== null && parent !== dirname(slot.path)) {
      return { outcome: "refused", reason: `${dirname(slot.path)} resolves outside its pool` };
    }
    // The cause replaces `last_error`, so an old lock error cannot make what is left a candidate for
    // automatic recovery.
    const intent = this.store.requarantine(slot.id, INTERRUPTED_FORGET, bounded(cause), this.deps.now(), slot.version, "operator");
    if (!intent) return { outcome: "refused", reason: "slot changed after it was observed" };
    this.publish();
    try {
      await this.deps.removeTree(slot.path);
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: `the slot's folder could not be removed: ${bounded(String(error))}` };
    }
    // Only now: Git refuses to remove a registration whose folder it can no longer validate, and
    // accepts one whose folder is gone. It also lists a path through whatever stood there, so the
    // listing that decides this is taken with the path empty. One naming another path is that
    // checkout's, and stays.
    const naming = await this.registrationsNaming(identity, slot.path);
    if (!naming.ok) return { outcome: "outcomeUnknown", reason: naming.reason };
    for (let index = 0; index < naming.value.length; index += 1) {
      let removed: Awaited<ReturnType<WorktreeGit["remove"]>>;
      try {
        removed = await this.deps.git.remove(identity, slot.path, "locked");
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!removed.ok) return { outcome: "outcomeUnknown", reason: removed.reason };
    }
    const after = await this.registrationsNaming(identity, slot.path);
    if (!after.ok) return { outcome: "outcomeUnknown", reason: after.reason };
    if (after.value.length > 0) return { outcome: "outcomeUnknown", reason: "Git still lists a registration for the slot's path" };
    if (!this.store.forget(intent.id, intent.version, this.deps.now())) {
      return { outcome: "outcomeUnknown", reason: "the forgotten slot's row could not be settled" };
    }
    console.log(oneLine(`[worktrees] forgot ${this.slotLabel(slot)}: ${cause}`));
    this.publish();
    return { outcome: "forgotten" };
  }

  /**
   * Register an unregistered slot's folder again, keeping every file in it: move its entries to
   * repair staging on the same volume, `repair.json` first; add the registration with no
   * checkout; move every entry but the old `.git` back; then read the index from `HEAD`. Returns
   * the commit it registered at, or why it stopped. A failure before Git ran puts everything
   * back. One after it leaves whatever could not move back staged, and the next reconcile
   * finishes it from `repair.json`, as it does for a restart.
   */
  private async reregisterLocked(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
    expectedCommit: string | undefined,
  ): Promise<string | Extract<WorktreeRepairResult, { outcome: "refused" | "outcomeUnknown" }>> {
    const target = await this.readReregistrationTarget(identity, slot);
    if (!target.ok) return { outcome: target.outcomeUnknown ? "outcomeUnknown" : "refused", reason: target.reason };
    const { commit } = target.value;
    if (expectedCommit !== undefined && commit !== expectedCommit) {
      return { outcome: "refused", reason: "the commit to register at changed since the preview; preview Repair again" };
    }
    const root = repairStagingRoot(pool.poolPath);
    try {
      // The path is proven against the pool as spelled, so a symlinked parent is what is left.
      if ((await realpath(dirname(slot.path))) !== dirname(slot.path)) {
        return { outcome: "refused", reason: `${dirname(slot.path)} resolves outside its pool` };
      }
      await mkdir(root, { recursive: true });
      if ((await realpath(root)) !== resolve(root)) return { outcome: "refused", reason: `${root} resolves outside its pool` };
      // A rename is what keeps the install's inodes, and it only stays one on the same volume.
      if ((await stat(root)).dev !== (await stat(slot.path)).dev) {
        return { outcome: "refused", reason: `${root} is not on the slot's volume, so its files cannot be moved aside in place` };
      }
    } catch (error) {
      return { outcome: "refused", reason: `repair staging could not be prepared: ${bounded(String(error))}` };
    }
    const id = this.deps.randomId();
    const staging = join(root, id);
    this.liveRepairStaging.add(id);
    try {
      try {
        await stageSlotEntries(staging, { slotId: slot.id, path: slot.path, commit, startedAt: this.deps.now() });
      } catch (error) {
        const reason = `the slot's files could not be moved aside: ${bounded(String(error))}`;
        return (await this.unstage(staging, slot.path)) ? { outcome: "refused", reason } : { outcome: "outcomeUnknown", reason };
      }
      let added: GitResult<void>;
      try {
        added = await this.deps.git.add(identity, slot.path, commit, { checkout: false });
      } catch (error) {
        added = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
      }
      // Whatever Git did, the files go back: the old `.git` only when Git wrote no new one.
      if (!(await this.unstage(staging, slot.path))) {
        return {
          outcome: "outcomeUnknown",
          reason: `some of the slot's files are still in ${staging}; the next reconcile moves them back`,
          repair: "attempted",
        };
      }
      if (!added.ok) {
        // Git's own refusal wrote nothing, so the folder is exactly as it was.
        return added.outcomeUnknown
          ? { outcome: "outcomeUnknown", reason: added.reason, repair: "attempted" }
          : { outcome: "refused", reason: added.reason };
      }
      let indexed: GitResult<void>;
      try {
        indexed = await this.deps.git.readIndex(slot.path);
      } catch (error) {
        indexed = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
      }
      if (!indexed.ok) return { outcome: "outcomeUnknown", reason: indexed.reason, repair: "attempted" };
      return commit;
    } finally {
      this.liveRepairStaging.delete(id);
    }
  }

  /** Move a re-registration's staged entries back and drop its staging. False when any is left. */
  private async unstage(staging: string, slotPath: string): Promise<boolean> {
    try {
      const left = await restoreStagedEntries(staging, slotPath);
      if (left.length > 0) {
        console.warn(oneLine(`[worktrees] ${slotPath} already holds ${left.join(", ")}, so the staged copies stay in ${staging}`));
        return false;
      }
      await removeTree(staging);
      return true;
    } catch (error) {
      console.warn(oneLine(`[worktrees] staged files could not all be moved back to ${slotPath}: ${bounded(String(error))}`));
      return false;
    }
  }

  /**
   * Why this slot's install is incomplete because some of its files are still in repair staging,
   * or null when no `repair.json` names it. A registration Git finished reads healthy even while
   * files are staged, so this, not the registration, is what keeps a reset away from it until
   * reconcile can move them back.
   */
  private async stagedRepairBlocker(pool: WorktreePoolRow, slot: WorktreeSlotRow): Promise<string | null> {
    let staged: Awaited<ReturnType<typeof stagedRepairs>>;
    try {
      staged = await stagedRepairs(pool.poolPath);
    } catch (error) {
      return `repair staging could not be read, so the slot's files may not all be in place: ${bounded(String(error))}`;
    }
    const naming = staged.find((repair) => repair.status === "intent" && repair.intent.slotId === slot.id);
    return naming
      ? `some of the slot's files are still in ${naming.directory}, which reconcile moves back only once nothing in the slot has the same name`
      : null;
  }

  /**
   * The commit an unregistered slot is registered again at: the HEAD it last recorded, while the
   * repository still holds it, or else the pool's default as last fetched.
   */
  private async readReregistrationTarget(
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
  ): Promise<GitResult<{ commit: string; source: "recorded" | "default" }>> {
    try {
      if (slot.currentHeadSha) {
        const held = await this.deps.git.hasCommit(identity, slot.currentHeadSha);
        if (!held.ok) return held;
        if (held.value) return { ok: true, value: { commit: slot.currentHeadSha, source: "recorded" } };
      }
      const fallback = await this.deps.git.observedDefaultSha(identity);
      if (!fallback.ok) return { ...fallback, reason: `origin's default could not be read: ${fallback.reason}` };
      return { ok: true, value: { commit: fallback.value, source: "default" } };
    } catch (error) {
      return { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
  }

  /** What re-registering this slot would register it at, for Repair's preview. Null when the pool cannot be proven. */
  async slotReregistrationTarget(slot: WorktreeSlotRow): Promise<GitResult<{ commit: string; source: "recorded" | "default" }> | null> {
    const pool = this.store.poolForSlot(slot.id);
    const identity = pool ? this.identity(pool.mainCheckoutRoot) : null;
    if (!pool || !identity) return null;
    return this.readReregistrationTarget(identity, slot);
  }

  /** The Git registrations that name this path, from a fresh listing. */
  private async registrationsNaming(identity: WorktreeRepositoryIdentity, path: string): Promise<GitResult<WorktreeRegistration[]>> {
    let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      listed = await this.deps.git.list(identity);
    } catch (error) {
      return { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (!listed.ok) return listed;
    return { ok: true, value: registrationsFor(listed.value, path) };
  }

  /** The facts Forget judges, the occupancy first, because its own Git reads have this cwd. */
  private async readForgetFacts(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
  ): Promise<GitResult<SlotForgetFacts>> {
    const occupancy = (await this.withObservation(() => this.occupancy([slot.path]))).get(slot.path) ??
      { status: "unknown" as const, reason: "slot occupancy is unknown" };
    const naming = await this.registrationsNaming(identity, slot.path);
    if (!naming.ok) return naming;
    const stat = await lstat(slot.path).catch(() => null);
    const directory = Boolean(stat?.isDirectory());
    let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>> | null = null;
    if (directory) {
      try {
        inspection = await this.deps.git.inspect(slot.path);
      } catch {
        inspection = null;
      }
    }
    return {
      ok: true,
      value: {
        cause: await forgetCause({
          slotPath: slot.path,
          quarantineReason: slot.quarantineReason,
          commonDirectory: pool.gitCommonDirectory,
          registration: naming.value[0] ?? null,
          inspection: inspection?.ok === true ? inspection.value : null,
        }),
        present: stat !== null,
        directory,
        registrations: naming.value.length,
        locked: naming.value.some((registration) => registration.locked),
        occupancy,
      },
    };
  }

  /** What Forget would act on now, for its preview. Null when the pool cannot be proven. */
  async slotForgetFacts(slot: WorktreeSlotRow): Promise<GitResult<SlotForgetFacts> | null> {
    const pool = this.store.poolForSlot(slot.id);
    const identity = pool ? this.identity(pool.mainCheckoutRoot) : null;
    if (!pool || !identity) return null;
    return this.readForgetFacts(pool, identity, slot);
  }

  /** Which of Git's fixes this slot needs, from a fresh listing. */
  private async readRegistration(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
  ): Promise<GitResult<RegistrationDiagnosis>> {
    let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      listed = await this.deps.git.list(identity);
    } catch (error) {
      return { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (!listed.ok) return listed;
    return {
      ok: true,
      value: await diagnoseRegistration({
        slotPath: slot.path,
        commonDirectory: pool.gitCommonDirectory,
        registration: registrationFor(listed.value, slot.path),
      }),
    };
  }

  /** Run one of Git's fixes. Null when it reported success. */
  private async applyRegistrationFix(
    identity: WorktreeRepositoryIdentity,
    path: string,
    fix: RegistrationFix,
  ): Promise<Extract<WorktreeRepairResult, { outcome: "refused" | "outcomeUnknown" }> | null> {
    let result: Awaited<ReturnType<WorktreeGit["repair"]>>;
    try {
      result = fix === "unlock"
        ? await this.deps.git.unlock(identity, path)
        : await this.deps.git.repair(identity, fix === "repairPath" ? path : undefined);
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (result.ok) return null;
    return { outcome: result.outcomeUnknown ? "outcomeUnknown" : "refused", reason: result.reason };
  }

  /**
   * What Repair would do to this slot now, for its preview, or the read that failed, which says
   * nothing about the slot. Null when the pool cannot be proven.
   */
  async slotRegistrationDiagnosis(slot: WorktreeSlotRow): Promise<GitResult<RegistrationDiagnosis> | null> {
    const pool = this.store.poolForSlot(slot.id);
    const identity = pool ? this.identity(pool.mainCheckoutRoot) : null;
    if (!pool || !identity) return null;
    return this.readRegistration(pool, identity, slot);
  }

  /**
   * Why a live owner still has a claim on this quarantined slot, or null when none does. Both
   * the active identity and the last-released one count, and unknown ownership is never
   * read as absence.
   */
  private async recoverOwnerBlocker(slot: WorktreeSlotRow): Promise<string | null> {
    for (const reference of [activeReference(slot), lastReference(slot)]) {
      if (reference === null) continue;
      if (reference === "invalid") return "the slot's lease identity is incomplete";
      try {
        if (await this.ownerReferenced(reference)) return `a live ${reference.owner.kind} owner references this slot`;
      } catch (error) {
        return `domain ownership is unknown: ${bounded(String(error))}`;
      }
    }
    return null;
  }

  /** The slot's `index.lock` as it stands now, with a fresh occupancy read. */
  private async slotIndexLockNow(slot: WorktreeSlotRow, commonDirectory: string): Promise<SlotIndexLock> {
    return inspectSlotIndexLock({
      slotPath: slot.path,
      commonDirectory,
      occupancy: (await this.withObservation(() => this.occupancy([slot.path]))).get(slot.path),
      now: this.deps.now(),
      fileHolders: this.deps.fileHolders,
    });
  }

  /** What Recover's preview names about a slot's `index.lock`, read the way Recover reads it. */
  slotIndexLock(slot: WorktreeSlotRow, commonDirectory: string, occupancy: WorktreeOccupancy): Promise<SlotIndexLock> {
    return inspectSlotIndexLock({
      slotPath: slot.path,
      commonDirectory,
      occupancy,
      now: this.deps.now(),
      fileHolders: this.deps.fileHolders,
    });
  }

  /**
   * What a reset of this slot would discard: the reset rule against origin's default, fetched
   * now, which is the commit the reset moves to. Recover's preview names each entry, and every
   * reset judges this again once it has fetched its own target.
   */
  async slotResetWork(slot: WorktreeSlotRow): Promise<WorktreeResetWork> {
    const pool = this.store.poolForSlot(slot.id);
    const identity = pool ? this.identity(pool.mainCheckoutRoot) : null;
    if (!identity) return { status: "unknown", reason: "pool repository identity can no longer be proven" };
    let target: Awaited<ReturnType<WorktreeGit["fetchDefaultSha"]>>;
    try {
      target = await this.deps.git.fetchDefaultSha(identity);
    } catch (error) {
      return { status: "unknown", reason: bounded(String(error)) };
    }
    if (!target.ok) return { status: "unknown", reason: `origin's default could not be fetched: ${target.reason}` };
    return this.resetWork(slot.path, target.value);
  }

  private resetWork(path: string, targetCommit: string): Promise<WorktreeResetWork> {
    return worktreeResetWork(path, { targetCommit, execute: trackedRun });
  }

  /**
   * Why a reset of the pool slot at `path` would lose something, in words, or null: its first
   * entry by the reset rule. With `target`, the commit a release's `beforeReset` was given,
   * the answer is about that reset. Without one it is against the last fetched default and
   * reaches no network: a settled task's startup check runs inside the cleanup queue, where a
   * fetch would stand in front of retention, and the reset judges again once it has fetched.
   * A checkout with no local default ref says nothing about the slot, so that is left to the
   * reset too, which asks the remote.
   */
  async slotResetBlocker(path: string, target?: string): Promise<string | null> {
    const slot = this.store.slotByPath(path);
    if (!slot) return "native slot no longer exists";
    const work = await this.resetWorkAgainst(slot, target);
    if (work === null || work.status === "clean") return null;
    return work.status === "unknown" ? work.reason : describeWorktreeResetWork(work.entries[0]!);
  }

  /**
   * Fork (slot resilience, decided in the 2026-12-02 sync): the ignored files a reset of the pool
   * slot at `path` to `target` would overwrite, by the reset rule, or null. Upstream's automatic
   * return of a finished task's slots (#1864) lets every ignored file through
   * (`ignoredFiles: "allow"`) and archives its tracked and untracked work itself, so this asks
   * the reset rule only about the ignored entries it would lose: one the target tracks, or no
   * longer ignores. Regenerable directories and every other ignored cache still pass.
   */
  async slotIgnoredResetBlocker(path: string, target: string): Promise<string | null> {
    const slot = this.store.slotByPath(path);
    if (!slot) return "native slot no longer exists";
    const work = await worktreeResetWork(slot.path, { targetCommit: target, execute: trackedRun, ignoredOnly: true });
    if (work.status === "clean") return null;
    return work.status === "unknown" ? work.reason : describeWorktreeResetWork(work.entries[0]!);
  }

  /** The reset rule against `target`, else the last fetched default; null when there is none here. */
  private async resetWorkAgainst(slot: WorktreeSlotRow, target: string | undefined): Promise<WorktreeResetWork | null> {
    if (target !== undefined) return this.resetWork(slot.path, target);
    const pool = this.store.poolForSlot(slot.id);
    const identity = pool ? this.identity(pool.mainCheckoutRoot) : null;
    if (!identity) return { status: "unknown", reason: "pool repository identity can no longer be proven" };
    let observed: Awaited<ReturnType<WorktreeGit["observedDefaultSha"]>>;
    try {
      observed = await this.deps.git.observedDefaultSha(identity);
    } catch (error) {
      return { status: "unknown", reason: bounded(String(error)) };
    }
    if (!observed.ok) {
      return observed.outcomeUnknown
        ? { status: "unknown", reason: `origin's default could not be read: ${observed.reason}` }
        : null;
    }
    return this.resetWork(slot.path, observed.value);
  }

  /** The last automatic-recovery refusal of this slot's current quarantine, or null. */
  recoveryRefusal(slot: WorktreeSlotRow): WorktreeRecoveryRefusalView | null {
    const recorded = this.recoveryRefusals.get(slot.id);
    return slot.state === "quarantined" && recorded?.version === slot.version ? recorded.refusal : null;
  }

  /**
   * The automatic half of Recover, once per maintenance pass: every quarantine a fresh read can
   * disprove is retried with `automatic`, so only a slot with no owner, no process and no work
   * by the reset rule comes back, keeping its warm install. A refusal, and a read that failed
   * before the reset began, leave the slot exactly as it was, for the operator's Recover. A
   * quarantine about the slot's registration takes Repair instead, which runs Git's own fixes
   * first and the same checks after.
   */
  async recoverQuarantines(): Promise<void> {
    const candidates = this.store.slots().filter((slot) =>
      slot.state === "quarantined" && !this.claims.has(slot.id) && automaticRepairOrRecoverCandidate(slot));
    // A slot that is no longer a candidate keeps no refusal: it left that quarantine, or is gone.
    const ids = new Set(candidates.map((slot) => slot.id));
    for (const id of this.recoveryRefusals.keys()) if (!ids.has(id)) this.recoveryRefusals.delete(id);
    for (const id of this.recoveryFailures.keys()) if (!ids.has(id)) this.recoveryFailures.delete(id);
    for (const slot of candidates) {
      if (this.stopped) return;
      const startedAt = this.deps.now();
      const repairing = registrationRepairQuarantine(slot.quarantineReason);
      const result = repairing
        ? await this.repairSlot({ slotId: slot.id, expectedVersion: slot.version })
        : await this.recoverSlot({
          slotId: slot.id,
          expectedVersion: slot.version,
          allowDirty: false,
          automatic: true,
        });
      const priorFailure = this.recoveryFailures.get(slot.id);
      this.recoveryFailures.delete(slot.id);
      const settled = this.recoverySettled(slot.id, slot.version, result);
      // An unknown outcome that moved no version is the card's refusal, whatever History calls it.
      const untouched = result.outcome === "outcomeUnknown" && this.store.slot(slot.id)?.version === slot.version;
      if (result.outcome === "refused" || untouched) {
        const prior = this.recoveryRefusals.get(slot.id);
        const refusal = {
          at: this.deps.now(),
          reason: result.reason,
          blocking: result.outcome === "refused" ? result.blocking ?? null : null,
        };
        this.recoveryRefusals.set(slot.id, { version: slot.version, refusal });
        // The card shows the refusal, so a new one reaches it, and so does the log; the same
        // one repeated on a later pass reaches neither.
        if (prior?.version !== slot.version || prior.refusal.reason !== refusal.reason ||
          prior.refusal.blocking?.path !== refusal.blocking?.path) {
          this.recordAutomaticOperation(slot.id, repairing, settled, startedAt);
          this.publish();
          console.warn(oneLine(
            `[worktrees] automatic recovery of ${this.slotLabel(slot)} refused: ${refusal.reason}` +
              (refusal.blocking ? ` (blocked by ${refusal.blocking.path})` : ""),
          ));
        }
        continue;
      }
      this.recoveryRefusals.delete(slot.id);
      if (settled.outcome === "failed") {
        console.warn(`[worktrees] automatic recover of slot ${slot.ordinal} did not finish: ${settled.reason}`);
        this.recoveryFailures.set(slot.id, settled.reason);
        if (priorFailure === settled.reason) continue;
      }
      this.recordAutomaticOperation(slot.id, repairing, settled, startedAt);
      this.publish();
    }
  }

  /**
   * What a Recover or Repair of a slot at `version` came to, whoever ran it. An unknown outcome
   * that moved no version never reached the reset: its read failed and the slot is as it was,
   * so it reads as a refusal. Git's fixes change the registration and no version, so a Repair
   * that ran one says so itself, and never reads as a refusal.
   */
  recoverySettled(slotId: string, version: number | null, result: WorktreeRepairResult): WorktreeOperationSettled {
    switch (result.outcome) {
      case "recovered":
        return { outcome: "done", reason: null };
      case "heldWork":
        return {
          outcome: "partial",
          reason: `The registration is repaired, and the slot stays quarantined for its work: ${result.reason}`,
        };
      case "refused":
      case "outcomeUnknown":
        if (result.repair === "proven") {
          return {
            outcome: "partial",
            reason: `The registration is repaired, and the slot's recovery did not finish: ${result.reason}`,
          };
        }
        if (result.repair === "attempted") return { outcome: "failed", reason: result.reason };
        return {
          outcome: result.outcome === "refused" || this.store.slot(slotId)?.version === version ? "refused" : "failed",
          reason: result.reason,
        };
    }
  }

  /**
   * One slot's entry for an automatic Recover or Repair. A pass that repeats a refusal or an
   * unknown outcome does not reach this, so retention keeps what happened instead of a 5-minute
   * heartbeat.
   */
  private recordAutomaticOperation(
    slotId: string,
    repairing: boolean,
    settled: WorktreeOperationSettled,
    startedAt: number,
  ): void {
    const at = this.deps.now();
    this.recordOperation(slotId, {
      ...settled,
      at,
      operation: repairing ? "repair" : "recover",
      actor: "automatic",
      durationMs: at - startedAt,
    });
  }

  /** The record of an operation that already happened, so losing it never changes that result. */
  recordOperation(slotId: string, entry: WorktreeOperationEntry): void {
    try {
      this.store.recordOperation(slotId, entry);
    } catch (error) {
      console.warn(`[worktrees] a finished operation's history entry was lost: ${bounded(String(error))}`);
    }
  }

  async reconcile(): Promise<void> {
    await this.runChangeBatch(async () => {
      for (const pool of this.store.pools()) {
        await this.reconcilePool(pool);
      }
    }, false);
  }

  /**
   * Remove `<pool>/.seed-staging`, which a daemon from before dependency seeding was removed may
   * have left behind after a crash. It needs none of the pool's Git or marker proofs, because it
   * touches no checkout, and it runs only when the pool's durable directory lies inside this
   * daemon's pools directory and the staging root is a real directory there, never a symlink
   * out of it.
   */
  private async removeLegacySeedStaging(pool: WorktreePoolRow): Promise<void> {
    const root = join(pool.poolPath, LEGACY_SEED_STAGING_DIRECTORY);
    try {
      const stat = await lstat(root).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
        throw error;
      });
      if (!stat?.isDirectory()) return;
      // The pool's durable path is physical (its identity resolves the pools directory's parent),
      // so it is compared with the pools directory spelled the same way.
      const poolsDirectory = join(await realpath(dirname(this.deps.poolsDirectory)), basename(this.deps.poolsDirectory));
      if (!pathContains(poolsDirectory, pool.poolPath) || resolve(pool.poolPath) === poolsDirectory) return;
      if ((await realpath(root)) !== resolve(root)) return;
      await removeTree(root);
    } catch (error) {
      console.warn(`[worktrees] leftover seed staging in ${pool.poolPath} could not be removed: ${bounded(String(error))}`);
    }
  }

  /**
   * Whether `root` is a staging root this daemon may touch: the pool's durable directory lies
   * inside its pools directory, and `root` is a real directory there, never a symlink out of it.
   */
  private async ownStagingRoot(pool: WorktreePoolRow, root: string): Promise<boolean> {
    // The pool's durable path is physical (its identity resolves the pools directory's parent),
    // so it is compared with the pools directory spelled the same way.
    const poolsDirectory = join(await realpath(dirname(this.deps.poolsDirectory)), basename(this.deps.poolsDirectory));
    if (!pathContains(poolsDirectory, pool.poolPath) || resolve(pool.poolPath) === poolsDirectory) return false;
    const entry = await lstat(root).catch(() => null);
    return Boolean(entry?.isDirectory()) && (await realpath(root)) === resolve(root);
  }

  /**
   * Finish every re-registration a restart or a failure cut off, before anything reads the pool's
   * slots: move each staged entry back into the slot `repair.json` names, keeping the `.git` Git
   * wrote if it got that far, and fill that registration's index if it never did. Staging with no
   * intent holds nothing of a slot's, so it goes the way leftover seed staging does. An intent
   * that names no slot of this pool, or cannot be read, is left where it is and logged: its
   * files are a slot's, and nothing here may guess whose.
   */
  private async finishCutOffRepairs(pool: WorktreePoolRow): Promise<void> {
    const root = repairStagingRoot(pool.poolPath);
    let staged: Awaited<ReturnType<typeof stagedRepairs>>;
    try {
      if (!(await this.ownStagingRoot(pool, root))) return;
      staged = await stagedRepairs(pool.poolPath);
    } catch (error) {
      console.warn(`[worktrees] repair staging in ${pool.poolPath} could not be read: ${bounded(String(error))}`);
      return;
    }
    for (const repair of staged) {
      if (this.liveRepairStaging.has(repair.id)) continue;
      if (repair.status === "noIntent") {
        await removeTree(repair.directory).catch((error) =>
          console.warn(`[worktrees] leftover repair staging ${repair.directory} could not be removed: ${bounded(String(error))}`));
        continue;
      }
      if (repair.status === "unreadable") {
        console.warn(oneLine(`[worktrees] repair staging ${repair.directory} is left in place: ${repair.reason}`));
        continue;
      }
      const { intent } = repair;
      const slot = this.store.slot(intent.slotId);
      if (slot?.poolId !== pool.id || slot.path !== intent.path || !pathContains(pool.poolPath, slot.path)) {
        console.warn(oneLine(`[worktrees] repair staging ${repair.directory} names no slot at ${intent.path}, so it is left in place`));
        continue;
      }
      // Skipped, never waited on, for the reason the per-slot pass skips them; the next pass retries.
      if (this.claims.has(slot.id)) continue;
      const releaseSlot = await this.acquireSlotLock(slot.id, "reconciliation");
      try {
        if ((await realpath(dirname(slot.path))) !== dirname(slot.path)) {
          console.warn(oneLine(`[worktrees] repair staging ${repair.directory} is left in place: ${dirname(slot.path)} resolves outside its pool`));
          continue;
        }
        if (!(await this.unstage(repair.directory, slot.path))) continue;
        const administrative = await slotGitDirectory(slot.path, pool.gitCommonDirectory);
        // Only a registration Git finished writing: an old `.git` names one that is gone.
        if (administrative && existsSync(join(administrative, "HEAD")) && !existsSync(join(administrative, "index"))) {
          const indexed = await this.deps.git.readIndex(slot.path).catch((error: unknown) =>
            ({ ok: false as const, reason: bounded(String(error)) }));
          if (!indexed.ok) console.warn(oneLine(`[worktrees] ${this.slotLabel(slot)}'s index could not be read from HEAD: ${indexed.reason}`));
        }
        console.log(oneLine(`[worktrees] finished a re-registration of ${this.slotLabel(slot)} that was cut off: its files are back in place`));
      } catch (error) {
        console.warn(oneLine(`[worktrees] a cut-off re-registration of ${this.slotLabel(slot)} could not be finished: ${bounded(String(error))}`));
      } finally {
        releaseSlot();
      }
    }
  }

  /**
   * Positive evidence, under the caller's slot lock, that the slot is no Git worktree any more:
   * a registration list that answered does not name it, and what is on disk proves it is not
   * one. Any failure is null, which authorizes nothing.
   */
  private async orphanEvidence(
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
  ): Promise<SlotOrphanEvidence | null> {
    try {
      const listed = await this.deps.git.list(identity);
      if (!listed.ok || registrationFor(listed.value, slot.path)) return null;
    } catch {
      return null;
    }
    return observeSlotOrphan(slot.path);
  }

  private async releaseOrphanedLocked(
    slot: WorktreeSlotRow,
    lease: NativeWorktreeLease,
    orphaned: SlotOrphanEvidence,
    options: Parameters<WorktreeManager["release"]>[1] = {},
  ): Promise<WorktreeReleaseResult> {
    if (orphaned === "unregistered") {
      const blocker = await this.occupancyBlocker(slot.path);
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    const policyBlocker = await options.beforeReset?.();
    if (policyBlocker) return { outcome: "refused", reason: policyBlocker };
    let released: WorktreeSlotRow | null;
    try {
      released = this.store.releaseOrphaned(
        slot.id,
        slot.version,
        { leaseId: lease.leaseId, ownerKind: lease.owner.kind, ownerKey: lease.owner.key },
        ORPHANED_SLOT_REASON,
        this.deps.now(),
      );
    } catch (error) {
      // The write's outcome is unknown after a throw, exactly as on the reset path.
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!released) return { outcome: "outcomeUnknown", reason: "orphaned slot release lost its compare-and-swap" };
    this.logSlot(slot, "orphan_released", "lease released without a reset; the slot's files are kept in quarantine", orphaned);
    this.publish();
    return { outcome: "released" };
  }

  /**
   * `removeSlot` for a slot the registration list positively does not name. Git cannot remove
   * what it does not know, so an `unregistered` directory is deleted here, and only once the
   * operator has acknowledged that nothing in it can be verified. An `absent` slot has nothing
   * on disk and only its row goes.
   */
  private async removeOrphanLocked(
    slot: WorktreeSlotRow,
    allowUnverifiable: boolean,
    [active, prior]: [WorktreeOwnerReference | null, WorktreeOwnerReference | null],
    ownershipBlocker: () => Promise<WorktreeRemoveResult | null>,
    refuseMounts = false,
  ): Promise<WorktreeRemoveResult> {
    const orphaned = await observeSlotOrphan(slot.path);
    if (!orphaned) return { outcome: "refused", reason: "slot has no safe Git worktree registration" };
    if (orphaned === "unregistered") {
      if (!allowUnverifiable) {
        return { outcome: "refused", reason: "Git no longer recognizes this slot, so its files cannot be verified before deletion" };
      }
      if (!(await physicalDirectory(slot.path))) {
        return { outcome: "refused", reason: ORPHAN_NOT_PHYSICAL };
      }
    }
    // Same order as a registered removal: mounts, ownership, then occupancy as the last awaited
    // check, then the store re-proves ownership atomically with the prune intent.
    const mounted = refuseMounts ? await this.mountBlocker(slot.path) : null;
    if (mounted) return { outcome: "refused", reason: mounted };
    const finalOwnershipBlocker = await ownershipBlocker();
    if (finalOwnershipBlocker) return finalOwnershipBlocker;
    if (orphaned === "unregistered") {
      const blocker = await this.occupancyBlocker(slot.path);
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    let pruning: WorktreeSlotRow | null;
    try {
      pruning = this.store.markPruning(slot.id, slot.version, this.deps.now(),
        [active, prior].filter((reference) => reference !== null),
        active
          ? { leaseId: active.leaseId, ownerKind: active.owner.kind, ownerKey: active.owner.key }
          : undefined)?.slot ?? null;
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: `prune ownership transaction failed: ${bounded(String(error))}` };
    }
    if (!pruning) return { outcome: "conflict", reason: "slot or domain ownership changed before prune intent" };
    this.publish();
    if (orphaned === "unregistered") {
      // The occupancy read and the intent write both took time. Prove it once more at the
      // boundary: a `.git` link that reappeared means somebody made it a worktree again.
      if ((await observeSlotOrphan(slot.path)) !== "unregistered") {
        this.quarantine(pruning, "transition", "orphaned slot changed before its removal");
        return { outcome: "outcomeUnknown", reason: "orphaned slot changed before its removal" };
      }
      if (!(await physicalDirectory(slot.path))) {
        this.quarantine(pruning, "transition", ORPHAN_NOT_PHYSICAL);
        return { outcome: "outcomeUnknown", reason: ORPHAN_NOT_PHYSICAL };
      }
      // A process may have entered while those reads awaited. Occupancy is the last awaited
      // check before the delete, as it is everywhere else.
      const occupied = await this.occupancyBlocker(slot.path);
      if (occupied) {
        this.quarantine(pruning, "transition", "orphaned slot was occupied before its removal", occupied);
        return { outcome: "outcomeUnknown", reason: occupied };
      }
      try {
        // Never `fs.rm`: under Electron it cannot delete the `default_app.asar` a checkout with
        // dependencies installed holds, and the slot is quarantined for good. See `removeTree`.
        await removeTree(slot.path, { allowMissing: false });
      } catch (error) {
        this.quarantine(pruning, "transition", "orphaned slot removal failed", bounded(String(error)));
        return { outcome: "outcomeUnknown", reason: `orphaned slot removal failed: ${bounded(String(error))}` };
      }
    }
    // `existsSync` follows links, so a dangling one would read as gone. Only `lstat` answering
    // ENOENT proves nothing is left at the path.
    if (!(await pathAbsent(slot.path))) {
      this.quarantine(pruning, "transition", "orphaned slot removal could not be verified");
      return { outcome: "outcomeUnknown", reason: "orphaned slot removal could not be verified" };
    }
    if (!this.store.removePruned(pruning.id, pruning.version, this.deps.now(), "operator")) {
      return { outcome: "outcomeUnknown", reason: "removed slot row could not be settled" };
    }
    this.reportCheckoutChange(dirname(slot.path), "removed");
    this.logSlot(slot, "orphan_removed", "operator destroyed a slot Git no longer recognizes", orphaned);
    this.publish();
    return { outcome: "removed" };
  }

  /** Read-only proof for the preview. Execution repeats it under the same slot lock. */
  async previewQuarantineRecovery(slotId: string) {
    const release = await this.acquireSlotLock(slotId, "Recover");
    try {
      const slot = this.store.slot(slotId);
      const pool = slot && this.store.pool(slot.poolId);
      if (!slot || !pool) return null;
      return { slot, ...await this.proveQuarantineRecovery(pool, slot) };
    } finally { release(); }
  }

  /** Called only after WorktreeOperations has claimed and revalidated an operator token. */
  async recoverQuarantineForOperator(slotId: string, expectedVersion: number): Promise<void> {
    const release = await this.acquireSlotLock(slotId, "Recover");
    try {
      const slot = this.store.slot(slotId);
      const pool = slot && this.store.pool(slot.poolId);
      if (!slot || !pool || slot.version !== expectedVersion) throw new Error("quarantine recovery raced");
      const proof = await this.proveQuarantineRecovery(pool, slot);
      const failed = proof.checks.find((check) => check.status !== "passed");
      if (failed) throw new Error(`${failed.label}: ${failed.detail}`);
      if (!this.store.recoverQuarantinedForOperator(slot.id, slot.version, slot.currentHeadSha!, this.deps.now())) {
        throw new Error("quarantine recovery raced");
      }
      this.logSlot(slot, "quarantine_recovered", "operator authorized recovery; all recovery safety checks passed", slot.quarantineReason);
      this.publish();
    } finally { release(); }
  }

  /** One fail-closed proof shared by automatic and operator recovery; never modifies files. */
  private async proveQuarantineRecovery(pool: WorktreePoolRow, slot: WorktreeSlotRow): Promise<{ checks: WorktreeRecoveryCheck[] }> {
    const checks: WorktreeRecoveryCheck[] = [];
    const check = (label: string, passed: boolean | null, detail: string) => {
      checks.push({ label, status: passed === null ? "unavailable" : passed ? "passed" : "failed", detail });
    };
    check("Quarantine state", slot.state === "quarantined", slot.state === "quarantined" ? "Slot is quarantined" : "slot is not quarantined");
    const identity = this.identity(pool.mainCheckoutRoot);
    const identityValid = !!identity && identity.gitCommonDirectory === pool.gitCommonDirectory && identity.poolPath === pool.poolPath;
    check("Pool identity", identityValid, identityValid ? "Pool identity matches" : "pool repository identity no longer matches its durable row");
    const marker = await this.deps.observeMarker(pool.poolPath);
    const markerValid = marker.kind === "present" && marker.marker.poolId === pool.id;
    check("Pool marker", markerValid, markerValid ? "Pool marker matches" : "pool marker is missing, malformed, unreadable, or belongs to another pool");
    const exact = identityValid && exactSlotPath(pool, identity!, slot);
    check("Exact path", exact, exact ? "Exact native slot path" : "slot path is not the exact path owned by its native pool");
    // Never inspect an unproven path. Dependent checks remain explicitly unavailable.
    let registration: WorktreeRegistration | undefined;
    if (identityValid && markerValid && exact) {
      try {
        const listed = await this.deps.git.list(identity!);
        if (listed.ok) registration = registrationFor(listed.value, slot.path) ?? undefined;
      } catch { /* An unanswered read authorizes nothing. */ }
    }
    const registered = !!registration && !registration.bare && !registration.locked && !registration.prunable && existsSync(slot.path);
    check("Git registration", registered, registered ? "Safe Git registration" : "slot path or safe Git registration is missing or unknown");
    let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>> | null = null;
    if (registered) {
      try { inspection = await this.inspectIdleInstall(slot, pool); } catch { /* Unknown. */ }
    }
    const git = inspection?.ok ? inspection.value : null;
    const matching = git ? git.path === slot.path && git.commonDirectory === pool.gitCommonDirectory : null;
    check("Git common directory", matching, matching ? "Git common directory matches" : "slot belongs to a different Git common directory or Git state is unknown");
    check("Clean tree", git ? !git.dirty : null, git && !git.dirty ? "Slot is clean" : "quarantined slot is dirty or Git state is unknown");
    check("Detached HEAD", git ? git.detached : null, git?.detached ? "HEAD is detached" : "quarantined slot HEAD is attached to a branch or unknown");
    const recorded = git ? !!slot.currentHeadSha && git.head === slot.currentHeadSha : null;
    check("Recorded HEAD", recorded, recorded ? "HEAD equals the allocator's recorded commit" : "quarantined slot HEAD moved from the commit the allocator last recorded");
    let merge: boolean | null = null;
    if (matching && identityValid) {
      try {
        const target = await this.deps.git.observedDefaultSha(identity!);
        if (target.ok) {
          const merged = await this.deps.git.mergedInto(slot.path, target.value, git!.head);
          if (merged.ok) merge = merged.value;
        }
      } catch { /* Unknown. */ }
    }
    check("Merged into remote default", merge, merge ? "HEAD is merged into the observed remote default" : merge === false ? "slot HEAD is not merged into the observed remote default" : "slot merge relationship is unknown");
    const active = activeReference(slot);
    check("No active lease", active === null, active === null ? "No active lease identity" : "quarantined slot still carries active lease identity");
    const prior = lastReference(slot);
    check("Complete release history", prior !== "invalid", prior !== "invalid" ? "Last-released lease identity is complete or absent" : "last-released lease identity is incomplete");
    let referenced: boolean | null = null;
    if (prior !== "invalid") {
      try { referenced = prior ? await this.ownerReferenced(prior) : false; } catch { /* Unknown. */ }
    }
    check("Released owner", referenced === null ? null : !referenced, referenced === false ? "No domain owner references the released lease" : referenced ? "domain owner still references this lease" : "last-released domain ownership is unknown");
    const occupancy = registered ? await this.occupancyBlocker(slot.path) : "slot occupancy was not observed";
    // External Git writes do not advance the durable version. Inspect again at the boundary.
    let final: Awaited<ReturnType<WorktreeGit["inspect"]>> | null = null;
    if (matching) {
      try { final = await this.inspectIdleInstall(slot, pool); } catch { /* Unknown. */ }
    }
    const unchanged = final?.ok ? final.value.path === slot.path && final.value.commonDirectory === pool.gitCommonDirectory &&
      final.value.head === git!.head && !final.value.dirty && final.value.detached : null;
    // The final Git read can outlive the earlier empty process observation. Require an
    // empty observation after it too, while retaining any failure from the earlier check.
    const finalOccupancy = registered ? await this.occupancyBlocker(slot.path) : "slot occupancy was not observed";
    const occupancyFailure = occupancy ?? finalOccupancy;
    check("Process occupancy", registered ? !occupancyFailure : null, occupancyFailure ?? "Process occupancy is known and empty");
    check("Final Git recheck", unchanged, unchanged ? "Git state still matches the proof" : "slot Git state changed after the merge proof or is unknown at recovery");
    return { checks };
  }

  async reconcilePoolById(poolId: string): Promise<boolean> {
    const pool = this.store.pool(poolId);
    if (!pool) return false;
    await this.reconcilePool(pool);
    return true;
  }

  private async reconcilePool(pool: WorktreePoolRow): Promise<void> {
    // First, before any check that can fail the whole pool: staging is what a crash left, and a
    // pool whose identity or marker cannot be proven is exactly the one nobody will clean up. A
    // cut-off re-registration goes before anything below reads a slot whose files it moved aside.
    await this.finishCutOffRepairs(pool);
    await this.removeLegacySeedStaging(pool);
    const now = this.deps.now();
    const identity = this.identity(pool.mainCheckoutRoot);
    const slots = this.store.slots(pool.id);
    // A slot whose claim holds its lock is skipped, never waited on: a claim may run for hours,
    // and maintenance reschedules only once a pass finishes. The next pass retries it.
    const skipped: string[] = [];
    const skipHeld = (slot: WorktreeSlotRow): boolean => {
      if (!this.claims.has(slot.id)) return false;
      skipped.push(`slot ${slot.ordinal}: skipped while its dependency claim runs`);
      return true;
    };
    // `category` null is a pool-wide observation that did not answer: it proves nothing about
    // any slot, so the pass records why it stopped and leaves every slot's state alone.
    const failPool = async (reason: string, category: WorktreeQuarantineCategory | null) => {
      for (const original of slots) {
        if (skipHeld(original)) continue;
        const releaseSlot = await this.acquireSlotLock(original.id, "reconciliation");
        try {
          const slot = this.store.slot(original.id);
          if (slot) this.markInterruptedClaim(slot, now);
          if (category && slot?.version === original.version && slot.state !== "quarantined") {
            this.quarantine(slot, category, reason);
          }
        } finally {
          releaseSlot();
        }
      }
      this.store.recordReconciliation(pool.id, now, bounded([reason, ...skipped].join("; ")));
    };
    // A pool-wide read that failed proves nothing about any slot: each keeps its state and
    // records the failure, and the next pass reads again. The faults no read decides are still
    // judged, as the per-slot pass judges them: an interrupted provisioning, and an interrupted
    // prune whose folder is still there. A prune whose folder is gone needs the listing to tell
    // a finished removal from a fault, so it waits for one.
    if (
      !identity ||
      identity.gitCommonDirectory !== pool.gitCommonDirectory ||
      identity.poolPath !== pool.poolPath
    ) {
      await failPool(REGISTRATION_OR_IDENTITY.poolIdentity, "state");
      return;
    }
    const marker = await this.deps.observeMarker(pool.poolPath);
    if (marker.kind === "unreadable") {
      // A read that did not answer proves nothing about the pool, exactly like an unreadable
      // registration list below: defer the pass and leave every slot as it is. Nothing is
      // authorized meanwhile - acquisition, return and removal each re-read the marker and
      // refuse a pool whose marker they cannot verify.
      await failPool(`pool marker could not be read: ${bounded(marker.reason)}`, null);
      return;
    }
    if (marker.kind !== "present" || marker.marker.poolId !== pool.id) {
      await failPool(REGISTRATION_OR_IDENTITY.poolMarker, "state");
      return;
    }
    // Lease-owned slot state writes no evidence, so what earlier sweeps left only ages out.
    if (ignoredSweepMode() === "enforce" || leaseOwnedSlotState()) {
      await pruneIgnoredEvidence(pool.poolPath).catch((error) => console.warn("[worktrees] evidence prune failed", error));
    }
    let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      listed = await this.deps.git.list(identity);
    } catch (error) {
      await failPool(`Git worktree registrations are unknown: ${bounded(String(error))}`, null);
      return;
    }
    if (!listed.ok) {
      await failPool(`Git worktree registrations are unknown: ${listed.reason}`, null);
      return;
    }
    const occupancy = await this.occupancy(
      slots.filter((slot) => existsSync(slot.path)).map((slot) => slot.path),
    );
    const errors: string[] = [];
    for (const original of slots) {
      if (skipHeld(original)) continue;
      const releaseSlot = await this.acquireSlotLock(original.id, "reconciliation");
      try {
        const current = this.store.slot(original.id);
        if (current) this.markInterruptedClaim(current, now);
        if (!current || current.version !== original.version) continue;
        const slot = current;
        const reject = (category: WorktreeQuarantineCategory, reason: string, detail: string | null = null) => {
          if (slot.state !== "quarantined") this.quarantine(slot, category, reason, detail);
          errors.push(`slot ${slot.ordinal}: ${reason}`);
        };
        if (slot.state === "quarantined") {
          const retiredGoRule = ignoredSweepMode() === "enforce" && legacyGoQuarantine(slot);
          if (!retiredGoRule && !quarantineRecoverable(slot.quarantineCategory)) {
            // Lease-owned slot state: maintenance rebuilds it right after this pass, or the
            // task's archive owns it. Neither needs a person, so neither is an error here.
            if (leaseOwnedSlotState()) continue;
            errors.push(`slot ${slot.ordinal}: ${slot.quarantineCategory === null
              ? "an uncategorized legacy quarantine"
              : `a ${bounded(slot.quarantineCategory)} quarantine`} needs operator action; Reconcile does not recover it`);
            continue;
          }
          const observed = occupancy.get(slot.path);
          if (!observed || observed.status === "unknown" || observed.occupants.length > 0) {
            errors.push(`slot ${slot.ordinal}: slot process occupancy is unknown or occupied`);
            continue;
          }
          const proof = await this.proveQuarantineRecovery(pool, slot);
          const failed = proof.checks.find((check) => check.status !== "passed");
          if (failed) errors.push(`slot ${slot.ordinal}: ${failed.detail}`);
          else if (retiredGoRule && ignoredSweepMode() !== "enforce") {
            errors.push(`slot ${slot.ordinal}: ignored file sweep is disabled or report only`);
          } else if (this.store.recoverQuarantined(slot.id, slot.version, slot.currentHeadSha!, now, retiredGoRule)) {
            this.logSlot(slot, "quarantine_recovered", "all recovery safety checks passed",
              retiredGoRule ? "retired ignored Go scan" : slot.quarantineReason);
            this.publish();
          } else errors.push(`slot ${slot.ordinal}: quarantine recovery raced`);
          continue;
        }
        if (!WORKTREE_SLOT_STATES.includes(slot.state as (typeof WORKTREE_SLOT_STATES)[number])) {
          reject("state", `unknown append-only slot state ${JSON.stringify(slot.state)}`);
          continue;
        }
        if (!exactSlotPath(pool, identity, slot)) {
          reject("state", REGISTRATION_OR_IDENTITY.inexactPath);
          continue;
        }
        const registration = registrationFor(listed.value, slot.path);
        if (slot.state === "pruning" && !registration) {
          // Git drops a registration as its removal finishes, so a prune with its folder still here
          // and no registration was cut off, and Forget is its way out.
          if (!(await pathAbsent(slot.path))) {
            reject("transition", REMOVAL_UNFINISHED.interrupted);
            continue;
          }
          if (!this.store.removePruned(slot.id, slot.version, now)) errors.push(`slot ${slot.ordinal}: prune completion raced`);
          else {
            this.reportCheckoutChange(dirname(slot.path), "removed");
            this.publish();
          }
          continue;
        }
        if (!existsSync(slot.path) || !registration) {
          reject("state", REGISTRATION_OR_IDENTITY.missingRegistration);
          continue;
        }
        if (registration.bare || registration.locked || registration.prunable) {
          reject("state", REGISTRATION_OR_IDENTITY.unsafeRegistration);
          continue;
        }
        // Interrupted provisioning and prune are faults whatever Git or the process table say,
        // so they are judged before those reads: a read that fails must not keep a slot in a
        // transitional state, holding an owner that never received its lease. An interrupted
        // return is different: a later pass that reads it can still complete it.
        if (slot.state === "provisioning") {
          reject("transition", "startup found an interrupted provisioning intent");
          continue;
        }
        if (slot.state === "pruning") {
          reject("transition", REMOVAL_UNFINISHED.interrupted);
          continue;
        }
        let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>>;
        try {
          inspection = await this.inspectIdleInstall(slot, pool);
        } catch (error) {
          reject("observation", OBSERVATION_FAILURE.git, String(error));
          continue;
        }
        if (!inspection.ok) {
          reject("observation", OBSERVATION_FAILURE.git, inspection.reason);
          continue;
        }
        if (
          inspection.value.path !== slot.path ||
          inspection.value.commonDirectory !== pool.gitCommonDirectory
        ) {
          reject("state", REGISTRATION_OR_IDENTITY.commonDirectory);
          continue;
        }
        const observedOccupancy = occupancy.get(slot.path) ?? {
          status: "unknown" as const,
          reason: "slot occupancy was not observed",
        };
        if (observedOccupancy.status === "unknown") {
          // An unavailable observer cannot prove a slot unsafe. Keep its durable state and
          // lease version, but do not recover it or complete any pending mutation this pass.
          errors.push(`slot ${slot.ordinal}: slot process occupancy is unknown: ${observedOccupancy.reason}`);
          continue;
        }

        if (slot.state === "returning") {
          // A managed end obligation's return publishes availability with its release receipt,
          // under its own guards and mode check. Leave that slot to its coordinator.
          if (slot.activeLeaseId && this.deps.managedReturnPending(this.db, slot.activeLeaseId)) {
            errors.push(`slot ${slot.ordinal}: interrupted managed return waits for its guarded replay`);
            continue;
          }
          const returningReference = activeReference(slot);
          if (!returningReference || returningReference === "invalid") {
            reject("state", REGISTRATION_OR_IDENTITY.incompleteReturnIdentity);
            continue;
          }
          if (!inspection.value.detached) {
            reject("transition", "interrupted return is attached to a branch");
            continue;
          }
          if (!slot.requestedHeadSha || inspection.value.head !== slot.requestedHeadSha) {
            reject("transition", "interrupted return did not reach its requested exact HEAD");
            continue;
          }
          if (inspection.value.dirty) {
            if (slot.returnCleanupIgnored !== null && inspection.value.trackedDirty === false) {
              errors.push(`slot ${slot.ordinal}: interrupted cleanup needs a fresh release for the exact lease`);
            } else {
              reject("state", "interrupted return is dirty");
            }
            continue;
          }
          const resumed = await this.resumeReturning(slot, pool, returningReference, { actor: "automatic" }, async () => {
            return await this.ownerReferenced(returningReference)
              ? "a referenced return with pending sweep output needs an owner-authorized retry"
              : null;
          });
          if (resumed.outcome !== "released" && resumed.outcome !== "alreadyReleased") {
            errors.push(`slot ${slot.ordinal}: ${resumed.reason}`);
          }
          continue;
        }
        if (slot.state === "available") {
          const active = activeReference(slot);
          if (active !== null) {
            reject(
              "state",
              active === "invalid"
                ? REGISTRATION_OR_IDENTITY.incompleteAvailableIdentity
                : REGISTRATION_OR_IDENTITY.availableIdentity,
            );
            continue;
          }
          if (observedOccupancy.occupants.length > 0 || inspection.value.dirty) {
            reject("state", "available slot is occupied or dirty");
            continue;
          }
          if (slot.currentHeadSha && slot.currentHeadSha !== inspection.value.head) {
            // One inconsistent observation is not a durable state fact. Confirm under
            // the same slot lock, without replacing the allocator's recorded HEAD.
            const detail = `recorded=${slot.currentHeadSha}; observed=${inspection.value.head}`;
            let confirmation: Awaited<ReturnType<WorktreeGit["inspect"]>>;
            try {
              confirmation = await this.inspectIdleInstall(slot, pool);
            } catch (error) {
              reject("observation", "available slot HEAD mismatch could not be confirmed", `${detail}; confirmation failed: ${String(error)}`);
              continue;
            }
            if (!confirmation.ok) {
              reject("observation", "available slot HEAD mismatch could not be confirmed", `${detail}; confirmation failed: ${confirmation.reason}`);
              continue;
            }
            const confirmedDetail = `${detail}; confirmed=${confirmation.value.head}`;
            if (
              confirmation.value.path !== slot.path ||
              confirmation.value.commonDirectory !== pool.gitCommonDirectory
            ) {
              reject("observation", "available slot HEAD mismatch could not be confirmed", `${confirmedDetail}; confirmation repository identity did not match`);
              continue;
            }
            if (confirmation.value.head !== inspection.value.head) {
              reject("observation", "available slot HEAD observations disagree", confirmedDetail);
              continue;
            }
            reject("state", REGISTRATION_OR_IDENTITY.headMoved, confirmedDetail);
            continue;
          }
          const prior = lastReference(slot);
          if (prior === "invalid") {
            reject("state", REGISTRATION_OR_IDENTITY.incompleteLastIdentity);
            continue;
          }
          try {
            if (prior && (await this.ownerReferenced(prior))) {
              // Release completed before the domain row cleared. Preserve this exact,
              // idempotently releasable state while keeping it unavailable to acquisition.
              this.recordObserved(slot, inspection.value.head, null, now);
              continue;
            }
          } catch (error) {
            reject("observation", OBSERVATION_FAILURE.lastOwner, String(error));
            continue;
          }
          this.recordObserved(slot, inspection.value.head, null, now);
          continue;
        }

        // A valid active lease can legitimately be dirty and occupied after restart. Exact
        // durable owner identity keeps it leased; a stale reference is quarantined, while
        // an unknown occupancy scan defers the pass. This preserves live work while preventing reuse.
        const active = activeReference(slot);
        if (!active || active === "invalid") {
          reject("state", REGISTRATION_OR_IDENTITY.incompleteLeasedIdentity);
          continue;
        }
        if (active.owner.kind === "warm" && !(await this.ownerReferenced(active))) {
          // A `warm` owner whose operation is gone, such as an older build's seed source left
          // leased by a crash: no maintenance operation survives a restart, so this is definite.
          // The ordinary owner-authorized return runs, with its occupancy check, its reset to
          // origin's default and its clean, detached proof. Anything it cannot prove is
          // quarantined.
          const returned = await this.releaseLocked(
            {
              slotId: slot.id,
              poolId: pool.id,
              path: slot.path,
              provider: "mission",
              leaseId: active.leaseId,
              owner: active.owner,
              baseSha: inspection.value.head,
              slotVersion: slot.version,
            },
            { ownerAuthorized: true, requireClean: true },
          );
          if (returned.outcome !== "released" && returned.outcome !== "alreadyReleased") {
            reject("transition", "an interrupted warm lease could not be returned", returned.reason);
          }
          continue;
        }
        try {
          if (!(await this.ownerReferenced(active))) {
            reject("state", REGISTRATION_OR_IDENTITY.noDomainOwner);
            continue;
          }
        } catch (error) {
          reject("observation", OBSERVATION_FAILURE.activeOwner, String(error));
          continue;
        }
        this.recordObserved(slot, inspection.value.head, null, now);
      } finally {
        releaseSlot();
      }
    }
    const record = [...errors, ...skipped];
    this.store.recordReconciliation(pool.id, now, record.length > 0 ? bounded(record.join("; ")) : null);
  }

  /**
   * Observations never overlap, and within one the process read finishes before any Git read
   * starts. Occupancy is "a process whose cwd is inside the slot", and `git -C <slot>` runs
   * with exactly that cwd: a process read taken while this daemon's own Git reads are in
   * flight - from this observation or a concurrent one - sees them as occupants. A slot then
   * looks occupied for a moment, a preview and its recheck disagree, and a cleanup is refused
   * as stale for a change that was only ever us looking.
   */
  async status(): Promise<NativePoolStatus[]> {
    return this.withObservation(() => this.observeStatus());
  }

  private withObservation<T>(operation: () => Promise<T>): Promise<T> {
    return this.withLock("observation", operation);
  }

  private async observeStatus(): Promise<NativePoolStatus[]> {
    const pools = this.store.pools();
    const allSlots = this.store.slots();
    // `occupancy()` turns any failure into unknown occupancy for every slot, which blocks
    // cleanup rather than permitting it, and it is awaited here before anything else starts.
    const occupancy = await this.occupancy(
      allSlots.filter((slot) => existsSync(slot.path)).map((slot) => slot.path),
    );
    const output: NativePoolStatus[] = [];
    for (const pool of pools) {
      const identity = this.identity(pool.mainCheckoutRoot);
      const identityValid = Boolean(
        identity &&
        identity.gitCommonDirectory === pool.gitCommonDirectory &&
        identity.poolPath === pool.poolPath,
      );
      const marker = await readWorktreePoolMarker(pool.poolPath);
      const markerValid = marker?.poolId === pool.id;
      let listed: Awaited<ReturnType<WorktreeGit["list"]>> | null = null;
      let observedDefaultSha: string | null = null;
      if (identityValid && identity) {
        const [registrations, observed] = await Promise.all([
          (async () => this.deps.git.list(identity))().catch(() => null),
          (async () => this.deps.git.observedDefaultSha(identity))().catch(() => null),
        ]);
        listed = registrations;
        if (observed?.ok) observedDefaultSha = observed.value;
      }
      // Each slot's reads are independent Git processes, so a pool of sixteen slots is
      // observed concurrently rather than as sixteen serial waits. Order is preserved.
      const slots = await mapBounded(allSlots.filter((candidate) => candidate.poolId === pool.id), SLOT_OBSERVATION_CONCURRENCY, async (slot): Promise<NativeSlotStatus> => {
        // A slot whose lock is held is mid-operation: its Git is read by that operation, not
        // here, so inventory never races a reset or a claim for the index. Asked per slot, at
        // the moment its reads would start.
        const busy = this.slotBusy(slot.id);
        let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>> | null = null;
        if (!busy && existsSync(slot.path)) {
          try {
            // Maintenance must use the same cleanliness proof as unforced Git removal.
            inspection = await this.deps.git.inspect(slot.path);
          } catch {
            inspection = null;
          }
        }
        const active = activeReference(slot);
        const priorReference = lastReference(slot);
        const invalidReference = active === "invalid" || priorReference === "invalid";
        const reference = invalidReference ? null : active ?? priorReference;
        let referenced: boolean | null = invalidReference ? null : false;
        if (reference) {
          try {
            referenced = await this.ownerReferenced(reference);
          } catch {
            referenced = null;
          }
        }
        const nativePath = Boolean(identity && exactSlotPath(pool, identity, slot));
        const registration = listed?.ok === true
          ? registrationFor(listed.value, slot.path)
          : null;
        const orphaned = identityValid && markerValid && nativePath && listed?.ok === true && !registration
          ? await observeSlotOrphan(slot.path)
          : null;
        let mergedIntoDefault: boolean | null = null;
        if (inspection?.ok === true && observedDefaultSha) {
          try {
            const merged = await this.deps.git.mergedInto(slot.path, observedDefaultSha);
            if (merged.ok) mergedIntoDefault = merged.value;
          } catch {}
        }
        return {
          slot,
          busy,
          nativePath,
          registered: listed?.ok === true
            ? Boolean(registration && !registration.bare && !registration.locked && !registration.prunable)
            : null,
          repositoryMatches: inspection?.ok === true
            ? nativePath &&
              inspection.value.path === slot.path &&
              inspection.value.commonDirectory === pool.gitCommonDirectory
            : null,
          observedHead: inspection?.ok === true ? inspection.value.head : busy ? slot.currentHeadSha : null,
          dirty: inspection?.ok === true ? inspection.value.dirty : null,
          headDetached: inspection?.ok === true ? inspection.value.detached : null,
          occupancy: occupancy.get(slot.path) ?? { status: "unknown", reason: "path is missing" },
          ownerReferenced: referenced,
          mergedIntoDefault,
          recoveryRefusal: this.recoveryRefusal(slot),
          forgetCause: slot.state === "quarantined"
            ? await forgetCause({
              slotPath: slot.path,
              quarantineReason: slot.quarantineReason,
              commonDirectory: pool.gitCommonDirectory,
              registration: listed?.ok === true ? registration : undefined,
              inspection: inspection?.ok === true ? inspection.value : null,
            })
            : null,
          orphaned,
        };
      });
      const policy = this.deps.resolvePolicy(pool.gitCommonDirectory);
      output.push({
        pool,
        policy,
        identityValid,
        markerValid,
        observedDefaultSha,
        defaultFingerprint: identityValid && identity
          ? await this.defaultFingerprint(pool.id, identity.mainCheckoutRoot, policy.claim ?? null, observedDefaultSha)
          : null,
        slots,
      });
    }
    return output;
  }

  /**
   * The claim's fingerprint at the cached default-branch commit, read from objects in the
   * main checkout. An unreadable tree is not cached, so the next observation tries again.
   */
  private async defaultFingerprint(
    poolId: string,
    mainCheckoutRoot: string,
    claim: WorktreeClaim | null,
    defaultSha: string | null,
  ): Promise<string | null> {
    if (!claim || claim.fingerprintPaths.length === 0 || !defaultSha) {
      this.defaultFingerprints.delete(poolId);
      return null;
    }
    const key = JSON.stringify([defaultSha, claim]);
    const cached = this.defaultFingerprints.get(poolId);
    if (cached?.key === key) return cached.fingerprint;
    let blobs: GitResult<TreeBlob[]>;
    try {
      blobs = await this.deps.treeBlobs(mainCheckoutRoot, defaultSha);
    } catch {
      return null;
    }
    if (!blobs.ok) return null;
    const fingerprint = claimFingerprint(claim, blobs.value);
    this.defaultFingerprints.set(poolId, { key, fingerprint });
    return fingerprint;
  }

  /**
   * Remove one exact manager-owned slot after rechecking every destructive boundary.
   * Dirty or unmerged work may be explicitly acknowledged; unknown identity, ownership,
   * registration, or process state is never overrideable.
   */
  removeSlot(input: RemoveSlotOptions): Promise<WorktreeRemoveResult> {
    return this.removeSlotWithPolicy(input);
  }

  async removeTerminalTaskSlot(input: TerminalTaskRemoval): Promise<WorktreeRemoveResult> {
    const before = this.store.slot(input.slotId);
    // Under Lease-owned slot state this is an unattended rebuild, so it refuses a mounted volume.
    const remove = () => this.removeSlotWithPolicy({
      slotId: input.slotId, expectedVersion: input.expectedVersion,
      allowStaleLease: true, allowDirty: true, allowUnmerged: true, refuseMounts: leaseOwnedSlotState(),
    }, input);
    const removed = before && leaseOwnedSlotState() ? await this.owingReplacement(before.poolId, remove) : await remove();
    // Under Lease-owned slot state this is the rebuild of a task's slot, once its archive is
    // captured: logged and replaced like any other.
    if (removed.outcome === "removed" && before && leaseOwnedSlotState()) {
      this.recordRebuilt(before, bounded(`a task slot quarantine, after its task's archive was captured: ${
        before.quarantineReason ?? "no reason was recorded"}`));
    }
    return removed;
  }

  private async removeSlotWithPolicy(input: RemoveSlotOptions,
    authority?: TerminalTaskRemoval,
  ): Promise<WorktreeRemoveResult> {
    // Its occupancy checks take the observation lock for the process read alone (see
    // `occupancyBlocker`). The Git removal itself is not under it: a slow `git worktree
    // remove` must never make an unrelated preview wait. Lock order is slot, then
    // observation; nothing holding the observation lock takes a slot lock.
    const result = await this.withSlot(input.slotId, "Destroy", async (): Promise<WorktreeRemoveResult> => {
      const slot = this.store.slot(input.slotId);
      if (!slot) return { outcome: "alreadyRemoved" };
      if (input.expectedVersion !== undefined && slot.version !== input.expectedVersion) {
        return { outcome: "conflict", reason: "slot version changed after preview" };
      }
      if (slot.state !== "available" && slot.state !== "quarantined") {
        return { outcome: "refused", reason: `slot is ${slot.state}, not removable` };
      }
      const active = activeReference(slot);
      if (active !== null && (active === "invalid" || !input.allowStaleLease || slot.state !== "quarantined")) {
        return { outcome: "refused", reason: "slot still carries active lease identity" };
      }
      const prior = lastReference(slot);
      if (prior === "invalid") {
        return { outcome: "refused", reason: REGISTRATION_OR_IDENTITY.incompleteLastIdentity };
      }
      const reference = active ?? prior;
      if (authority && (slot.state !== "quarantined" || !reference || (active && prior) ||
          reference.owner.kind !== "task" || reference.owner.key !== authority.ownerKey ||
          reference.leaseId !== authority.leaseId || !authority.handoff.current())) {
        return { outcome: "conflict", reason: "terminal task ownership changed" };
      }
      const unreferenced = [active, prior].filter((ref): ref is WorktreeOwnerReference => ref !== null && !(authority && ref === reference));
      const ownershipBlocker = async (): Promise<WorktreeRemoveResult | null> => {
        for (const reference of unreferenced) {
          try {
            if (await this.ownerReferenced(reference) !== false) {
              return { outcome: "refused", reason: "domain owner still references this lease" };
            }
          } catch (error) {
            return { outcome: "outcomeUnknown", reason: `domain ownership is unknown: ${bounded(String(error))}` };
          }
        }
        return null;
      };
      const initialOwnershipBlocker = await ownershipBlocker();
      if (initialOwnershipBlocker) return initialOwnershipBlocker;
      const blocker = await this.occupancyBlocker(slot.path);
      if (blocker) return { outcome: "refused", reason: blocker };
      const pool = this.store.poolForSlot(slot.id);
      if (!pool) return { outcome: "refused", reason: "native slot pool no longer exists" };
      const identity = this.identity(pool.mainCheckoutRoot);
      if (!identity || !exactSlotPath(pool, identity, slot)) {
        return { outcome: "refused", reason: "pool repository identity can no longer be proven" };
      }
      const marker = await readWorktreePoolMarker(pool.poolPath);
      if (marker?.poolId !== pool.id) {
        return { outcome: "refused", reason: "native pool marker is missing or does not match" };
      }
      let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
      try {
        listed = await this.deps.git.list(identity);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!listed.ok) return { outcome: listed.outcomeUnknown ? "outcomeUnknown" : "refused", reason: listed.reason };
      const registration = registrationFor(listed.value, slot.path);
      if (!registration) {
        if (authority) return { outcome: "refused", reason: "terminal cleanup requires a registered checkout" };
        return this.removeOrphanLocked(slot, input.allowUnverifiable === true, [active, prior], ownershipBlocker,
          input.refuseMounts === true);
      }
      let registrationCurrent: (() => boolean) | undefined;
      if (authority) {
        const expected = checkoutRegistration(slot.path, identity.gitCommonDirectory);
        if (!expected || !this.store.matchesLeaseRegistration(slot, expected)) {
          return { outcome: "conflict", reason: "terminal checkout registration cannot be verified" };
        }
        registrationCurrent = () => checkoutRegistration(slot.path, identity.gitCommonDirectory) === expected;
      }
      let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>>;
      try {
        inspection = await this.deps.git.inspect(slot.path);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (registration.bare || registration.locked || registration.prunable) {
        return { outcome: "refused", reason: REGISTRATION_OR_IDENTITY.noSafeRegistration };
      }
      if (!inspection.ok) {
        return { outcome: inspection.outcomeUnknown ? "outcomeUnknown" : "refused", reason: inspection.reason };
      }
      if (inspection.value.path !== slot.path || inspection.value.commonDirectory !== pool.gitCommonDirectory) {
        return { outcome: "refused", reason: "slot repository ownership is not proven" };
      }
      if (inspection.value.dirty && !input.allowDirty) {
        return { outcome: "refused", reason: "slot is dirty" };
      }
      if (!authority && !input.skipMergeProof) {
        try {
          const target = await this.deps.git.observedDefaultSha(identity);
          if (!target.ok) return { outcome: target.outcomeUnknown ? "outcomeUnknown" : "refused", reason: target.reason };
          const merged = await this.deps.git.mergedInto(slot.path, target.value);
          if (!merged.ok) return { outcome: merged.outcomeUnknown ? "outcomeUnknown" : "refused", reason: merged.reason };
          if (!merged.value && !input.allowUnmerged) {
            return { outcome: "refused", reason: "slot HEAD is not merged into the observed remote default" };
          }
        } catch (error) {
          return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
        }
      }
      let remove: PreparedWorktreeRemoval = () => this.deps.git.remove(identity, slot.path, inspection.value.dirty);
      if (registrationCurrent) {
        try {
          const prepared = await this.deps.git.prepareTerminalRemoval(identity, slot.path, inspection.value.dirty, registrationCurrent);
          if (!prepared.ok) return { outcome: prepared.outcomeUnknown ? "outcomeUnknown" : "refused", reason: prepared.reason };
          remove = prepared.value;
        } catch (error) {
          return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
        }
      }
      // Under the slot lock and after every Git read, so a mount made while the removal waited
      // for them still refuses it.
      const mounted = input.refuseMounts ? await this.mountBlocker(slot.path) : null;
      if (mounted) return { outcome: "refused", reason: mounted };
      const finalOwnershipBlocker = await ownershipBlocker();
      if (finalOwnershipBlocker) return finalOwnershipBlocker;
      // A process can enter while the domain lookup awaits its answer. Occupancy must be
      // the last awaited safety check. The store rechecks durable ownership atomically
      // with the versioned prune intent, without yielding after the process scan.
      const finalBlocker = await this.occupancyBlocker(slot.path);
      if (finalBlocker) return { outcome: "refused", reason: finalBlocker };
      if (registrationCurrent && !registrationCurrent()) {
        return { outcome: "conflict", reason: "terminal checkout registration changed before prune intent" };
      }
      let intent: ReturnType<WorktreeStore["markPruning"]>;
      try {
        intent = this.store.markPruning(slot.id, slot.version, this.deps.now(),
          unreferenced,
          active
            ? { leaseId: active.leaseId, ownerKind: active.owner.kind, ownerKey: active.owner.key }
            : undefined,
          authority ? {
            current: () => !this.pendingDomainLeases.has(authority.leaseId) && authority.handoff.current(),
            releaseInTransaction: authority.handoff.releaseInTransaction,
          } : undefined);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: `prune ownership transaction failed: ${bounded(String(error))}` };
      }
      if (!intent) return { outcome: "conflict", reason: "slot or domain ownership changed before prune intent" };
      const pruning = intent.slot;
      let removed: Awaited<ReturnType<WorktreeGit["remove"]>>;
      try {
        // Start the command before notifying subscribers that the checkout was handed off.
        // Even a synchronous subscriber must not slip a new owner into that gap.
        let pending;
        try {
          pending = remove();
        } finally {
          intent.publish?.();
          this.publish();
        }
        removed = await pending;
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!removed.ok) {
        return { outcome: "outcomeUnknown", reason: removed.reason };
      }
      let after: Awaited<ReturnType<WorktreeGit["list"]>>;
      try {
        after = await this.deps.git.list(identity);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!after.ok) {
        return { outcome: "outcomeUnknown", reason: after.reason };
      }
      if (registrationFor(after.value, slot.path) || !(await pathAbsent(slot.path))) {
        this.quarantine(pruning, "transition", REMOVAL_UNFINISHED.unverified);
        return { outcome: "outcomeUnknown", reason: REMOVAL_UNFINISHED.unverified };
      }
      if (!this.store.removePruned(pruning.id, pruning.version, this.deps.now(), "operator")) {
        return { outcome: "outcomeUnknown", reason: "removed worktree row could not be settled" };
      }
      this.reportCheckoutChange(dirname(slot.path), "removed");
      this.publish();
      return { outcome: "removed" };
    });
    // A removed slot's env copies are nobody's to clear at a return any more.
    if (result.outcome === "removed" || result.outcome === "alreadyRemoved") this.leaseEnvCopies.delete(input.slotId);
    return result;
  }

  /** Preview-only safe prune and right-size candidates. No filesystem mutation occurs. */
  async planMaintenance(): Promise<NativeMaintenanceCandidate[]> {
    return maintenanceCandidates(await this.status());
  }

  /**
   * `afterPass` runs once each pass has finished, whatever it found, so a reader of what the
   * pass changed (storage health) recomputes on the same cadence. `sweepOrphans` runs once
   * straight away, since startup reconciliation has already run by the time maintenance
   * starts, and then after domain lease reclamation on every pass, so a check row that pass settled no
   * longer references its tree.
   */
  startMaintenance(
    reclaimDomainLeases: () => Promise<void> = async () => {},
    afterPass: () => void | Promise<void> = () => {},
    sweepOrphans?: () => Promise<unknown>,
  ): void {
    this.reclaimDomainLeases = reclaimDomainLeases;
    this.afterMaintenance = afterPass;
    if (sweepOrphans) this.sweepOrphans = sweepOrphans;
    this.stopped = false;
    this.claims.resume();
    this.manualRequests.resume();
    const interval = worktreeSweepIntervalMs();
    if (interval === null || this.timer) return;
    if (sweepOrphans) this.startupSweep ??= this.runOrphanSweep().then(() => this.runAfterMaintenance());
    const schedule = () => {
      if (this.stopped) return;
      this.timer = unref(setTimeout(() => {
        this.timer = null;
        this.maintenance = this.runMaintenance().finally(() => {
          this.maintenance = null;
          schedule();
        });
      }, interval));
    };
    schedule();
  }

  private async runMaintenance(): Promise<void> {
    let hasNativePools = false;
    try {
      hasNativePools = this.store.poolCount() > 0;
    } catch (error) {
      console.error("[worktrees] maintenance could not read native pools:", error);
    }
    if (hasNativePools) {
      try {
        await this.reconcile();
      } catch (error) {
        console.error("[worktrees] maintenance reconciliation failed:", error);
      }
      try {
        await this.recoverQuarantines();
      } catch (error) {
        console.error("[worktrees] automatic recover failed:", error);
      }
      try {
        this.retryOwedReplacements();
        await this.rebuildQuarantined();
      } catch (error) {
        console.error("[worktrees] maintenance rebuild failed:", error);
      }
    }
    try {
      this.store.pruneHistory(this.deps.now());
    } catch (error) {
      console.error("[worktrees] slot history retention failed:", error);
    }
    try {
      await runAsWorktreeActor("automatic", () => this.reclaimDomainLeases());
    } catch (error) {
      console.error("[worktrees] domain lease reclamation failed:", error);
    }
    await this.runOrphanSweep();
    await this.runAfterMaintenance();
  }

  private async runOrphanSweep(): Promise<void> {
    try {
      await this.sweepOrphans();
    } catch (error) {
      console.error("[worktrees] orphan tree sweep failed:", error);
    }
  }

  private async runAfterMaintenance(): Promise<void> {
    try {
      await this.afterMaintenance();
    } catch (error) {
      console.error("[worktrees] after-maintenance hook failed:", error);
    }
  }

  async stop(): Promise<void> {
    this.stopClaims();
    this.manualRequests.stop();
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.startupSweep;
    await this.maintenance;
    await this.settleReplacements();
  }

  /**
   * Lease-owned slot state's maintenance step, after `reconcile()`: rebuild every slot
   * `rebuildFinding` names, one at a time per pool. The first pass after the flag is turned on
   * therefore takes every quarantine already in the pool. A slot whose removal is refused, such
   * as one a process occupies, stays quarantined and is tried again next pass.
   */
  async rebuildQuarantined(): Promise<void> {
    if (!leaseOwnedSlotState()) return;
    for (const pool of this.store.pools()) {
      for (const slot of this.store.slots(pool.id)) {
        // A running claim holds its slot's lock for as long as it runs; never queue behind one.
        if (this.claims.has(slot.id)) continue;
        const finding = rebuildFinding(slot, this.deps.now());
        if (!finding) continue;
        const result = await this.rebuildSlot(slot.id, finding, slot.version);
        if (result.outcome !== "removed" && result.outcome !== "alreadyRemoved") {
          console.info(`[worktrees] ${JSON.stringify({ event: "rebuild_deferred", poolId: pool.id,
            slotOrdinal: slot.ordinal, reason: bounded(result.reason) })}`);
        }
      }
    }
  }

  /**
   * Rebuild one lease-free slot whose state cannot be proved: remove it with its Git
   * registration, through the same checks as Destroy, then provision a warm replacement in the
   * background. Ordinals are never reused, so the replacement takes the pool's next ordinal.
   * Removal acknowledges dirty, unmerged and unverifiable files and a stale lease, exactly as a
   * return would discard them, and never proceeds while a process occupies the slot or a domain
   * owner references its lease.
   */
  async rebuildSlot(
    slotId: string,
    finding: string,
    expectedVersion?: number,
    options: { taskOwnerGone?: boolean } = {},
  ): Promise<WorktreeRemoveResult> {
    if (!leaseOwnedSlotState()) return { outcome: "refused", reason: "Lease-owned slot state is off" };
    const slot = this.store.slot(slotId);
    if (!slot) return { outcome: "alreadyRemoved" };
    if (expectedVersion !== undefined && slot.version !== expectedVersion) {
      return { outcome: "conflict", reason: "slot version changed before its rebuild" };
    }
    if (rebuildFinding(slot, this.deps.now(), options.taskOwnerGone === true) === null) {
      return { outcome: "refused", reason: "slot is not one maintenance rebuilds" };
    }
    // Removing a slot crosses mount points, and no operator is there to see what a volume
    // mounted inside it would lose. A slot that holds one waits for an operator's Destroy: the
    // removal refuses it under the slot lock, at its last check before the prune intent.
    const remove = () => this.removeSlotWithPolicy({
      slotId, expectedVersion: slot.version, allowDirty: true, allowUnmerged: true,
      allowUnverifiable: true, allowStaleLease: true, skipMergeProof: true, refuseMounts: true,
    });
    if (neverProvisioned(slot)) {
      // It never served the pool, so the pool is owed nothing for it, and its removal is no
      // rebuild. A replacement whose setup fails therefore leaves its one request owed, retried
      // each pass, instead of adding another and a rebuild record on every pass.
      const removed = await remove();
      if (removed.outcome === "removed") {
        this.logSlot(slot, "never_provisioned_removed", finding);
        this.publish();
      }
      return removed;
    }
    const removed = await this.owingReplacement(slot.poolId, remove);
    if (removed.outcome === "removed") this.recordRebuilt(slot, finding);
    return removed;
  }

  /**
   * The slots, of `paths`, that `rebuildSlot` would refuse for a volume mounted at or below
   * them, or for a mount table it cannot read. The table is read once for all of them. The
   * inventory asks, so such a slot's card asks for an operator instead of promising a rebuild.
   */
  /** Why an unattended removal must not run at `path` now, or null: see `refuseMounts`. */
  private async mountBlocker(path: string): Promise<string | null> {
    try {
      const mounted = await mountWithin(path, this.deps.mountPoints);
      return mounted === null ? null : bounded(`another volume is mounted at ${mounted} in the slot, so nothing was removed`);
    } catch (error) {
      return bounded(`the mount table could not be read, so nothing was removed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async rebuildsBlockedByMounts(paths: readonly string[]): Promise<Set<string>> {
    const blocked = new Set<string>();
    if (!paths.length) return blocked;
    const read = this.deps.mountPoints ?? systemMountPoints;
    let table: Promise<string[]> | null = null;
    const mountPoints = () => (table ??= read());
    for (const path of paths) {
      try {
        if (await mountWithin(path, mountPoints) !== null) blocked.add(path);
      } catch {
        blocked.add(path);
      }
    }
    return blocked;
  }

  /**
   * Run a rebuild's removal with its replacement already owed (`WorktreeStore.oweReplacement`).
   * The debt is written first so a crash between the removal and its record cannot lose the
   * replacement. It is paid back only when the slot was certainly not removed by this call: a
   * refusal, a conflict, or a slot already gone. An unknown outcome or a throw keeps it, because
   * the slot may be gone, and an extra replacement is capped by the pool's maximum.
   */
  private async owingReplacement(
    poolId: string,
    remove: () => Promise<WorktreeRemoveResult>,
  ): Promise<WorktreeRemoveResult> {
    this.store.oweReplacement(poolId);
    const removed = await remove();
    if (removed.outcome === "refused" || removed.outcome === "conflict" || removed.outcome === "alreadyRemoved") {
      this.store.payReplacement(poolId);
    }
    return removed;
  }

  /** A rebuilt slot is gone: log it, remember it on the pool, and provision its replacement. */
  private recordRebuilt(slot: WorktreeSlotRow, finding: string): void {
    this.logSlot(slot, "rebuilt", finding);
    try {
      this.store.recordRebuild(slot.poolId, { at: this.deps.now(), ordinal: slot.ordinal, finding: bounded(finding) });
    } catch (error) {
      console.warn(`[worktrees] rebuild of slot ${slot.ordinal} could not be recorded on its pool:`, error);
    }
    this.publish();
    this.provisionReplacement(slot.poolId);
  }

  /**
   * Give a pool back the warm slots its rebuilds removed, in the background: a `warm` lease on a
   * new slot, with the pool's setup and dependency claim, handed straight back through the
   * ordinary return. What a pool is owed is durable (`worktree_pools.replacements_owed`, added
   * with the rebuild's record), so neither a failure nor a restart loses it. One run per pool
   * at a time makes each owed slot in turn, and a rebuild while it runs is picked up by it. A
   * request is paid only once its replacement is made, or the pool no longer wants one; a
   * failure, such as an unreachable remote or a repository that cannot be identified, is logged
   * and stays owed for the next maintenance pass. Launches never wait on it, because they create
   * a slot of their own when none is available.
   */
  private provisionReplacement(poolId: string): void {
    if (this.stopped || this.replacements.has(poolId)) return;
    const run = async (): Promise<void> => {
      // Yield before the first read, so this run is registered below before anything here can
      // end it. Otherwise a first read that finds nothing owed would drop the entry before it
      // was stored, leaving a finished run registered that blocks every later one.
      await Promise.resolve();
      try {
        for (;;) {
          let owed = 0;
          try {
            owed = this.store.pool(poolId)?.replacementsOwed ?? 0;
          } catch (error) {
            console.warn(`[worktrees] replacements owed to pool ${poolId} could not be read:`, error);
          }
          if (owed <= 0 || this.stopped) return;
          try {
            await this.replaceSlot(poolId);
            this.store.payReplacement(poolId);
          } catch (error) {
            console.warn(`[worktrees] replacement slot for pool ${poolId} failed, and is retried on the next maintenance pass:`, error);
            return;
          }
        }
      } finally {
        // In the same turn as the last read, so a rebuild recorded after it starts a new run.
        // Only this run's own entry: a later run may already hold the pool.
        if (this.replacements.get(poolId) === replacement) this.replacements.delete(poolId);
      }
    };
    const replacement = run();
    this.replacements.set(poolId, replacement);
  }

  /**
   * Start every replacement a pool is still owed: after a failure, or after a restart that
   * interrupted one. Run by maintenance.
   */
  retryOwedReplacements(): void {
    if (!leaseOwnedSlotState()) return;
    for (const pool of this.store.pools()) {
      if (pool.replacementsOwed > 0) this.provisionReplacement(pool.id);
    }
  }

  /**
   * Make one owed replacement. Returns when the request is paid: the slot was made, or the
   * pool no longer wants one (it is gone, disabled or already at its maximum). Throws when the
   * replacement could not be made, so the request stays owed.
   */
  private async replaceSlot(poolId: string): Promise<void> {
    if (!leaseOwnedSlotState()) throw new Error("Lease-owned slot state is off");
    const pool = this.store.pool(poolId);
    if (!pool) return;
    const identity = this.identity(pool.mainCheckoutRoot);
    if (!identity) throw new Error(`the repository at ${pool.mainCheckoutRoot} could not be identified`);
    if (identity.gitCommonDirectory !== pool.gitCommonDirectory) {
      throw new Error(`${pool.mainCheckoutRoot} is no longer the repository this pool serves`);
    }
    const policy = this.deps.resolvePolicy(pool.gitCommonDirectory);
    if (!policy.enabled) return;
    const counted = this.store.slots(poolId).filter((slot) => countsTowardCapacity(slot, true)).length;
    if (counted >= policy.maxSlots) return;
    const base = await this.deps.git.observedDefaultSha(identity);
    if (!base.ok) throw new Error(`the remote default is unknown: ${base.reason}`);
    const owner = { kind: "warm" as const, key: `replace:${poolId}` };
    this.liveWarmOwners.add(owner.key);
    try {
      const acquired = await this.acquire({
        repositoryPath: pool.mainCheckoutRoot, baseSha: base.value, owner, runClaim: true, freshSlot: true,
      });
      if (acquired.outcome !== "acquired") throw new Error(acquired.reason);
      const released = await this.release(acquired.lease, { ownerAuthorized: true });
      if (released.outcome !== "released" && released.outcome !== "alreadyReleased") {
        // The slot exists, so this request is paid. Its warm lease is unreferenced once this
        // operation ends: reconcile returns it, or quarantines it and the rebuild owes another.
        console.warn(`[worktrees] replacement slot for pool ${poolId} was made but could not be returned; reconcile takes it over: ${released.reason}`);
        return;
      }
      const slot = this.store.slot(acquired.lease.slotId);
      if (slot) this.logSlot(slot, "replacement_ready", "a rebuilt slot's replacement is warm and available");
    } finally {
      this.liveWarmOwners.delete(owner.key);
    }
  }

  /** Wait for every replacement in flight. For shutdown and tests. */
  async settleReplacements(): Promise<void> {
    while (this.replacements.size) await Promise.all(this.replacements.values());
  }

  /**
   * Whether a check's native lease ended in quarantine with its hand-back, under Lease-owned
   * slot state. Its check may then let the lease go: the slot is the pool's to rebuild, and a
   * failed hand-back never holds a run or a person.
   */
  quarantinedLease(lease: Pick<NativeWorktreeLease, "slotId" | "leaseId">): boolean {
    if (!leaseOwnedSlotState()) return false;
    const slot = this.store.slot(lease.slotId);
    return slot?.state === "quarantined" && slot.activeLeaseId === lease.leaseId;
  }
}

/**
 * Every slot of an observation judged against the Safe prune bar, with the first reason a slot
 * fails it. Pure over one `status()` result, so a caller that already observed (Settings >
 * Storage's idle-cache plan) judges exactly what it shows without observing twice.
 */
export function maintenanceCandidates(status: NativePoolStatus[], leaseOwned = leaseOwnedSlotState()): NativeMaintenanceCandidate[] {
  const candidates: NativeMaintenanceCandidate[] = [];
  for (const poolStatus of status) {
    const counted = poolStatus.slots.filter((entry) => countsTowardCapacity(entry.slot, leaseOwned));
    const overCapacity = Math.max(0, counted.length - poolStatus.policy.maxSlots);
    const rightSizeIds = new Set(
      [...counted]
        .sort((a, b) => b.slot.ordinal - a.slot.ordinal)
        .slice(0, overCapacity)
        .map((entry) => entry.slot.id),
    );
    for (const entry of poolStatus.slots) {
      let reason: string | null = null;
      if (!poolStatus.identityValid) reason = "pool repository identity is not proven";
      else if (!poolStatus.markerValid) reason = "native pool marker is not proven";
      else if (!entry.nativePath) reason = "slot path is outside its exact native pool location";
      else if (entry.repositoryMatches !== true) reason = "slot repository ownership is not proven";
      else if (entry.slot.state !== "available") reason = `slot is ${entry.slot.state}`;
      else if (entry.ownerReferenced !== false) reason = "domain ownership is referenced or unknown";
      else if (entry.registered !== true) reason = "Git registration is not proven";
      else if (entry.dirty !== false) reason = "slot cleanliness is not proven";
      else if (entry.occupancy.status === "unknown") reason = entry.occupancy.reason;
      else if (entry.occupancy.occupants.length > 0) reason = "slot is occupied";
      else if (!poolStatus.observedDefaultSha) reason = "remote default branch is unknown";
      else if (entry.mergedIntoDefault !== true) {
        reason = entry.mergedIntoDefault === false
          ? "slot HEAD is not merged into the observed remote default"
          : "slot merge relationship is unknown";
      }
      candidates.push({
        poolId: poolStatus.pool.id,
        slotId: entry.slot.id,
        slotVersion: entry.slot.version,
        path: entry.slot.path,
        rightSize: rightSizeIds.has(entry.slot.id),
        safe: reason === null,
        reason,
      });
    }
  }
  return candidates;
}
