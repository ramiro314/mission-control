import type { WorktreeClaim, WorktreesConfig } from "./protocol.ts";
import type { ProcessSession } from "./storage-health.ts";
import type { TerminalBackendId } from "./terminal.ts";
import type { AutomaticCleanupView } from "./worktree-automatic-cleanup.ts";

export const WORKTREE_INVENTORY_LIMITS = {
  repositories: 128,
  slotsPerRepository: 128,
  legacyItems: 256,
  textBytes: 2048,
  /** Occupants listed on one slot card; `processes.count` still counts every one. */
  occupantsPerSlot: 16,
  /** One occupant's command line, in UTF-8 bytes. */
  occupantCommandBytes: 512,
  previewTokens: 128,
  /** One bulk destroy selection. Matches one pool's slot bound; a selection may span pools. */
  bulkSlots: 128,
  /**
   * Queued, running, and undismissed failed background operations listed at once. A full list
   * refuses new submissions; it never evicts a failure report to make room.
   */
  operations: 64,
} as const;

/**
 * What a slot's history row records (`worktree_slot_history.kind`). Append-only: a later build
 * adds a value, it never renames or reorders one.
 */
export const WORKTREE_HISTORY_KINDS = ["transition", "operation", "observation", "claim", "seed", "provisioning"] as const;
export type WorktreeHistoryKind = (typeof WORKTREE_HISTORY_KINDS)[number];

/** Who caused a history row (`worktree_slot_history.actor`). Append-only, like the kinds. */
export const WORKTREE_HISTORY_ACTORS = ["automatic", "operator", "owner"] as const;
export type WorktreeHistoryActor = (typeof WORKTREE_HISTORY_ACTORS)[number];

/** Which operation an `operation` row records (`.operation`). Append-only, like the kinds. */
export const WORKTREE_HISTORY_OPERATIONS = ["return", "destroy", "prune", "warm", "recover", "repair", "kill", "forget"] as const;
export type WorktreeHistoryOperation = (typeof WORKTREE_HISTORY_OPERATIONS)[number];

/** How an `operation` row's operation ended (`.outcome`). Append-only, like the kinds. */
export const WORKTREE_OPERATION_OUTCOMES = ["done", "refused", "partial", "failed"] as const;
export type WorktreeOperationOutcome = (typeof WORKTREE_OPERATION_OUTCOMES)[number];

export const WORKTREE_HISTORY_LIMITS = {
  /** One page of `GET /api/worktrees/:slotId/history`. */
  pageEntries: 50,
  /** One row's reason, and one row's detail, in UTF-8 bytes. */
  textBytes: 2048,
  /** One row's JSON meta, in UTF-8 bytes. */
  metaBytes: 2048,
  retentionDays: 90,
  rowsPerPool: 2000,
  /** How many of a pool's newest new slots its row's timings cover. */
  timingWindowSlots: 10,
} as const;

/**
 * What a timed step's history row says in `outcome`. Persisted and read back by exact value (a
 * pool's summary counts `new` and `placed`), so these are append-only like the kinds. A
 * provisioning row exists only for a granted lease, so its outcome says which slot was granted.
 */
export const WORKTREE_PROVISIONING_OUTCOMES = ["new", "reused"] as const;
export type WorktreeProvisioningOutcome = (typeof WORKTREE_PROVISIONING_OUTCOMES)[number];
export const WORKTREE_CLAIM_OUTCOMES = ["skipped", "succeeded", "failed", "shutdown", "unrecorded"] as const;
export type WorktreeClaimOutcome = (typeof WORKTREE_CLAIM_OUTCOMES)[number];
export const WORKTREE_SEED_OUTCOMES = ["placed", "none", "abandoned", "interrupted", "unrecorded"] as const;
export type WorktreeSeedOutcome = (typeof WORKTREE_SEED_OUTCOMES)[number];

/** A slot's newest row of one timed kind, as its card shows it. */
export interface WorktreeTimingView {
  at: number;
  /** Read as a string, like a history row's: a value a later build appended stays readable. */
  outcome: string | null;
  durationMs: number | null;
  reason: string | null;
  /**
   * The sibling a seed copied from, on a seed row an older build wrote (seeding was removed).
   * Null on every other row.
   */
  sourceOrdinal: number | null;
  /** Whether that sibling was quarantined, so the seed held its slot lock rather than a lease. */
  sourceQuarantined: boolean;
}

