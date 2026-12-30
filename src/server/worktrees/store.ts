import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { WorktreeSlotHistoryEntry, WorktreeSlotHistoryPage } from "../../shared/protocol.ts";
import {
  WORKTREE_HISTORY_LIMITS,
  type WorktreeClaimOutcome,
  type WorktreeHistoryActor,
  type WorktreeHistoryKind,
  type WorktreeHistoryOperation,
  type WorktreeOperationOutcome,
  type WorktreePoolTimingsView,
  type WorktreeProvisioningOutcome,
  type WorktreeSeedOutcome,
  type WorktreeSlotTimingsView,
  type WorktreeTimingView,
} from "../../shared/worktrees.ts";
import { clipUtf8Bytes } from "../util/utf8.ts";
import { INTERRUPTED_FORGET, splitObservationFailure } from "./quarantine-reasons.ts";
import type { WorktreeOwnerReference } from "./manager.ts";
import { nativeWorktreeOwnerReferenced, releasedTaskDispatch } from "./owners.ts";
import { isLeaseEnvPath } from "./lease-env.ts";

export const WORKTREE_SLOT_STATES = [
  "provisioning",
  "available",
  "leased",
  "returning",
  "pruning",
  "quarantined",
] as const;
export type WorktreeSlotState = (typeof WORKTREE_SLOT_STATES)[number];

/**
 * A slot's dependency claim state. Append-only, like the slot states: a later build adds a
 * value, it never renames one. A NULL column is "never claimed".
 *
 * - `current`: every step of the last claim succeeded; the fingerprint beside it is trusted.
 * - `claiming`: the write-ahead before a claim's first step. Only a live claim holds it, so
 *   startup finding it means the claim was interrupted.
 * - `failed`: the last claim failed, timed out or was stopped; it left no fingerprint.
 * - `interrupted`: startup found `claiming` or `seeding`. The next claim reruns every step.
 * - `seeding`: retired. Dependency seeding, which held it as its write-ahead, was removed; the
 *   value stays because an older build may have written it, and startup marks such a row
 *   `interrupted` like a cut-off `claiming`.
 */
export const WORKTREE_DEPS_STATES = ["current", "claiming", "failed", "interrupted", "seeding"] as const;
export type WorktreeDepsState = (typeof WORKTREE_DEPS_STATES)[number];

/** The write-aheads. Only a live claim holds one, so one found with no claim running was cut off. */
export const WORKTREE_DEPS_WRITE_AHEAD_STATES = ["claiming", "seeding"] as const satisfies readonly WorktreeDepsState[];

export function isDepsWriteAhead(state: string | null): boolean {
  return (WORKTREE_DEPS_WRITE_AHEAD_STATES as readonly string[]).includes(state ?? "");
}

/**
 * Whether a slot's last claim was cut off, so nothing about its dependencies can be trusted:
 * `interrupted`, a write-ahead, or a state a later build wrote.
 * Only no state at all, `current` and `failed` are settled.
 */
export function depsCutOff(state: string | null): boolean {
  return state !== null && state !== "current" && state !== "failed";
}

/**
 * Why a slot was quarantined, as a category of fact rather than its prose. Persisted in
 * `worktree_slots.quarantine_category` and append-only, like the slot states: a later build adds
 * a value, it never renames, reorders or reuses one. A NULL column is a quarantine recorded
 * before categories existed that the migration could not classify, and it is never recovered
 * automatically.
 *
 * - `observation`: an observer did not answer - the process listing, a Git read, the worktree
 *   registration list, or a domain-ownership lookup. Nothing is known to be wrong with the slot.
 * - `state`: a positively observed fact makes the slot unsafe to hand out - dirty or untracked
 *   work, an occupant, a wrong path or common directory, a moved HEAD, a missing or unsafe
 *   registration, or lease identity that is stale or incomplete.
 * - `transition`: an allocator or operator-authored mutation failed or its outcome could not be
 *   proven - a reset, creation, setup command, dependency claim record, lease commit, return,
 *   removal, or an intent startup found interrupted.
 * - `env-ownership`: an older lease has no reliable env copy record and needs operator review
 *   before the slot can be returned or rebuilt.
 */
export const ENV_COPY_OWNERSHIP_QUARANTINE = "env-ownership";
export const WORKTREE_QUARANTINE_CATEGORIES = ["observation", "state", "transition", ENV_COPY_OWNERSHIP_QUARANTINE] as const;
export type WorktreeQuarantineCategory = (typeof WORKTREE_QUARANTINE_CATEGORIES)[number];

/**
 * Which categories reconciliation may return to `available` once every safety fact is proven
 * again. Only a failed observation: it never said anything about the slot, so a later
 * observation that proves it idle is the whole of the evidence. A positively bad fact or an
 * unproven mutation stays quarantined until an operator acts on it.
 */
const QUARANTINE_RECOVERABLE: Record<WorktreeQuarantineCategory, boolean> = {
  observation: true,
  state: false,
  transition: false,
  [ENV_COPY_OWNERSHIP_QUARANTINE]: false,
};

/** The recoverable categories, for the recovery compare-and-swap. */
export const RECOVERABLE_QUARANTINE_CATEGORIES = WORKTREE_QUARANTINE_CATEGORIES
  .filter((category) => QUARANTINE_RECOVERABLE[category]);

/**
 * Whether a stored category is one recovery may act on - a necessary condition only. A slot
 * that still holds a lease is never recovered whatever its category, so a caller asking whether
 * a slot will come back uses `quarantineAutoRecoverable`. Read as a string, so NULL and a value
 * a newer build wrote both fail closed.
 */
export function quarantineRecoverable(category: string | null): boolean {
  return (RECOVERABLE_QUARANTINE_CATEGORIES as readonly string[]).includes(category ?? "");
}

/**
 * Whether reconciliation could ever return this quarantined slot to `available` on its own: a
 * recoverable category, with no active lease identity.
 * The recovery transition requires the same. A slot quarantined while it held a lease - a leased slot whose owner lookup did not
 * answer, or a legacy reservation stranded by an unanswered recheck - keeps that lease until
 * its owner returns it or an operator destroys it, so it is never promised a recovery.
 */
export function quarantineAutoRecoverable(slot: Pick<WorktreeSlotRow,
  "quarantineCategory" | "activeLeaseId" | "activeOwnerKind" | "activeOwnerKey">): boolean {
  return quarantineRecoverable(slot.quarantineCategory) &&
    slot.activeLeaseId === null && slot.activeOwnerKind === null && slot.activeOwnerKey === null;
}

/**
 * Lease-owned slot state: what ends a quarantine reconciliation cannot. `rebuild` when
 * maintenance rebuilds the slot in the background; `task` when it waits for its task to end and
 * its archive to be saved (`TaskManager.destroyTerminalQuarantines`), unless the task is gone and
 * there is no archive left to capture; `operator` while a manual lease holds it, because a manual
 * lease is its operator's until they return it, an env file needs an ownership decision, or
 * an idle slot contains local work that no active lease owns.
 */
export function rebuildOutlook(slot: Pick<WorktreeSlotRow,
  "activeLeaseId" | "activeOwnerKind" | "lastReleasedLeaseId" | "lastReleasedOwnerKind" | "quarantineCategory">,
  taskOwnerGone = false, dirty = false): "rebuild" | "task" | "operator" {
  if (slot.quarantineCategory === ENV_COPY_OWNERSHIP_QUARANTINE) return "operator";
  if (slot.activeLeaseId !== null && slot.activeOwnerKind === "manual") return "operator";
  const lastOwnerKind = slot.activeLeaseId !== null ? slot.activeOwnerKind : slot.lastReleasedOwnerKind;
  if (dirty && (lastOwnerKind === "task" || rebuildPreservesLocalWork(slot))) return "operator";
  if (lastOwnerKind === "task" && !taskOwnerGone) return "task";
  return "rebuild";
}

/** A slot used by an earlier lease can gain local work after it is returned. */
export function rebuildPreservesLocalWork(slot: Pick<WorktreeSlotRow, "activeLeaseId" | "lastReleasedLeaseId">): boolean {
  return slot.activeLeaseId === null && slot.lastReleasedLeaseId !== null;
}

/**
 * A quarantined slot that never finished provisioning: no lease holds it and none was ever
 * returned from it, so its first reservation failed (a setup command that failed, say). It never
 * served the pool, so removing it owes the pool nothing and is no rebuild.
 */