export interface WorktreeSlotTimingsView {
  provisioning: WorktreeTimingView | null;
  claim: WorktreeTimingView | null;
}

/** A pool's newest new slots, at most `timingWindowSlots` of them, read from history. */
export interface WorktreePoolTimingsView {
  newSlots: number;
  /** Null when no new slot is on record, since the table arrived or retention dropped them. */
  medianProvisioningMs: number | null;
}

export type WorktreeRiskKey =
  | "dirty"
  | "unlanded"
  | "leased"
  | "domain-owned"
  | "occupied"
  | "unknown-occupancy"
  | "quarantined"
  | "over-capacity"
  | "legacy-unverifiable"
  | "foreign"
  /** Git no longer recognizes the slot, so nothing in it can be checked before deletion. */
  | "unverifiable"
  /** A leftover checkout holds files no commit has; they are archived before it is removed. */
  | "local-files";

/**
 * Who may hold a native slot's lease: the one list the allocator validates against, the slot
 * row's owner is read back through, and Settings names. `warm` is maintenance holding the slot
 * for a moment, and is never a task.
 */
export const WORKTREE_OWNER_KINDS = ["task", "check", "manual", "warm"] as const;
export type WorktreeOwnerKind = (typeof WORKTREE_OWNER_KINDS)[number];

export function isWorktreeOwnerKind(value: unknown): value is WorktreeOwnerKind {
  return typeof value === "string" && (WORKTREE_OWNER_KINDS as readonly string[]).includes(value);
}

export interface WorktreeOwnerView {
  /** Persisted task retention deadline, when a matching activity clock exists. */
  cleanupDueAt?: number;
  kind: WorktreeOwnerKind;
  key: string;
  label: string;
}

export interface WorktreeProcessSummary {
  state: "known" | "unknown";
  count: number | null;
  reason: string | null;
}

/** A process whose working directory is inside a slot, as the occupancy inspection saw it. */
export interface WorktreeOccupantView {
  pid: number;
  /** Bounded to `WORKTREE_INVENTORY_LIMITS.occupantCommandBytes`. */
  command: string;
  /** Epoch milliseconds of the process's start, as `ps` reports it. */
  startedAt: number;
  /** What the process is, when something names it. A name never makes it safe to ignore. */
  knownOwner: string | null;
  /** The live session it belongs to, with its name bounded like any other inventory text. */
  session?: ProcessSession | null;
}

/**
 * The last time automatic recovery refused this quarantined slot, and the exact path that
 * blocked it: the first work entry the reset would discard, relative to the slot, or the slot's
 * absolute `index.lock` path. `blocking` is null for a refusal no single path explains, such as
 * a live owner.
 */
export interface WorktreeRecoveryRefusalView {
  at: number;
  reason: string;
  blocking: { kind: "tracked" | "untracked" | "ignored" | "unpushed" | "lock"; path: string } | null;
}

export type WorktreeDefaultRelation = "merged" | "unmerged" | "unknown";

/**
 * Where a claim variable's value would come from for a step that names it. Never the value.
 */
export type WorktreeClaimVariableSource = "daemon" | "loginShell";

export interface WorktreeClaimVariableView {
  name: string;
  present: boolean;
  /** Null when missing: unset or empty in both, or carrying the daemon's own token. */
  source: WorktreeClaimVariableSource | null;
}

/**
 * A slot's dependency state as Settings shows it.
 *
 * - `never`: no claim has run in this slot.
 * - `current`: the last claim succeeded and its fingerprint matches the default branch's (or
 *   the default could not be read, or the claim lists no fingerprint paths).
 * - `stale`: the last claim succeeded, but at a fingerprint the last fetched default branch no
 *   longer has. The next lease runs the steps again.
 * - `installing`: a claim is running in this slot right now.
 * - `failed`: the last claim failed, timed out or was stopped.
 * - `interrupted`: a claim was cut off by a restart. The next claim starts cold.
 */
export type WorktreeSlotDependencyState =
  | "never"
  | "current"
  | "stale"
  | "installing"
  | "failed"
  | "interrupted";

/** What every dependency state carries. */
interface WorktreeSlotDependenciesBase {
  /** The commit the slot's recorded fingerprint was taken at. */
  fingerprintSha: string | null;
  /** When the last claim settled. */
  claimedAt: number | null;
}

/**
 * A failed claim, field by field. The daemon decodes its own record; the browser never parses
 * prose. Claim variable values are removed from `reason` and `tail` before they are stored.
 */
export interface WorktreeClaimFailureView {
  /** Null, with `stepCount` and `command`, only for a failure an earlier build recorded as text. */
  step: number | null;
  stepCount: number | null;
  command: string | null;
  reason: string;
  /** The step's last output. Empty when it printed nothing. */
  tail: string;
  /** Output bytes dropped from the front of the tail. */
  truncatedBytes: number;
  /**
   * An earlier build stored this failure's output before values were redacted from it, so the
   * daemon does not send it at all. `tail` is then empty.
   */
  tailWithheld: boolean;
}

/**
 * A slot's dependency state. Each state carries exactly its own facts, so a reader switches on
 * `state` and never has to know which other fields happen to be null alongside it.
 */
export type WorktreeSlotDependenciesView =
  | (WorktreeSlotDependenciesBase & { state: "never" })
  | (WorktreeSlotDependenciesBase & {
      state: "current";
      /** The default-branch commit it was judged against; null when none could be. */
      defaultSha: string | null;
    })
  | (WorktreeSlotDependenciesBase & {
      state: "stale";
      /** The fetched default-branch commit whose dependencies differ. */
      defaultSha: string;
    })
  | (WorktreeSlotDependenciesBase & {
      state: "installing";
      /** The running claim's own id, which Stop names so it can only ever stop this claim. */
      claimId: string;
      /** When this claim began, for its elapsed time. */
      startedAt: number;
      /** Null until the first step starts: the fingerprint is still being read. */
      step: { step: number; stepCount: number; command: string; startedAt: number } | null;
    })
  | (WorktreeSlotDependenciesBase & { state: "failed"; failure: WorktreeClaimFailureView })
  | (WorktreeSlotDependenciesBase & { state: "interrupted" });

export interface NativeWorktreeSlotView {
  id: string;
  poolId: string;
  provider: "mission";
  ordinal: number;
  state: string;
  version: number;
  path: string;
  owner: WorktreeOwnerView | null;
  leaseAgeMs: number | null;
  /**
   * When a live lease's checkout last changed in a way Git can see, set only once that is at
   * least `staleLeaseDays` ago. The card then shows a `stale` chip. Nothing is reclaimed on it.
   */
  staleSince: number | null;
  head: string | null;
  defaultRelation: WorktreeDefaultRelation;
  dirty: boolean | null;
  processes: WorktreeProcessSummary;
  /** Empty when occupancy is unknown; at most `WORKTREE_INVENTORY_LIMITS.occupantsPerSlot`. */
  occupants: WorktreeOccupantView[];
  diskBytes: number | null;
  /**
   * The operation or dependency claim holding this slot's lock when inventory looked, or null.
   * Inventory runs no Git in a busy slot: `head` is its last recorded HEAD, and `dirty` and
   * `defaultRelation` are unknown until it is free.
   */
  busy: string | null;
  quarantineReason: string | null;
  /**
   * When the slot entered quarantine. Null when it is not quarantined, or when it was
   * quarantined by a build that did not record the time.
   */
  quarantinedAt: number | null;
  /**
   * Whether Reconcile returns this quarantined slot to available once every safety fact is
   * proven again (a failed observation, holding no lease), or it stays until an operator acts:
   * a positively bad fact, an unproven mutation, or any quarantine that still holds a lease,
   * which recovery never releases. Null when the slot is not quarantined.
   */
  quarantineRecoverable: boolean | null;
  diagnostic: string | null;
  /**
   * Why the last observation of this slot failed, even after its retry, until a read
   * succeeds. A failed read leaves the slot in its state, whatever that is.
   */
  observationFailure: string | null;
  /** Only on a quarantined slot, and only for the quarantine it is in now. */
  recoveryRefusal: WorktreeRecoveryRefusalView | null;
  /**
   * Git no longer recognizes this slot: the repository's worktree list does not name it, and
   * what is on disk is provably not a worktree (or nothing is). A re-cloned or moved main
   * checkout leaves every slot like this. Recovery can never prove such a slot through Git,
   * so Destroy is its only way out, and its preview asks the operator to accept that the
   * files cannot be checked first.
   */
  orphaned: boolean;
  /**
   * `recover` is offered on a quarantined slot no live owner references: it removes a stale
   * `index.lock` when no Git process uses the slot, then resets it to available. `return` is
   * offered on a leased slot, and on a quarantined one whose active owner is still referenced:
   * that owner's ordinary return brings it back. `forget` is the fallback when Repair refuses or
   * cannot prove a result: it deletes the folder, the registration and the row, from a preview.
   */
  actions: Array<"return" | "destroy" | "warm" | "recover" | "repair" | "forget" | "rebuildLayer">;
  /**
   * The paths the slot keeps between leases, while Lease-owned slot state is on and a layer is
   * recorded. Absent while the flag is off or the layer is unknown.
   */
  preparedLayer?: string[];
  /**
   * Lease-owned slot state's one hold: why this quarantined slot waits for its task's completion
   * archive before it is rebuilt. Absent whenever the slot is not held or the flag is off.
   */
  heldReason?: string;
  /**
   * Lease-owned slot state: what ends this quarantine when Reconcile cannot. `rebuild` when
   * maintenance rebuilds the slot in the background, `task` when it waits for its task to end
   * and its archive to be saved, and `operator` while a manual lease holds it or its rebuild,
   * by maintenance or after its task's archive, would be refused for a volume mounted inside it. Absent whenever the slot is not quarantined or the
   * flag is off.
   */
  rebuildOutlook?: "rebuild" | "task" | "operator";
  /** Null when the pool has no dependency claim configured. */
  dependencies: WorktreeSlotDependenciesView | null;
  /**
   * The log of the most recent Warm that held this slot, kept on the slot row so it stays
   * reachable after a restart. Null when no Warm has held it, or that log is gone.
   */
  warmLog: WorktreeWarmLogView | null;
  /** The last provisioning and claim in this slot's history. */
  timings: WorktreeSlotTimingsView;
  /** This slot's newest history row, which is what tells an open History to read again. */
  lastHistoryId: number | null;
}