export function neverProvisioned(slot: Pick<WorktreeSlotRow, "activeLeaseId" | "lastReleasedLeaseId">): boolean {
  return slot.activeLeaseId === null && slot.lastReleasedLeaseId === null;
}

export interface TerminalTaskHandoff {
  current(): boolean;
  /** Apply inside the prune transaction. Return any publication due after commit. */
  releaseInTransaction(db: DatabaseSync): (() => void) | void;
}

type StaleLease = { leaseId: string; ownerKind: string; ownerKey: string; deleteLeased?: true };

export interface WorktreePoolRow {
  id: string;
  gitCommonDirectory: string;
  mainCheckoutRoot: string;
  poolPath: string;
  ordinalHighWater: number;
  lastReconciledAt: number | null;
  reconciliationError: string | null;
  /**
   * Lease-owned slot state's automatic rebuilds of this pool's slots, oldest first, kept for
   * `REBUILD_HISTORY_MS`. A stored value that does not parse reads as empty.
   */
  recentRebuilds: WorktreeSlotRebuild[];
  /** Warm replacements this pool's rebuilds still owe it. Paid as each one is made. */
  replacementsOwed: number;
  createdAt: number;
  updatedAt: number;
}

/** One automatic rebuild: when, which slot ordinal was removed, and the finding that caused it. */
export interface WorktreeSlotRebuild {
  at: number;
  ordinal: number;
  finding: string;
}

/** How long a pool remembers its rebuilds: the notice's window. */
export const REBUILD_HISTORY_MS = 86_400_000;
/** Rebuilds of one pool within `REBUILD_HISTORY_MS` that raise its notice. */
export const REBUILD_NOTICE_THRESHOLD = 3;
/** The most rebuilds a pool remembers, so a pool that rebuilds in a loop cannot grow its row. */
const REBUILD_HISTORY_LIMIT = 50;

/**
 * Quarantined slots leave capacity for launches while the pool rebuilds them or waits for a
 * task archive.
 */
export function countsTowardCapacity(slot: Pick<WorktreeSlotRow, "state">): boolean {
  return slot.state !== "quarantined";
}

function recentRebuilds(value: unknown): WorktreeSlotRebuild[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is WorktreeSlotRebuild =>
      typeof entry === "object" && entry !== null &&
      Number.isFinite((entry as WorktreeSlotRebuild).at) &&
      Number.isSafeInteger((entry as WorktreeSlotRebuild).ordinal) &&
      typeof (entry as WorktreeSlotRebuild).finding === "string");
  } catch {
    return [];
  }
}