/** A Warm operation's full log, under the daemon's state directory. */
export interface WorktreeWarmLogView {
  /** The operation id, which names the log: `logs/worktree-warm/<id>.log`. */
  id: string;
  /** The log's absolute path on the daemon's disk. */
  path: string;
}

export interface WorktreeRepositoryView {
  id: string;
  name: string;
  root: string;
  commonDirectory: string;
  poolPath: string;
  policy: {
    enabled: boolean;
    maxSlots: number;
    preservePaths?: string[];
    setupArgv: string[] | null;
    claim: WorktreeClaim | null;
  };
  /**
   * Every variable name the pool's claim lists, once, with whether a step would receive it.
   * Empty when there is no claim. Values never leave the daemon.
   */
  claimVariables: WorktreeClaimVariableView[];
  counts: {
    total: number;
    leased: number;
    available: number;
    quarantined: number;
    overCapacity: number;
  };
  diskBytes: number | null;
  lastReconciledAt: number | null;
  reconciliationError: string | null;
  /**
   * Lease-owned slot state: the pool rebuilt at least three slots automatically in the last day.
   * `since` is the earliest of them. A notice to read, never an action to take. Absent otherwise.
   */
  rebuildNotice?: { count: number; since: number };
  status: "ready" | "attention" | "unavailable";
  timings: WorktreePoolTimingsView;
  slots: NativeWorktreeSlotView[];
}

export type LegacyWorktreeClassification =
  | "ownedExact"
  | "identityUnverifiable"
  | "foreign"
  | "unreadable";

export interface LegacyWorktreeView {
  id: string;
  classification: LegacyWorktreeClassification;
  repoRoot: string;
  path: string;
  owner: { kind: "task" | "check"; id: string; position?: number } | null;
  leaseId: string | null;
  holder: string | null;
  acquiredAt: string | null;
  processes: WorktreeProcessSummary;
  dirty: boolean | null;
  canReturn: boolean;
  diagnostic: string | null;
}

export interface LegacyWorktreeInventory {
  capability: {
    kind: "missing" | "diagnostic-only" | "conditional-json";
    version: string | null;
    diagnostic: string | null;
  };
  totals: Record<LegacyWorktreeClassification, number>;
  items: LegacyWorktreeView[];
}

export interface WorktreeInventory {
  config: WorktreesConfig;
  observedAt: number;
  revision: string;
  repositories: WorktreeRepositoryView[];
  legacy: LegacyWorktreeInventory;
  /** Executed previews still queued or running in the background, and failures not yet dismissed. */
  operations: WorktreeOperationView[];
  /** Present only while the leftover checkouts preview is on. */
  leftovers?: WorktreeLeftoversView;
  /** Present only while the automatic worktree cleanup preview is on. */
  automaticCleanup?: AutomaticCleanupView;
  /** Worktrees > Unowned trees: unreferenced folders kept because they hold work. */
  unownedTrees?: UnownedTreeView[];
}

/**
 * A folder under `worktrees/` or `check-worktrees/` that no task, check or slot names and that
 * the inventory could not prove disposable, with why. Only the operator's previewed discard
 * removes it.
 */
export interface UnownedTreeView {
  path: string;
  reason: string;
}

/**
 * What a directory under `worktrees/` or `check-worktrees/` that no task, check or managed
 * session owns turned out to be, read without Git.
 *
 * - `empty`: nothing in it but empty folders.
 * - `residue`: no Git link at all, but it holds files.
 * - `orphaned`: its `.git` names an administrative directory that no longer exists, in a
 *   repository Mission Control knows about. Re-cloning the main checkout leaves these.
 * - `unknown-repository`: orphaned like the above, but in a repository Mission Control does
 *   not know about, such as a renamed old clone. Listed, never cleaned here.
 * - `registered`: Git still registers it as a worktree. Listed, never cleaned here.
 * - `unreadable`: anything a read could not settle. Listed, never cleaned here.
 */
export type LeftoverCheckoutKind =
  | "empty"
  | "residue"
  | "orphaned"
  | "unknown-repository"
  | "registered"
  | "unreadable";

/** The ids a leftover checkout is named by in requests: its root and directory name. */
export type LeftoverCheckoutRoot = "task" | "check";

export const LEFTOVER_CHECKOUT_ID = /^(task|check)\/([^/]{1,200})$/;

export function leftoverCheckoutId(root: LeftoverCheckoutRoot, name: string): string {
  return `${root}/${name}`;
}

export function parseLeftoverCheckoutId(id: string): { root: LeftoverCheckoutRoot; name: string } | null {
  const match = LEFTOVER_CHECKOUT_ID.exec(id);
  if (!match || match[2] === "." || match[2] === ".." || match[2]!.includes("\0")) return null;
  return { root: match[1] as LeftoverCheckoutRoot, name: match[2]! };
}

export interface LeftoverCheckoutView {
  /** `task/<name>` or `check/<name>`: what a removal request names. */
  id: string;
  root: LeftoverCheckoutRoot;
  name: string;
  path: string;
  kind: LeftoverCheckoutKind;
  /** The known repository an orphan belongs to, by its main checkout root. */
  repository: string | null;
  /** From a background measurement; null until it finishes or when it could not. */
  diskBytes: number | null;
  /** Whether a removal preview is offered. The preview still decides whether it may run. */
  removable: boolean;
  /** Why it is not removable, or what removal will have to do first. */
  note: string | null;
}

/** A `git worktree` registration in a known repository whose checkout no longer exists. */
export interface DeadWorktreeRegistrationView {
  id: string;
  /** The repository's main checkout root. */
  repository: string;
  /** The administrative directory's name under `<git dir>/worktrees/`. */
  name: string;
  /** The checkout the registration names, which is gone. */
  path: string;
  removable: boolean;
  note: string | null;
}

/** An empty `<pool>/<ordinal>/` directory that no slot row names. */
export interface EmptyPoolOrdinalView {
  poolId: string;
  ordinal: number;
  path: string;
}

export interface WorktreeLeftoversView {
  /** Whether each root could be listed completely. */
  roots: Record<LeftoverCheckoutRoot, "complete" | "truncated" | "absent" | "unreadable">;
  /** Census entries that a task, check or managed session owns; cleaned with their owner. */
  owned: number;
  entries: LeftoverCheckoutView[];
  registrations: DeadWorktreeRegistrationView[];
  emptyOrdinals: EmptyPoolOrdinalView[];
  /** Measured bytes of the removable entries, and how many of them are not measured yet. */
  bytes: number;
  unmeasured: number;
}