export interface WorktreeSlotRow {
  id: string;
  poolId: string;
  ordinal: number;
  path: string;
  /** Read as string so a newer append-only state fails closed instead of being coerced. */
  state: string;
  version: number;
  requestedHeadSha: string | null;
  /** After checkout, the lease cleanup phase, copied env paths and saved archive omissions. */
  returnCleanupIgnored: string | null;
  currentHeadSha: string | null;
  activeLeaseId: string | null;
  /** Null for older leases without a record. An empty list proves nothing was copied. */
  leaseEnvCopies: string[] | null | "invalid";
  activeOwnerKind: string | null;
  activeOwnerKey: string | null;
  leasedAt: number | null;
  killedTaskAttempt: string | null;
  releasedTaskDispatch: number | null;
  lastReleasedLeaseId: string | null;
  lastReleasedOwnerKind: string | null;
  lastReleasedOwnerKey: string | null;
  lastUsedAt: number | null;
  quarantineReason: string | null;
  /**
   * Read as string for the same fail-closed reason as `state`: only `quarantineRecoverable`
   * interprets it. Null on every slot that is not quarantined, and on a legacy quarantine.
   */
  quarantineCategory: string | null;
  /**
   * When the slot entered quarantine. Only that transition writes it, and every transition out
   * clears it; observation refreshes never touch it. Null on a legacy quarantine.
   */
  quarantinedAt: number | null;
  lastError: string | null;
  /** Read as string for the same fail-closed reason as `state`. Null is never claimed. */
  depsState: string | null;
  depsFingerprint: string | null;
  /**
   * The prepared layer: sorted repository-relative paths, without trailing slashes, the slot
   * keeps between leases. Null is "unknown", and every ignored
   * entry is then lease output. A stored value that is not such an array also reads as null.
   */
  preparedLayer: string[] | null;
  /**
   * Lease-owned slot state's one hold: why this quarantined slot, whose last lease was a task,
   * waits for that task's completion archive before it is rebuilt. Null whenever it is not held.
   */
  heldReason: string | null;
  /** The commit the fingerprint was taken at. */
  depsFingerprintSha: string | null;
  depsClaimedAt: number | null;
  /** The last claim's failure: the failing step and its output tail. */
  depsLastError: string | null;
  /** The full log of the most recent Warm that held this slot. */
  depsLogPath: string | null;
  createdAt: number;
  updatedAt: number;
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function poolRow(row: Record<string, unknown>): WorktreePoolRow {
  return {
    id: String(row.id),
    gitCommonDirectory: String(row.git_common_dir),
    mainCheckoutRoot: String(row.main_checkout_root),
    poolPath: String(row.pool_path),
    ordinalHighWater: Number(row.ordinal_high_water),
    lastReconciledAt: row.last_reconciled_at === null ? null : Number(row.last_reconciled_at),
    reconciliationError: row.reconciliation_error === null ? null : String(row.reconciliation_error),
    recentRebuilds: recentRebuilds(row.recent_rebuilds),
    replacementsOwed: Math.max(0, Number(row.replacements_owed ?? 0) || 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// A preview grant marks its root proof when the install needs selective cleanup.
// The marker alone means there was no root proof for a subsequent preview skip.

function preparedLayer(value: unknown): string[] | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((path) => typeof path === "string" && path !== "")
      ? parsed as string[]
      : null;
  } catch {
    return null;
  }
}

function leaseEnvCopies(value: unknown): WorktreeSlotRow["leaseEnvCopies"] {
  if (value == null) return null;
  const paths = preparedLayer(value);
  return paths?.every(isLeaseEnvPath) ? paths : "invalid";
}

const LeaseCleanupSchema = z.object({
  phase: z.enum(["clean", "output"]),
  envCopies: z.array(z.string()).nullable(),
  omittedPaths: z.array(z.string().min(1)),
});
type LeaseCleanup = z.infer<typeof LeaseCleanupSchema>;

/** Older selective returns can settle only without replaying their path array. */
export function pendingReturnCleanup(slot: WorktreeSlotRow): LeaseCleanup | "legacy" | "invalid" | null {
  const raw = slot.returnCleanupIgnored;
  if (raw === null) return null;
  try {
    const record: unknown = JSON.parse(raw);
    if (Array.isArray(record) && record.every(path => typeof path === "string" && path.length > 0)) return "legacy";
    const parsed = LeaseCleanupSchema.parse(record);
    return JSON.stringify(parsed.envCopies) === JSON.stringify(slot.leaseEnvCopies) ? parsed : "invalid";
  } catch {
    return "invalid";
  }
}

function slotRow(row: Record<string, unknown>): WorktreeSlotRow {
  return {
    id: String(row.id),
    poolId: String(row.pool_id),
    ordinal: Number(row.ordinal),
    path: String(row.path),
    state: String(row.state),
    version: Number(row.version),
    requestedHeadSha: row.requested_head_sha === null ? null : String(row.requested_head_sha),
    returnCleanupIgnored: nullableString(row.return_cleanup_ignored),
    currentHeadSha: row.current_head_sha === null ? null : String(row.current_head_sha),
    activeLeaseId: row.active_lease_id === null ? null : String(row.active_lease_id),
    leaseEnvCopies: leaseEnvCopies(row.lease_env_copies),
    activeOwnerKind: row.active_owner_kind === null ? null : String(row.active_owner_kind),
    activeOwnerKey: row.active_owner_key === null ? null : String(row.active_owner_key),
    leasedAt: row.leased_at === null ? null : Number(row.leased_at),
    killedTaskAttempt: nullableString(row.killed_task_attempt),
    releasedTaskDispatch: row.released_task_dispatch == null ? null : Number(row.released_task_dispatch),
    lastReleasedLeaseId:
      row.last_released_lease_id === null ? null : String(row.last_released_lease_id),
    lastReleasedOwnerKind:
      row.last_released_owner_kind === null ? null : String(row.last_released_owner_kind),
    lastReleasedOwnerKey:
      row.last_released_owner_key === null ? null : String(row.last_released_owner_key),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    quarantineReason: row.quarantine_reason === null ? null : String(row.quarantine_reason),
    quarantineCategory: nullableString(row.quarantine_category),
    quarantinedAt: row.quarantined_at === null || row.quarantined_at === undefined
      ? null
      : Number(row.quarantined_at),
    lastError: row.last_error === null ? null : String(row.last_error),
    depsState: nullableString(row.deps_state),
    depsFingerprint: nullableString(row.deps_fingerprint),
    preparedLayer: preparedLayer(row.prepared_layer),
    heldReason: nullableString(row.held_reason),
    depsFingerprintSha: nullableString(row.deps_fingerprint_sha),
    depsClaimedAt: row.deps_claimed_at === null || row.deps_claimed_at === undefined
      ? null
      : Number(row.deps_claimed_at),
    depsLastError: nullableString(row.deps_last_error),
    depsLogPath: nullableString(row.deps_log_path),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A row's fields beyond the slot it belongs to. Only what a writer knows; the rest stays NULL. */
interface WorktreeHistoryInput {
  at: number;
  kind: WorktreeHistoryKind;
  fromState: string | null;
  toState: string | null;
  reason: string | null;
  /** Never a claim step's output: only a failed read's or a Git command's bounded reason. */
  detail?: string | null;
  operation?: WorktreeHistoryOperation | null;
  outcome?: string | null;
  actor: WorktreeHistoryActor;
  durationMs?: number | null;
  meta?: Record<string, unknown> | null;
}

/** One finished operation's entry for one slot. */
export interface WorktreeOperationEntry {
  at: number;
  operation: WorktreeHistoryOperation;
  outcome: WorktreeOperationOutcome;
  reason: string | null;
  actor: WorktreeHistoryActor;
  durationMs: number;
  meta?: Record<string, unknown> | null;
}

/** What a transition's history row says; the store fills in the states on either side of it. */
type WorktreeTransitionEntry = Pick<WorktreeHistoryInput, "reason" | "detail" | "actor">;

/** A timed step's history row: when it ended, how long it took, and how it came out. */
export type WorktreeTimingEntry =
  & Pick<WorktreeHistoryInput, "at" | "reason" | "detail" | "actor" | "meta">
  & { durationMs: number }
  & (
    | { kind: "provisioning"; outcome: WorktreeProvisioningOutcome }
    | { kind: "claim"; outcome: WorktreeClaimOutcome }
    | { kind: "seed"; outcome: WorktreeSeedOutcome }
  );

function boundedMeta(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta) return null;
  const json = JSON.stringify(meta);
  return Buffer.byteLength(json, "utf8") <= WORKTREE_HISTORY_LIMITS.metaBytes ? json : '{"truncated":true}';
}

function parsedMeta(json: string | null): Record<string, unknown> | null {
  if (json === null) return null;
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function historyEntry(row: Record<string, unknown>): WorktreeSlotHistoryEntry {
  return {
    id: Number(row.id),
    slotId: String(row.slot_id),
    ordinal: Number(row.ordinal),
    at: Number(row.at),
    kind: String(row.kind),
    fromState: nullableString(row.from_state),
    toState: nullableString(row.to_state),
    reason: nullableString(row.reason),
    detail: nullableString(row.detail),
    operation: nullableString(row.operation),
    outcome: nullableString(row.outcome),
    actor: nullableString(row.actor),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    meta: parsedMeta(nullableString(row.meta)),
  };
}

function timingView(row: Record<string, unknown> | undefined): WorktreeTimingView | null {
  if (!row) return null;
  const meta = parsedMeta(nullableString(row.meta));
  const source = meta?.sourceOrdinal;
  return {
    at: Number(row.at),
    outcome: nullableString(row.outcome),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    reason: nullableString(row.reason),
    sourceOrdinal: typeof source === "number" ? source : null,
    sourceQuarantined: meta?.sourceQuarantined === true,
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Who a lease's own step belongs to, unless the caller knows better: `warm` is maintenance. */
function leaseActor(ownerKind: string | null): WorktreeHistoryActor {
  return ownerKind === "warm" ? "automatic" : "owner";
}

/** "<kind>:<key>", as a history reason names a lease's owner. */
function ownerName(kind: string | null, key: string | null): string {
  return kind === null ? "no owner" : `${kind}:${key ?? "unknown"}`;
}

/**
 * The slot states a claim's writes may land in: a reservation still provisioning inside its
 * acquire, or a slot a Warm holds under its `warm` lease.
 */
export type WorktreeClaimSlotState = "provisioning" | "leased";

/** The only reader/writer for native operational pool and slot rows. */
export class WorktreeStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Run `write` in a transaction of its own, or in the one already open on this connection. */
  private transact<T>(write: () => T): T {
    const owns = !this.db.isTransaction;
    if (owns) this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = write();
      if (owns) this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      if (owns && this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {}
      }
      throw error;
    }
  }

  private record(slot: Pick<WorktreeSlotRow, "id" | "poolId" | "ordinal">, entry: WorktreeHistoryInput): void {
    const text = (value: string | null | undefined) =>
      value === null || value === undefined ? null : clipUtf8Bytes(value, WORKTREE_HISTORY_LIMITS.textBytes);
    this.db
      .prepare(
        `INSERT INTO worktree_slot_history
           (pool_id, slot_id, ordinal, at, kind, from_state, to_state, reason, detail, operation, outcome, actor, duration_ms, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slot.poolId,
        slot.id,
        slot.ordinal,
        entry.at,
        entry.kind,
        entry.fromState,
        entry.toState,
        text(entry.reason),
        text(entry.detail),
        entry.operation ?? null,
        entry.outcome ?? null,
        entry.actor,
        entry.durationMs ?? null,
        boundedMeta(entry.meta),
      );
  }

  /**
   * One provisioning, claim or seed row. These report on a step that already happened and change
   * no slot row, so unlike a transition's they stand alone, and the caller decides what a row
   * that cannot be written costs.
   */
  recordTiming(slot: Pick<WorktreeSlotRow, "id" | "poolId" | "ordinal">, entry: WorktreeTimingEntry): void {
    this.record(slot, { ...entry, fromState: null, toState: null });
  }

  /**
   * One slot transition: `write` changes the row, and its one history row commits with it. A
   * compare-and-swap that misses writes no row, and a row that cannot be written rolls the
   * transition back, so history cannot drift from the slot. Every write that raises `version`
   * comes through here, or through `reserveNew`, `removePruned` and `forget`, which record the same way.
   */
  private transition(
    slotId: string,
    now: number,
    write: () => { changes: number | bigint },
    entry: (before: WorktreeSlotRow) => WorktreeTransitionEntry,
  ): WorktreeSlotRow | null {
    return this.transact(() => {
      const before = this.slot(slotId);
      if (!before || Number(write().changes) !== 1) return null;
      const after = this.slot(slotId)!;
      this.record(after, {
        ...entry(before),
        at: now,
        kind: "transition",
        fromState: before.state,
        toState: after.state,
        meta: { version: after.version, head: after.currentHeadSha },
      });
      return after;
    });
  }

  /**
   * A write of `last_error` that is not a transition. It leaves one history row only when the
   * failed-read note appears or goes, so a pass that fails the same way again stays silent. A
   * transition that drops the note needs no row of its own: its one row is the record.
   */
  private observed(
    slotId: string,
    lastError: string | null,
    now: number,
    write: () => { changes: number | bigint },
  ): boolean {
    return this.transact(() => {
      const before = this.slot(slotId);
      if (Number(write().changes) !== 1) return false;
      const prior = splitObservationFailure(before?.lastError ?? null).failure;
      const next = splitObservationFailure(lastError).failure;
      if (before && (prior === null) !== (next === null)) {
        this.record(before, {
          at: now,
          kind: "observation",
          fromState: before.state,
          toState: before.state,
          reason: next === null ? "a read succeeded again" : "a read failed, and the slot kept its state",
          detail: next ?? prior,
          outcome: next === null ? "cleared" : "started",
          actor: "automatic",
        });
      }
      return true;
    });
  }

  /**
   * One slot's entry for a finished operation. It changes no slot, and a slot the operation
   * removed still takes one, so the slot's identity falls back to its own last history row.
   * False for an id that names neither, which is no slot at all.
   */
  recordOperation(slotId: string, entry: WorktreeOperationEntry): boolean {
    const slot = this.slot(slotId) ?? this.historicalSlot(slotId);
    if (!slot) return false;
    this.record(slot, { ...entry, kind: "operation", fromState: null, toState: null });
    return true;
  }

  private historicalSlot(slotId: string): Pick<WorktreeSlotRow, "id" | "poolId" | "ordinal"> | null {
    const row = this.db
      .prepare(`SELECT pool_id, ordinal FROM worktree_slot_history WHERE slot_id = ? ORDER BY id DESC LIMIT 1`)
      .get(slotId) as { pool_id: string; ordinal: number } | undefined;
    return row ? { id: slotId, poolId: row.pool_id, ordinal: Number(row.ordinal) } : null;
  }

  /** One page of a slot's history, newest first. A destroyed slot's rows still answer. */
  slotHistory(slotId: string, before: number | null = null): WorktreeSlotHistoryPage {
    const size = WORKTREE_HISTORY_LIMITS.pageEntries;
    const rows = (before === null
      ? this.db
          .prepare(`SELECT * FROM worktree_slot_history WHERE slot_id = ? ORDER BY id DESC LIMIT ?`)
          .all(slotId, size + 1)
      : this.db
          .prepare(`SELECT * FROM worktree_slot_history WHERE slot_id = ? AND id < ? ORDER BY id DESC LIMIT ?`)
          .all(slotId, before, size + 1)) as unknown as Record<string, unknown>[];
    const entries = rows.slice(0, size).map(historyEntry);
    return { entries, nextBefore: rows.length > size ? entries[size - 1]!.id : null };
  }

  /** The id of a slot's newest history row of any kind, or null when it has none. */
  lastHistoryId(slotId: string): number | null {
    const row = this.db.prepare(`SELECT MAX(id) AS id FROM worktree_slot_history WHERE slot_id = ?`).get(slotId) as
      { id: number | null };
    return row.id;
  }

  /** The newest provisioning and claim rows of a slot, for its card. */
  slotTimings(slotId: string): WorktreeSlotTimingsView {
    const last = (kind: "provisioning" | "claim") =>
      timingView(this.db
        .prepare(`SELECT * FROM worktree_slot_history WHERE slot_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`)
        .get(slotId, kind) as Record<string, unknown> | undefined);
    return { provisioning: last("provisioning"), claim: last("claim") };
  }

  /** A pool's newest new slots, read from history alone: each has one `new` provisioning row. */
  poolTimings(poolId: string): WorktreePoolTimingsView {
    const rows = this.db
      .prepare(
        `SELECT p.duration_ms AS duration
         FROM worktree_slot_history p
         WHERE p.pool_id = ? AND p.kind = 'provisioning' AND p.outcome = 'new'
         ORDER BY p.id DESC LIMIT ?`,
      )
      .all(poolId, WORKTREE_HISTORY_LIMITS.timingWindowSlots) as Array<{ duration: number }>;
    return {
      newSlots: rows.length,
      medianProvisioningMs: median(rows.map((row) => Number(row.duration))),
    };
  }

  /**
   * History retention, once per maintenance pass: rows past their age, then whatever a pool
   * holds beyond its cap, oldest first. A destroyed slot's rows age out like any other.
   */
  pruneHistory(now: number): number {
    const { retentionDays, rowsPerPool } = WORKTREE_HISTORY_LIMITS;
    return this.transact(() => {
      let dropped = Number(
        this.db.prepare(`DELETE FROM worktree_slot_history WHERE at < ?`).run(now - retentionDays * DAY_MS).changes,
      );
      const pools = this.db.prepare(`SELECT DISTINCT pool_id FROM worktree_slot_history`).all() as Array<{ pool_id: string }>;
      for (const { pool_id: poolId } of pools) {
        const oldestKept = this.db
          .prepare(
            `SELECT at, id FROM worktree_slot_history WHERE pool_id = ?
             ORDER BY at DESC, id DESC LIMIT 1 OFFSET ?`,
          )
          .get(poolId, rowsPerPool - 1) as { at: number; id: number } | undefined;
        if (!oldestKept) continue;
        dropped += Number(
          this.db
            .prepare(
              `DELETE FROM worktree_slot_history
               WHERE pool_id = ? AND (at < ? OR (at = ? AND id < ?))`,
            )
            .run(poolId, oldestKept.at, oldestKept.at, oldestKept.id).changes,
        );
      }
      return dropped;
    });
  }

  pools(): WorktreePoolRow[] {
    return (this.db.prepare(`SELECT * FROM worktree_pools ORDER BY created_at, id`).all() as unknown as Record<string, unknown>[])
      .map(poolRow);
  }

  poolCount(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM worktree_pools`).get() as { n: number };
    return Number(row.n);
  }

  pool(id: string): WorktreePoolRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_pools WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? poolRow(row) : null;
  }

  poolByCommonDirectory(commonDirectory: string): WorktreePoolRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_pools WHERE git_common_dir = ?`).get(
      commonDirectory,
    ) as Record<string, unknown> | undefined;
    return row ? poolRow(row) : null;
  }

  ensurePool(input: {
    id: string;
    gitCommonDirectory: string;
    mainCheckoutRoot: string;
    poolPath: string;
    now: number;
  }): WorktreePoolRow {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO worktree_pools
           (id, git_common_dir, main_checkout_root, pool_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.gitCommonDirectory,
        input.mainCheckoutRoot,
        input.poolPath,
        input.now,
        input.now,
      );
    const existing = this.poolByCommonDirectory(input.gitCommonDirectory);
    if (!existing || existing.poolPath !== input.poolPath) {
      throw new Error("native pool identity conflicts with an existing common directory or pool path");
    }
    if (existing.mainCheckoutRoot !== input.mainCheckoutRoot) {
      this.db
        .prepare(`UPDATE worktree_pools SET main_checkout_root = ?, updated_at = ? WHERE id = ?`)
        .run(input.mainCheckoutRoot, input.now, existing.id);
      return this.pool(existing.id)!;
    }
    return existing;
  }

  slots(poolId?: string): WorktreeSlotRow[] {
    const rows = poolId
      ? this.db.prepare(`SELECT * FROM worktree_slots WHERE pool_id = ? ORDER BY ordinal`).all(poolId)
      : this.db.prepare(`SELECT * FROM worktree_slots ORDER BY pool_id, ordinal`).all();
    return (rows as unknown as Record<string, unknown>[]).map(slotRow);
  }

  slot(id: string): WorktreeSlotRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_slots WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? slotRow(row) : null;
  }

  slotByPath(path: string): WorktreeSlotRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_slots WHERE path = ?`).get(path) as
      | Record<string, unknown>
      | undefined;
    return row ? slotRow(row) : null;
  }

  slotByLeaseId(leaseId: string): WorktreeSlotRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM worktree_slots
          WHERE active_lease_id = ? OR last_released_lease_id = ?
          LIMIT 1`,
      )
      .get(leaseId, leaseId) as Record<string, unknown> | undefined;
    return row ? slotRow(row) : null;
  }

  poolForSlot(slotId: string): WorktreePoolRow | null {
    const row = this.db
      .prepare(
        `SELECT p.* FROM worktree_pools p
         JOIN worktree_slots s ON s.pool_id = p.id WHERE s.id = ?`,
      )
      .get(slotId) as Record<string, unknown> | undefined;
    return row ? poolRow(row) : null;
  }

  reserveNew(input: {
    poolId: string;
    maxSlots: number;
    id: string;
    pathForOrdinal: (ordinal: number) => string;
    leaseId: string;
    ownerKind: string;
    ownerKey: string;
    requestedHeadSha: string;
    now: number;
  }): WorktreeSlotRow | null {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      // The ordinal is taken past every row, counted or not: ordinals are never reused.
      const count = this.db
        .prepare(`SELECT COALESCE(SUM(state <> 'quarantined'), 0) AS n,
          COALESCE(MAX(ordinal), 0) AS max_ordinal FROM worktree_slots WHERE pool_id = ?`)
        .get(input.poolId) as { n: number; max_ordinal: number };
      if (Number(count.n) >= input.maxSlots) {
        this.db.exec("COMMIT;");
        return null;
      }
      const pool = this.db
        .prepare(`SELECT ordinal_high_water FROM worktree_pools WHERE id = ?`)
        .get(input.poolId) as { ordinal_high_water: number } | undefined;
      const highWater = Number(pool?.ordinal_high_water);
      const maxOrdinal = Number(count.max_ordinal);
      if (
        !pool ||
        !Number.isSafeInteger(highWater) ||
        highWater < 0 ||
        !Number.isSafeInteger(maxOrdinal) ||
        maxOrdinal < 0
      ) {
        throw new Error("native pool ordinal high-water mark is invalid");
      }
      const ordinal = Math.max(highWater, maxOrdinal) + 1;
      if (!Number.isSafeInteger(ordinal)) {
        throw new Error("native pool ordinal space is exhausted");
      }
      const advanced = this.db
        .prepare(
          `UPDATE worktree_pools SET ordinal_high_water = ?, updated_at = ?
           WHERE id = ? AND ordinal_high_water = ?`,
        )
        .run(ordinal, input.now, input.poolId, highWater);
      if (Number(advanced.changes) !== 1) {
        throw new Error("native pool ordinal high-water mark could not be advanced");
      }
      this.db
        .prepare(
          `INSERT INTO worktree_slots
             (id, pool_id, ordinal, path, state, version, requested_head_sha,
              active_lease_id, active_owner_kind, active_owner_key, leased_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 'provisioning', 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.poolId,
          ordinal,
          input.pathForOrdinal(ordinal),
          input.requestedHeadSha,
          input.leaseId,
          input.ownerKind,
          input.ownerKey,
          input.now,
          input.now,
          input.now,
        );
      const reserved = this.slot(input.id)!;
      this.record(reserved, {
        at: input.now,
        kind: "transition",
        fromState: null,
        toState: reserved.state,
        reason: `new slot reserved for ${ownerName(input.ownerKind, input.ownerKey)}`,
        actor: leaseActor(input.ownerKind),
        meta: { version: reserved.version, head: null },
      });
      this.db.exec("COMMIT;");
      return reserved;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {}
      throw error;
    }
  }

  reserveAvailable(input: {
    slotId: string;
    version: number;
    leaseId: string;
    ownerKind: string;
    ownerKey: string;
    requestedHeadSha: string;
    now: number;
    /** Who caused this, when it is not the lease's owner: an operator's Warm. */
    actor?: WorktreeHistoryActor;
  }): WorktreeSlotRow | null {
    return this.transition(
      input.slotId,
      input.now,
      () => this.db
        .prepare(
          `UPDATE worktree_slots SET
             state = 'provisioning', version = version + 1, requested_head_sha = ?,
             active_lease_id = ?, active_owner_kind = ?, active_owner_key = ?, leased_at = ?,
             quarantine_reason = NULL, quarantine_category = NULL,
             quarantined_at = NULL, last_error = NULL, updated_at = ?
           WHERE id = ? AND state = 'available' AND version = ?`,
        )
        .run(
          input.requestedHeadSha,
          input.leaseId,
          input.ownerKind,
          input.ownerKey,
          input.now,
          input.now,
          input.slotId,
          input.version,
        ),
      () => ({
        reason: `reserved for ${ownerName(input.ownerKind, input.ownerKey)}`,
        actor: input.actor ?? leaseActor(input.ownerKind),
      }),
    );
  }

  /**
   * Undo a reservation that was refused before anything in the slot changed: the slot is
   * available again, exactly as `reserveAvailable` found it, with `lastError` recorded.
   */
  releaseReservation(input: {
    slotId: string;
    version: number;
    leaseId: string;
    requestedHeadSha: string | null;
    lastError: string | null;
    now: number;
    /** Who caused this, when it is not the lease's owner: an operator's Warm or Open terminal. */
    actor?: WorktreeHistoryActor;
  }): WorktreeSlotRow | null {
    return this.transition(
      input.slotId,
      input.now,
      () => this.db
        .prepare(
          `UPDATE worktree_slots SET
             state = 'available', version = version + 1, requested_head_sha = ?,
             active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL, leased_at = NULL,
             quarantine_reason = NULL, last_error = ?, updated_at = ?
           WHERE id = ? AND state = 'provisioning' AND version = ? AND active_lease_id = ?`,
        )
        .run(input.requestedHeadSha, input.lastError, input.now, input.slotId, input.version, input.leaseId),
      (before) => ({
        reason: "reservation handed back before anything in the slot changed",
        // A read that refused the reservation starts its failed-read note here, on this one row.
        detail: splitObservationFailure(input.lastError).failure,
        actor: input.actor ?? leaseActor(before.activeOwnerKind),
      }),
    );
  }

  /**
   * `registration` is the checkout registration the grant proved, which terminal cleanup later
   * requires to match (`matchesLeaseRegistration`). It follows `actor` so that a caller passing
   * one where the other belongs is a type error rather than a silently wrong history row.
   */
  finalizeLease(
    slotId: string,
    version: number,
    currentHeadSha: string,
    now: number,
    actor?: WorktreeHistoryActor,
    registration: string | null = null,
  ): WorktreeSlotRow | null {
    return this.transition(
      slotId,
      now,
      () => this.db
        .prepare(
          `UPDATE worktree_slots SET
             state = 'leased', terminal_registration = ?,
             task_claim_lease_id = CASE WHEN active_owner_kind = 'task' THEN active_lease_id END, task_claim_dispatch = NULL,
             released_task_dispatch = NULL, killed_task_attempt = NULL, version = version + 1, current_head_sha = ?, last_used_at = ?,
             last_released_lease_id = NULL, last_released_owner_kind = NULL,
             last_released_owner_key = NULL, quarantine_reason = NULL, quarantine_category = NULL,
             quarantined_at = NULL, last_error = NULL,
             updated_at = ?
           WHERE id = ? AND state = 'provisioning' AND version = ?`,
        )
        .run(registration, currentHeadSha, now, now, slotId, version),
      (before) => ({
        reason: `lease granted to ${ownerName(before.activeOwnerKind, before.activeOwnerKey)}`,
        actor: actor ?? leaseActor(before.activeOwnerKind),
      }),
    );
  }

  /** Record env paths only for the reservation that is installing them. */
  recordLeaseEnvCopies(slotId: string, version: number, leaseId: string, paths: readonly string[] | null): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET lease_env_copies = ?
      WHERE id = ? AND version = ? AND state = 'provisioning' AND active_lease_id = ?`)
      .run(paths === null ? null : JSON.stringify(paths), slotId, version, leaseId);
    return Number(changed.changes) === 1;
  }

  /** Only the lease grant can establish this identity. Legacy grants have no proof. */
  matchesLeaseRegistration(slot: WorktreeSlotRow, registration: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM worktree_slots
      WHERE id = ? AND version = ? AND state IN ('leased', 'quarantined') AND terminal_registration = ?`)
      .get(slot.id, slot.version, registration);
  }

  markReturning(
    slotId: string,
    version: number,
    targetSha: string,
    now: number,
    actor?: WorktreeHistoryActor,
  ): WorktreeSlotRow | null {
    return this.transition(
      slotId,
      now,
      () => this.db
        .prepare(
          `UPDATE worktree_slots SET
             state = 'returning', version = version + 1, requested_head_sha = ?,
             return_cleanup_ignored = NULL, last_error = NULL, updated_at = ?
           WHERE id = ? AND state IN ('leased', 'quarantined') AND version = ?`,
        )
        .run(targetSha, now, slotId, version),
      (before) => ({
        reason: `return started from ${ownerName(before.activeOwnerKind, before.activeOwnerKey)}`,
        actor: actor ?? leaseActor(before.activeOwnerKind),
      }),
    );
  }

  recordReturnCleanup(slotId: string, version: number,
    progress: LeaseCleanup): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET return_cleanup_ignored = ?
      WHERE id = ? AND state = 'returning' AND version = ? AND return_cleanup_ignored IS NULL`)
      .run(JSON.stringify(progress), slotId, version);
    return Number(changed.changes) === 1;
  }

  /** Keep archive omissions protected until ignored output has also been removed. */
  recordLeaseOutputPending(slotId: string, version: number, progress: LeaseCleanup): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET return_cleanup_ignored = ?
      WHERE id = ? AND state = 'returning' AND version = ? AND return_cleanup_ignored IS NOT NULL`)
      .run(JSON.stringify(progress), slotId, version);
    return Number(changed.changes) === 1;
  }

  /**
   * The return's reset and cleanup finished and the slot passed exact verification, so a resumed
   * return has no cleanup left to run: it may only finish the accounting.
   */
  completeReturnCleanup(slotId: string, version: number): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET return_cleanup_ignored = NULL
      WHERE id = ? AND state = 'returning' AND version = ?`).run(slotId, version);
    return Number(changed.changes) === 1;
  }

  /** The provider proved checkout never started, so the exact prior lease can retry as a normal return. */
  cancelReturnBeforeCheckout(prior: WorktreeSlotRow, returningVersion: number, now: number): boolean {
    if (prior.state !== "leased" && prior.state !== "quarantined") return false;
    return this.transition(
      prior.id,
      now,
      () => this.db.prepare(`UPDATE worktree_slots SET state = ?, version = version + 1,
        requested_head_sha = ?, last_error = ?, updated_at = ?
        WHERE id = ? AND state = 'returning' AND version = ? AND active_lease_id = ?
          AND return_cleanup_ignored IS NULL`)
        .run(prior.state, prior.requestedHeadSha, prior.lastError, now, prior.id, returningVersion, prior.activeLeaseId),
      (before) => ({
        reason: "return cancelled before its checkout started",
        actor: leaseActor(before.activeOwnerKind),
      }),
    ) !== null;
  }

  /**
   * Publish a returned slot as available. `receipt`, when given, runs in the same transaction with
   * the released row (its `lastReleased*` fields name the exact lease), so a durable record of this
   * release commits together with availability or not at all.
   */
  completeRelease(slotId: string, version: number, currentHeadSha: string, now: number, actor?: WorktreeHistoryActor,
    receipt?: (released: WorktreeSlotRow, db: DatabaseSync) => void): WorktreeSlotRow | null {
    if (!receipt) return this.completeReleaseRow(slotId, version, currentHeadSha, now, actor);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const released = this.completeReleaseRow(slotId, version, currentHeadSha, now, actor);
      if (released) receipt(released, this.db);
      this.db.exec("COMMIT");
      return released;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* the BEGIN never took */ }
      throw error;
    }
  }

  private completeReleaseRow(slotId: string, version: number, currentHeadSha: string, now: number,
    actor?: WorktreeHistoryActor): WorktreeSlotRow | null {
    return this.transition(
      slotId,
      now,
      () => this.db
        .prepare(
          `UPDATE worktree_slots SET
             state = 'available', version = version + 1, current_head_sha = ?,
             last_released_lease_id = active_lease_id,
             last_released_owner_kind = active_owner_kind,
             last_released_owner_key = active_owner_key, released_task_dispatch = ${releasedTaskDispatch},
             active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL, lease_env_copies = NULL,
             leased_at = NULL, last_used_at = ?, quarantine_reason = NULL, quarantine_category = NULL,
             quarantined_at = NULL, return_cleanup_ignored = NULL, last_error = NULL,
             updated_at = ?
           WHERE id = ? AND state = 'returning' AND version = ?`,
        )
        .run(currentHeadSha, now, now, slotId, version),
      (before) => ({
        reason: "returned to the pool",
        actor: actor ?? leaseActor(before.activeOwnerKind),
      }),
    );
  }

  /**
   * Return a quarantined slot to `available` once the manager has re-proven every safety fact.
   * The compare-and-swap repeats the parts of that proof the row itself can state, so no caller
   * can recover a slot they do not cover: only a recoverable category, only a slot with no
   * active lease, and only at the HEAD the allocator last recorded for it. Release history is
   * kept, so a late return of the last lease still answers `alreadyReleased`.
   */
  recoverQuarantined(slotId: string, version: number, head: string, now: number): WorktreeSlotRow | null {
    return this.completeQuarantineRecovery(slotId, version, head, now, false);
  }

  /** The token-authorized operator path may recover any category after the safety proof. */
  recoverQuarantinedForOperator(slotId: string, version: number, head: string, now: number): WorktreeSlotRow | null {
    return this.completeQuarantineRecovery(slotId, version, head, now, true);
  }

  private completeQuarantineRecovery(slotId: string, version: number, head: string, now: number, operator: boolean): WorktreeSlotRow | null {
    const categories = RECOVERABLE_QUARANTINE_CATEGORIES;
    return this.transition(
      slotId,
      now,
      () => this.db.prepare(
        `UPDATE worktree_slots SET state = 'available', version = version + 1,
           quarantine_reason = NULL, quarantine_category = NULL, quarantined_at = NULL,
           held_reason = NULL, last_error = NULL, updated_at = ?
         WHERE id = ? AND state = 'quarantined' AND version = ?
           ${operator ? "" : `AND quarantine_category IN (${categories.map(() => "?").join(", ")})`}
           AND current_head_sha = ?
           AND active_lease_id IS NULL AND active_owner_kind IS NULL AND active_owner_key IS NULL`,
      ).run(now, slotId, version, ...(operator ? [] : categories), head),
      (before) => operator
        ? {
          reason: `quarantine recovered by the operator: ${before.quarantineReason ?? "no recorded reason"}`,
          actor: "operator",
        }
        : {
          reason: `observation quarantine recovered: ${before.quarantineReason ?? "no recorded reason"}`,
          actor: "automatic",
        },
    );
  }

  /**
   * Undo an unused reservation, retaining release history. A successful acquisition reset
   * supplies the new HEAD when lease preparation stops after reset. Only
   * the reservation still provisioning at its own version, under its own lease, with no
   * dependency claim begun, can be undone.
   */
  cancelReservation(slotId: string, version: number, leaseId: string, now: number, resetHead?: string): WorktreeSlotRow | null {
    return this.transition(
      slotId,
      now,
      () => this.db.prepare(
        `UPDATE worktree_slots SET state = 'available', version = version + 1,
           active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL,
           current_head_sha = COALESCE(?, current_head_sha), leased_at = NULL, updated_at = ?
         WHERE id = ? AND state = 'provisioning' AND version = ? AND active_lease_id = ?
           AND COALESCE(deps_state, '') NOT IN (${WORKTREE_DEPS_WRITE_AHEAD_STATES.map(() => "?").join(", ")})`,
      ).run(resetHead ?? null, now, slotId, version, leaseId, ...WORKTREE_DEPS_WRITE_AHEAD_STATES),
      (before) => ({
        reason: "reservation cancelled before anything in the slot changed",
        actor: leaseActor(before.activeOwnerKind),
      }),
    );
  }

  /**
   * Hand an exact lease back from a slot Git no longer recognizes, without touching its files.
   * Nothing can reset such a slot, so its owner is released and the slot is held in a `state`
   * quarantine for the operator to Destroy. That category is the point: the slot is positively
   * unusable, and Reconcile must not promise to recover it. The time it first entered
   * quarantine stands. One compare-and-swap names the slot version and the whole lease.
   */
  releaseOrphaned(
    slotId: string,
    version: number,
    lease: { leaseId: string; ownerKind: string; ownerKey: string },
    reason: string,
    now: number,
  ): WorktreeSlotRow | null {
    return this.transition(
      slotId,
      now,
      () => this.db.prepare(
        `UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
           last_released_lease_id = active_lease_id,
           last_released_owner_kind = active_owner_kind,
           last_released_owner_key = active_owner_key, released_task_dispatch = ${releasedTaskDispatch},
           active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL,
           leased_at = NULL, last_used_at = ?,
           quarantine_reason = ?, quarantine_category = 'state',
           quarantined_at = CASE WHEN state = 'quarantined' AND quarantined_at IS NOT NULL THEN quarantined_at ELSE ? END,
           updated_at = ?
         WHERE id = ? AND version = ? AND state IN ('leased', 'quarantined')
           AND active_lease_id = ? AND active_owner_kind = ? AND active_owner_key = ?`,
      ).run(now, reason, now, now, slotId, version, lease.leaseId, lease.ownerKind, lease.ownerKey),
      (before) => ({ reason, actor: leaseActor(before.activeOwnerKind) }),
    );
  }

  markPruning(slotId: string, version: number, now: number,
    unreferenced: readonly WorktreeOwnerReference[],
    staleLease?: StaleLease,
    handoff?: TerminalTaskHandoff,
  ): { slot: WorktreeSlotRow; publish?: () => void } | null {
    return this.withPruneIntent(slotId, version, now, unreferenced, staleLease, handoff,
      (slot, publish) => ({ slot, publish }));
  }

  /** Commit both sides of an absent task lease together. There is no filesystem work left. */
  settleAbsentTaskSlot(slotId: string, version: number, now: number, leaseId: string, ownerKey: string,
    handoff: TerminalTaskHandoff,
  ): { settledSlotId: string; publish?: () => void } | null {
    return this.withPruneIntent(slotId, version, now, [], { leaseId, ownerKind: "task", ownerKey }, handoff,
      (slot, publish) => {
        if (!this.removePruned(slot.id, slot.version, now) || this.slot(slot.id)) throw new Error("Could not settle absent slot");
        return { settledSlotId: slot.id, publish };
      });
  }

  /**
   * Removal starts only from an operator's Destroy or prune. The version's active and
   * last-released domain references are checked in the same write transaction as the prune
   * intent, so no owner can record a lease between this read and the intent. The manager has
   * already checked pending grants and live warm owners.
   */
  private withPruneIntent<T>(slotId: string, version: number, now: number,
    unreferenced: readonly WorktreeOwnerReference[], staleLease: StaleLease | undefined,
    handoff: TerminalTaskHandoff | undefined, finish: (slot: WorktreeSlotRow, publish?: () => void) => T,
  ): T | null {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      let result: T | null = null;
      const before = this.slot(slotId);
      const leased = staleLease?.deleteLeased && staleLease.ownerKind === "task" && !!handoff;
      const allowedState = leased ? "state = 'leased'" : staleLease
        ? "state = 'quarantined'" : "state IN ('available', 'quarantined')";
      if ((!handoff || handoff.current()) && unreferenced.every((reference) => !nativeWorktreeOwnerReferenced(reference, this.db))) {
        const changed = this.db
          .prepare(
            // From here on files may be gone, so nothing may trust this tree's install again.
            `UPDATE worktree_slots SET state = 'pruning', version = version + 1,
               last_error = NULL, deps_state = NULL, deps_fingerprint = NULL, deps_installed_roots = NULL, deps_fingerprint_sha = NULL,
               updated_at = ?,
               ${handoff && staleLease ? `last_released_lease_id = active_lease_id,
               last_released_owner_kind = active_owner_kind, last_released_owner_key = active_owner_key,
               released_task_dispatch = ${releasedTaskDispatch},` : ""}
               active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL, leased_at = NULL
             WHERE id = ? AND ${allowedState} AND version = ?
               AND ${staleLease
                 ? "active_lease_id = ? AND active_owner_kind = ? AND active_owner_key = ?"
                 : "active_lease_id IS NULL AND active_owner_kind IS NULL AND active_owner_key IS NULL"}`,
          )
          .run(now, slotId, version, ...(staleLease ? [staleLease.leaseId, staleLease.ownerKind, staleLease.ownerKey] : []));
        if (Number(changed.changes) === 1 && before) {
          // Fork (slot history): every version raise writes its one transition row in the same
          // transaction.
          const pruning = this.slot(slotId)!;
          this.record(pruning, {
            at: now,
            kind: "transition",
            fromState: before.state,
            toState: pruning.state,
            reason: handoff
              ? "removal started for a finished task's slot"
              : staleLease ? "removal started; a stale lease no owner references was cleared" : "removal started",
            actor: handoff ? "automatic" : "operator",
            meta: { version: pruning.version, head: pruning.currentHeadSha },
          });
          const publish = handoff?.releaseInTransaction(this.db);
          result = finish(this.slot(slotId)!, publish || undefined);
        }
      }
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  /**
   * The one transition into quarantine. A slot already quarantined is refused rather than
   * rewritten, except when new evidence raises an env ownership hold, so its first reason,
   * category and time stand otherwise: a later observation can never relabel a positively unsafe
   * slot as a recoverable one, and `quarantined_at` is only ever the moment it entered. An
   * operator's own relabel of a quarantined slot (a Forget's write-ahead, a Repair that found
   * work) goes through `requarantine` instead.
   *
   * A never-granted reservation may be cancelled in this same CAS, but only while still
   * provisioning at its expected version under that exact lease (`reservationLeaseId`): the
   * owner cannot hold or release an identity it never received.
   *
   * A slot a Forget was cut off in keeps that reason whatever quarantines it next, a cut-off Destroy
   * included, because it is what keeps Recover and Repair away from a partly deleted install. The
   * reason that arrived is kept as the detail.
   */
  quarantine(
    slotId: string,
    category: WorktreeQuarantineCategory,
    reason: string,
    error: string | null,
    now: number,
    expectedVersion?: number,
    reservationLeaseId?: string,
    actor: WorktreeHistoryActor = "automatic",
    resetHead?: string,
  ): WorktreeSlotRow | null {
    if (reservationLeaseId && expectedVersion === undefined) return null;
    const kept = this.slot(slotId)?.quarantineReason === INTERRUPTED_FORGET && reason !== INTERRUPTED_FORGET;
    const recordedReason = kept ? INTERRUPTED_FORGET : reason;
    const recordedError = kept ? error ?? reason : error;
    const recordedCategory: WorktreeQuarantineCategory = kept ? "state" : category;
    const where = expectedVersion === undefined ? "id = ?" : "id = ? AND version = ?";
    const reservationClear = reservationLeaseId
      ? ["active_lease_id", "active_owner_kind", "active_owner_key", "leased_at"]
        .map((column) => `, ${column} = CASE WHEN active_lease_id = ? THEN NULL ELSE ${column} END`).join("")
      : "";
    const args = [recordedReason, recordedCategory, now, recordedError, now, resetHead ?? null,
      ...(reservationLeaseId ? Array<string>(4).fill(reservationLeaseId) : []),
      slotId, ...(expectedVersion === undefined ? [] : [expectedVersion])];
    // A return can find unproven env ownership while retrying an existing quarantine.
    const stateCheck = category === ENV_COPY_OWNERSHIP_QUARANTINE
      ? `(state <> 'quarantined' OR quarantine_category IS NOT '${ENV_COPY_OWNERSHIP_QUARANTINE}')`
      : "state <> 'quarantined'";
    return this.transition(
      slotId,
      now,
      () => this.db
        .prepare(
          `UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
             quarantine_reason = ?, quarantine_category = ?,
             quarantined_at = CASE WHEN state = 'quarantined' THEN quarantined_at ELSE ? END,
             last_error = ?, updated_at = ?, current_head_sha = COALESCE(?, current_head_sha)
             ${reservationClear}
           WHERE ${where} AND ${stateCheck}
             ${reservationLeaseId ? "AND state = 'provisioning'" : ""}`,
        )
        .run(...args),
      () => ({ reason: recordedReason, detail: recordedError, actor }),
    );
  }

  /**
   * An operator action's own relabel of a slot that is already quarantined: a Forget's
   * write-ahead, or a Repair that fixed the registration and found work. It is a `state`
   * quarantine whatever it replaces, so it can only narrow recovery, never widen it, and the
   * slot keeps the time it entered quarantine. A cut-off Forget's reason is kept as `quarantine`
   * keeps it.
   */
  requarantine(
    slotId: string,
    reason: string,
    error: string | null,
    now: number,
    expectedVersion: number,
    actor: WorktreeHistoryActor = "automatic",
  ): WorktreeSlotRow | null {
    const kept = this.slot(slotId)?.quarantineReason === INTERRUPTED_FORGET && reason !== INTERRUPTED_FORGET;
    const recordedReason = kept ? INTERRUPTED_FORGET : reason;
    const recordedError = kept ? error ?? reason : error;
    return this.transition(
      slotId,
      now,
      () => this.db
        .prepare(
          `UPDATE worktree_slots SET version = version + 1, quarantine_reason = ?,
             quarantine_category = 'state', quarantined_at = COALESCE(quarantined_at, ?),
             last_error = ?, updated_at = ?
           WHERE id = ? AND version = ? AND state = 'quarantined'`,
        )
        .run(recordedReason, now, recordedError, now, slotId, expectedVersion),
      () => ({ reason: recordedReason, detail: recordedError, actor }),
    );
  }

  /**
   * Record why a quarantined slot waits for its task's archive. Not a transition: the version
   * stays, so the terminal-task removal that retries later still matches. False when the slot is
   * no longer quarantined at that version.
   */
  markArchiveHeld(slotId: string, version: number, reason: string): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET held_reason = ?
      WHERE id = ? AND version = ? AND state = 'quarantined'`).run(reason, slotId, version);
    return Number(changed.changes) === 1;
  }

  /** The archive was captured: the slot no longer waits for it. */
  clearArchiveHeld(slotId: string): void {
    this.db.prepare("UPDATE worktree_slots SET held_reason = NULL WHERE id = ? AND held_reason IS NOT NULL").run(slotId);
  }

  /**
   * Remember one automatic rebuild on its pool, dropping entries older than the notice window.
   * Kept on the pool because the rebuilt slot's row is already gone. Its replacement was owed
   * before the removal began (`oweReplacement`).
   */
  recordRebuild(poolId: string, rebuild: WorktreeSlotRebuild): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db.prepare("SELECT recent_rebuilds FROM worktree_pools WHERE id = ?").get(poolId) as
        { recent_rebuilds: unknown } | undefined;
      if (row) {
        const kept = [...recentRebuilds(row.recent_rebuilds), rebuild]
          .filter((entry) => entry.at > rebuild.at - REBUILD_HISTORY_MS)
          .slice(-REBUILD_HISTORY_LIMIT);
        this.db.prepare("UPDATE worktree_pools SET recent_rebuilds = ? WHERE id = ?").run(JSON.stringify(kept), poolId);
      }
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /**
   * Owe the pool one replacement, durably, BEFORE a rebuild removes a slot: a crash during the
   * removal can then only leave a replacement owed that the pool's maximum caps, never a removed
   * slot that nothing replaces. A removal that does not happen pays it back.
   */
  oweReplacement(poolId: string): void {
    this.db.prepare("UPDATE worktree_pools SET replacements_owed = replacements_owed + 1 WHERE id = ?").run(poolId);
  }

  /** One owed replacement was made, or the pool no longer wants it, or its removal did not happen. */
  payReplacement(poolId: string): void {
    this.db.prepare(`UPDATE worktree_pools SET replacements_owed = replacements_owed - 1
      WHERE id = ? AND replacements_owed > 0`).run(poolId);
  }

  /**
   * Record the slot's prepared layer. Not a transition: the version stays, so the caller's
   * compare-and-swap still holds. False when the slot moved on from that version.
   */
  recordPreparedLayer(slotId: string, version: number, layer: readonly string[]): boolean {
    const changed = this.db.prepare("UPDATE worktree_slots SET prepared_layer = ? WHERE id = ? AND version = ?")
      .run(JSON.stringify([...layer]), slotId, version);
    return Number(changed.changes) === 1;
  }

  /**
   * Forget the prepared layer, and with it the claim fingerprint that could skip reinstalling
   * it. The next lease keeps configured preservation paths and runs setup and claim again.
   */
  clearPreparedLayer(slotId: string, version: number): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET prepared_layer = NULL, deps_fingerprint = NULL,
      deps_fingerprint_sha = NULL WHERE id = ? AND version = ?`).run(slotId, version);
    return Number(changed.changes) === 1;
  }

  /**
   * The claim's write-ahead: ONE durable write that records the intent and clears the
   * fingerprint, before any step touches the tree. Only a reservation still provisioning at
   * the exact version its claim holds can take it. The version is deliberately left alone:
   * dependency state is not a slot transition, and the lease commit's compare-and-swap still
   * names the reservation it was granted.
   */
  beginClaim(slotId: string, version: number, now: number, slotState: WorktreeClaimSlotState = "provisioning"): boolean {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET deps_state = 'claiming', deps_fingerprint = NULL,
           deps_fingerprint_sha = NULL, updated_at = ?
         WHERE id = ? AND state = ? AND version = ?`,
      )
      .run(now, slotId, slotState, version);
    return Number(changed.changes) === 1;
  }

  /** Settle a claim that held the write-ahead. A failure records no fingerprint. */
  finishClaim(
    slotId: string,
    version: number,
    outcome:
      | { state: "current"; fingerprint: string | null; sha: string }
      | { state: "failed"; error: string },
    now: number,
    slotState: WorktreeClaimSlotState = "provisioning",
  ): boolean {
    const current = outcome.state === "current";
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET deps_state = ?, deps_fingerprint = ?, deps_fingerprint_sha = ?,
           deps_claimed_at = ?, deps_last_error = ?, updated_at = ?
         WHERE id = ? AND state = ? AND version = ? AND deps_state = 'claiming'`,
      )
      .run(
        outcome.state,
        current ? outcome.fingerprint : null,
        current ? outcome.sha : null,
        now,
        current ? null : outcome.error,
        now,
        slotId,
        slotState,
        version,
      );
    return Number(changed.changes) === 1;
  }

  /**
   * Startup found a claim's write-ahead with no live claim behind it. The
   * fingerprint was already cleared by the write-ahead; clearing it again here keeps that true
   * for a row an older build might have touched.
   */
  markClaimInterrupted(slotId: string, now: number): boolean {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET deps_state = 'interrupted', deps_fingerprint = NULL,
           deps_fingerprint_sha = NULL, updated_at = ?
         WHERE id = ? AND deps_state IN (${WORKTREE_DEPS_WRITE_AHEAD_STATES.map(() => "?").join(", ")})`,
      )
      .run(now, slotId, ...WORKTREE_DEPS_WRITE_AHEAD_STATES);
    return Number(changed.changes) === 1;
  }

  /**
   * Record the log of the Warm holding this slot now, as the slot's most recent. Not a slot
   * transition, so the version is left alone. Only the Warm's own lease can write it.
   */
  setDepsLogPath(slotId: string, leaseId: string, path: string, now: number): boolean {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET deps_log_path = ?, updated_at = ?
         WHERE id = ? AND state = 'leased' AND active_lease_id = ? AND active_owner_kind = 'warm'`,
      )
      .run(path, now, slotId, leaseId);
    return Number(changed.changes) === 1;
  }

  /** Every Warm log a slot row still names. */
  depsLogPaths(): Set<string> {
    const rows = this.db
      .prepare(`SELECT deps_log_path FROM worktree_slots WHERE deps_log_path IS NOT NULL`)
      .all() as Array<{ deps_log_path: string }>;
    return new Set(rows.map((row) => String(row.deps_log_path)));
  }

  /**
   * Record what an observation saw. Never a state transition, so it leaves the version and
   * every quarantine column alone: a quarantined slot keeps the reason, category and time it
   * entered with, however often it is observed.
   */
  updateObserved(slotId: string, currentHeadSha: string | null, error: string | null, now: number): void {
    this.observed(slotId, error, now, () => this.db
      .prepare(`UPDATE worktree_slots SET current_head_sha = ?, last_error = ?, updated_at = ? WHERE id = ?`)
      .run(currentHeadSha, error, now, slotId));
  }

  /**
   * Record what the last observation of a slot found, and nothing else. The version is
   * compared and left alone: an observation is not a transition, so it never invalidates an
   * operation that judged this version, and it never lands on a slot that changed since.
   */
  noteLastError(slotId: string, version: number, error: string | null, now: number): boolean {
    return this.observed(slotId, error, now, () => this.db
      .prepare(`UPDATE worktree_slots SET last_error = ?, updated_at = ? WHERE id = ? AND version = ?`)
      .run(error, now, slotId, version));
  }

  /** The slot's row goes and its history stays, so this row's `toState` is NULL. */
  removePruned(
    slotId: string,
    version: number,
    now: number = Date.now(),
    actor: WorktreeHistoryActor = "automatic",
  ): boolean {
    return this.transact(() => {
      const before = this.slot(slotId);
      const changed = this.db
        .prepare(`DELETE FROM worktree_slots WHERE id = ? AND state = 'pruning' AND version = ?`)
        .run(slotId, version);
      if (!before || Number(changed.changes) !== 1) return false;
      this.record(before, {
        at: now,
        kind: "transition",
        fromState: before.state,
        toState: null,
        reason: "slot removed",
        actor,
        meta: { version: before.version, head: before.currentHeadSha },
      });
      return true;
    });
  }

  /**
   * Delete a quarantined slot's row for good, once Forget has removed its folder and registration.
   * The pool's high-water mark is left alone, so the ordinal is never reused. Its history stays, as
   * `removePruned`'s does, and names the operator, because only a slot card reaches this.
   */
  forget(slotId: string, version: number, now: number = Date.now()): boolean {
    return this.transact(() => {
      const before = this.slot(slotId);
      const changed = this.db
        .prepare(`DELETE FROM worktree_slots WHERE id = ? AND state = 'quarantined' AND version = ?`)
        .run(slotId, version);
      if (!before || Number(changed.changes) !== 1) return false;
      this.record(before, {
        at: now,
        kind: "transition",
        fromState: before.state,
        toState: null,
        reason: "slot forgotten",
        actor: "operator",
        meta: { version: before.version, head: before.currentHeadSha },
      });
      return true;
    });
  }

  recordReconciliation(poolId: string, now: number, error: string | null): void {
    this.db
      .prepare(
        `UPDATE worktree_pools SET last_reconciled_at = ?, reconciliation_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, error, now, poolId);
  }
}