/** Whether every root was read to its end, so an empty listing means nothing is left over. */
export function leftoverRootsComplete(leftovers: Pick<WorktreeLeftoversView, "roots">): boolean {
  return Object.values(leftovers.roots).every((state) => state === "complete" || state === "absent");
}

export type WorktreeActionRequest =
  | { action: "return"; slotId: string }
  | { action: "recover"; slotId: string }
  /** Run Git's own fixes on a slot quarantined for its registration, then recover it. */
  | { action: "repair"; slotId: string }
  /** Delete a quarantined slot's folder, registration and row. Offered only from its card. */
  | { action: "forget"; slotId: string }
  /**
   * Discard and remove a folder under `worktrees/` or `check-worktrees/` that no task or
   * check names and that the unowned tree inventory kept because it holds work. `path` must be
   * the real path of a tree the inventory currently keeps.
   */
  | { action: "removeUnowned"; path: string }
  /** Remove an idle slot's prepared layer so its next lease reinstalls it (Lease-owned slot state). */
  | { action: "rebuildLayer"; slotId: string }
  | { action: "prune"; poolId: string; mode: "safe" | "rightSize" }
  | { action: "reconcile"; poolId: string }
  | {
      action: "destroy";
      target:
        | { kind: "slot"; slotId: string }
        | { kind: "slots"; slotIds: string[] }
        | { kind: "pool"; poolId: string };
    }
  | {
      action: "legacyReturn";
      owner: { kind: "task" | "check"; id: string; position?: number };
    }
  | {
      /**
       * Prepare idle slots ahead of time: one available slot, or every available slot of a pool.
       * Each is held under a `warm` lease, fetched, reset to origin's default branch, claimed
       * under the pool's claim, and returned as available.
       */
      action: "warm";
      target: { kind: "slot"; slotId: string } | { kind: "pool"; poolId: string };
    }
  /**
   * Remove exactly these idle slots, the set Settings > Storage's idle-cache budget chose.
   * Every one must still be a safe prune candidate when the preview is built and again when
   * it runs; one that is not blocks the preview rather than being dropped from it.
   */
  | { action: "trimIdle"; slotIds: string[] }
  /** Leftover checkouts by id (`task/<name>`, `check/<name>`), as one fixed set. */
  | { action: "removeLeftovers"; entries: string[] }
  /** Dead `git worktree` registrations by id, as one fixed set. */
  | { action: "pruneRegistrations"; registrationIds: string[] }
  /** Every empty ordinal directory of one pool that no slot row names. */
  | { action: "removeEmptyOrdinals"; poolId: string };

export interface WorktreeActionRisk {
  key: WorktreeRiskKey;
  label: string;
  acknowledgeable: boolean;
}

export interface WorktreeActionAffected {
  /** `leftover` is a directory, registration or folder that no owner holds. */
  provider: "mission" | "treehouse" | "git" | "leftover";
  id: string;
  path: string;
  owner: WorktreeOwnerView | null;
  version: number | null;
  /** Opaque digest of bounded provider/Git/process facts used only for stale-preview binding. */
  safetyRevision: string;
  diskBytes: number | null;
}

export interface WorktreeRecoveryCheck {
  label: string;
  status: "passed" | "failed" | "unavailable";
  detail: string;
}

export interface WorktreeActionPreview {
  recovery?: {
    reason: string | null;
    category: string | null;
    quarantinedAt: number | null;
    checks: WorktreeRecoveryCheck[];
  };
  token: string;
  request: WorktreeActionRequest;
  inventoryRevision: string;
  expiresAt: number;
  affected: WorktreeActionAffected[];
  risks: WorktreeActionRisk[];
  requiredAcknowledgements: WorktreeRiskKey[];
  allowed: boolean;
  blockers: string[];
  consequences: string[];
}

export interface WorktreeActionExecuteRequest {
  token: string;
  acknowledgements: WorktreeRiskKey[];
}

export interface WorktreeActionExecuteResult {
  ok: true;
  action: WorktreeActionRequest["action"];
  message: string;
}

/**
 * An accepted Execute. The token and acknowledgements were checked before the daemon
 * answered; the safety recheck and the mutation run afterwards, in order, in the background.
 */
export interface WorktreeActionSubmitResult {
  ok: true;
  operation: WorktreeOperationView;
}

/**
 * What a Warm did to one of its targets.
 *
 * - `pending`: not reached yet.
 * - `running`: held under the Warm's lease right now.
 * - `warmed`: its dependencies now match origin's default branch (the steps ran or were skipped).
 * - `claimFailed`: it was warmed, but the claim failed; the slot is back with a failed state.
 * - `skipped`: never touched, because it was not idle when its turn came (leased, quarantined,
 *   gone, or the pool changed).
 * - `cancelled`: Cancel landed before or while it ran. One it was running on is back in the pool.
 * - `failed`: something other than the claim went wrong; `detail` says what.
 */
export type WorktreeWarmTargetOutcome =
  | "pending"
  | "running"
  | "warmed"
  | "claimFailed"
  | "skipped"
  | "cancelled"
  | "failed";

export interface WorktreeWarmTargetView {
  slotId: string;
  ordinal: number;
  path: string;
  outcome: WorktreeWarmTargetOutcome;
  detail: string | null;
}

/** A Warm operation's own facts, beside the shared operation fields. */
export interface WorktreeWarmOperationView {
  targets: WorktreeWarmTargetView[];
  /** The last output of the running Warm, claim variable values removed. */
  tail: string;
  /** Output bytes dropped from the front of `tail`. */
  truncatedBytes: number;
  /** Null until the Warm first holds a slot: a Warm that skipped everything writes no log. */
  log: WorktreeWarmLogView | null;
  /** Cancel was asked for; the running step is being stopped. */
  cancelRequested: boolean;
}

export interface WorktreeOperationView {
  id: string;
  request: WorktreeActionRequest;
  /**
   * `finished` is a Warm that ran to its end, kept so its results and log stay readable until
   * it is dismissed. Every other operation that succeeds leaves the list.
   */
  state: "queued" | "running" | "failed" | "finished";
  /** The exact paths the accepted preview showed. Pending ones are withheld from new actions. */
  targets: Array<{ provider: WorktreeActionAffected["provider"]; id: string; path: string }>;
  error: string | null;
  /** The failure was a stale preview: state moved after it was shown, so preview again. */
  changed: boolean;
  /** The exact slots this operation removes, fixed when it was accepted. Empty for non-removals. */
  removals: Array<{ id: string; path: string }>;
  /**
   * Slots whose removal was confirmed before this operation stopped. Empty unless a failure
   * came partway through a set: those slots are gone, and the rest were left in place.
   */
  completed: Array<{ id: string; path: string }>;
  queuedAt: number;
  finishedAt: number | null;
  /** Null for every action but `warm`. */
  warm: WorktreeWarmOperationView | null;
}

/** An operation still holding its targets: queued or running, not a report waiting to be read. */
export function worktreeOperationPending(operation: Pick<WorktreeOperationView, "state">): boolean {
  return operation.state === "queued" || operation.state === "running";
}

/**
 * What "Preview again" should ask for after a failure. A destroy retries only the fixed set
 * it was accepted with, minus the slots it already removed - the operator is told which ones
 * went. A pool destroy is therefore retried as that slot set, never as the pool, so a slot
 * that joined the pool after the failure cannot ride along. Nothing left to do returns null.
 */
export function worktreeRetryRequest(operation: WorktreeOperationView): WorktreeActionRequest | null {
  const request = operation.request;
  const removed = new Set(operation.completed.map((target) => target.id));
  if (request.action === "trimIdle") {
    const remaining = request.slotIds.filter((id) => !removed.has(id));
    return remaining.length === 0 ? null : { action: "trimIdle", slotIds: remaining };
  }
  if (request.action === "removeLeftovers") {
    const remaining = request.entries.filter((id) => !removed.has(id));
    return remaining.length === 0 ? null : { action: "removeLeftovers", entries: remaining };
  }
  if (request.action === "pruneRegistrations") {
    const remaining = request.registrationIds.filter((id) => !removed.has(id));
    return remaining.length === 0 ? null : { action: "pruneRegistrations", registrationIds: remaining };
  }
  if (request.action !== "destroy") return request;
  if (request.target.kind === "slot") return removed.has(request.target.slotId) ? null : request;
  const original = request.target.kind === "slots"
    ? request.target.slotIds
    : operation.removals.map((target) => target.id);
  const remaining = original.filter((id) => !removed.has(id));
  if (remaining.length === 0) return null;
  return { action: "destroy", target: { kind: "slots", slotIds: remaining } };
}

export interface OpenWorktreeRequest {
  backend: TerminalBackendId;
}
