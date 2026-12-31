import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { removeTree } from "../util/remove-tree.ts";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { UnownedTreeView } from "@shared/worktrees.ts";
import { CHECK_WORKTREES_DIR, WORKTREES_DIR } from "../config.ts";
import { openDb } from "../db.ts";
import {
  REGENERABLE_IGNORED_PATHS,
  regenerableIgnoredPath,
  worktreeDiscardedWork,
  worktreeReturnBlocker,
} from "../git/worktree-return-safety.ts";
import { commandFailureText, run } from "../util/exec.ts";
import { inFlightTrees, type InFlightTrees } from "./in-flight.ts";
import { inspectWorktreeOccupancy, pathContains, type WorktreeOccupancy } from "./occupancy.ts";
import { canonicalWorktreePath } from "./path.ts";

// Worktrees > Unowned trees: folders under the overflow and check-fallback directories that no
// live owner references. Nothing here removes a folder on its own: automatic worktree cleanup
// owns unattended removal. An inspection lists the unreferenced folders that hold work, or whose
// safety could not be read, so the operator can discard one through a preview, and hands the
// orphan process scan every unreferenced folder it saw.

/** A child modified this recently, or whose `.git` file was, may still be being created. */
export const UNOWNED_TREE_GRACE_MS = 30 * 60 * 1_000;

const GIT_TIMEOUT_MS = 30_000;
const OCCUPANCY_BATCH = 256;
/** How many of a kept tree's files a discard preview names. */
const DESCRIBED_FILES = 10;

/** An unreferenced child the inspection kept listed because it could not prove it disposable. */
export interface KeptUnownedTree extends UnownedTreeView {
  inode: number;
}

/** What discarding a kept tree loses, as its preview states it. */
export interface UnownedTreeDescription extends KeptUnownedTree {
  /** A Git worktree whose repository still exists, removed through `git worktree remove`. */
  worktree: boolean;
  /** The kinds of work a discard loses, such as uncommitted changes or unpublished commits. */
  work: string[];
  /** Up to `DESCRIBED_FILES` of the paths it deletes, relative to the tree. */
  files: string[];
  /** More paths are deleted than `files` names. */
  moreFiles: boolean;
  /**
   * A digest of every entry under the tree, with its size and modification time. A preview is
   * bound to it, so any write after the preview, even one `files` does not show, refuses Execute.
   */
  signature: string;
}

/** What Worktrees > Unowned trees needs: the kept trees, the preview, and the removal it guards. */
export interface UnownedTreeDiscards {
  /** The trees the last inspection kept, for the Worktrees inventory. */
  kept(): UnownedTreeView[];
  /** The kept tree at this path, or null when none is kept there now. */
  describe(path: string): Promise<UnownedTreeDescription | null>;
  /** Remove a kept tree the operator confirmed. Returns why it was refused, or null once it is gone. */
  discard(path: string): Promise<string | null>;
}

export interface UnownedTreeInspection {
  kept: KeptUnownedTree[];
  /** Unreferenced children left out this pass, with why. */
  skipped: Array<{ path: string; reason: string }>;
}

export interface UnownedTreeInventoryDeps {
  directories: readonly string[];
  /** Every path a task, task repository, or live check lease row names. */
  referencedPaths: () => string[];
  inFlight: InFlightTrees;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  /** Why a worktree is not clean enough to remove, or null when it is: the delete rule. */
  blocker: (path: string) => Promise<string | null>;
  execute: typeof run;
  now: () => number;
  graceMs: number;
  /** Called when the kept list changes, after an inspection or a discard. */
  changed: () => void;
}

/** Every path a domain row names as its tree, read from durable state each pass. */
export function referencedTreePaths(db: DatabaseSync = openDb()): string[] {
  const rows = db.prepare(
    `SELECT worktree_path AS path FROM tasks WHERE worktree_path IS NOT NULL
     UNION SELECT worktree_path FROM task_repos WHERE worktree_path IS NOT NULL
     UNION SELECT lease_path FROM workflow_check_leases WHERE cleanup_state IN ('held', 'returning')`,
  ).all() as Array<{ path: string }>;
  return rows.map((row) => row.path);
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function ok(result: Awaited<ReturnType<typeof run>>): boolean {
  return result.code === 0 && !result.outcomeUnknown && !result.overflowed;
}

/** What a child's top-level `.git` says about it. */
type GitMarker =
  /** A `.git` file whose gitdir exists: a candidate worktree. */
  | { kind: "worktree" }
  /** A `.git` file whose gitdir is gone: git's own leftover. */
  | { kind: "leftover" }
  | { kind: "none" }
  /** A `.git` directory, symlink, or unreadable file: nothing a discard may treat as a worktree. */
  | { kind: "other" };

async function gitMarker(path: string): Promise<GitMarker> {
  const marker = join(path, ".git");
  const stat = await lstat(marker).catch(() => null);
  if (!stat) return { kind: "none" };
  if (!stat.isFile()) return { kind: "other" };
  try {
    const match = /^gitdir: (.+)$/m.exec(await readFile(marker, "utf8"));
    if (!match) return { kind: "other" };
    const gitdir = match[1]!.trim();
    const target = isAbsolute(gitdir) ? gitdir : resolve(path, gitdir);
    return (await lstat(target).catch(() => null)) ? { kind: "worktree" } : { kind: "leftover" };
  } catch {
    return { kind: "other" };
  }
}

/**
 * A husk holds no file anywhere but git's own leftover `.git` at its top: only directories,
 * empty or nesting more of them. Any other entry, a symlink included, is something the
 * inspection cannot prove is git's own.
 */
async function isHusk(path: string, leftoverGitFile: boolean): Promise<boolean> {
  const pending = [path];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const child = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(child);
      else if (!(leftoverGitFile && directory === path && entry.name === ".git" && entry.isFile())) return false;
    }
  }
  return true;
}

/** Directories a discard deletes without anyone losing work, so the signature stops at them. */
const REGENERABLE_DIRECTORIES = new Set(REGENERABLE_IGNORED_PATHS.map((each) => each.replace(/\/$/, "")));
/** How many entries of one directory are stat'ed at once. */
const SIGNATURE_STAT_BATCH = 64;

/**
 * Every entry under `path`, in a stable order, with its kind, size and modification time. A
 * regenerable directory such as `node_modules/` contributes its own stat only: a warmed tree can hold hundreds of thousands of entries
 * there, and they are deleted either way. An entry that vanishes mid-walk is recorded as gone
 * rather than thrown, so the tree reads as changed.
 */
async function treeSignature(path: string): Promise<string> {
  const hash = createHash("sha256");
  const pending = [path];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const names = await readdir(directory).catch(() => null);
    if (names === null) {
      hash.update(`${relative(path, directory)}\0gone\n`);
      continue;
    }
    names.sort();
    for (let start = 0; start < names.length; start += SIGNATURE_STAT_BATCH) {
      const batch = names.slice(start, start + SIGNATURE_STAT_BATCH).map((name) => join(directory, name));
      const stats = await Promise.all(batch.map((child) => lstat(child).catch(() => null)));
      batch.forEach((child, index) => {
        const stat = stats[index];
        const name = relative(path, child);
        if (!stat) {
          hash.update(`${name}\0gone\n`);
          return;
        }
        if (stat.isDirectory() && !REGENERABLE_DIRECTORIES.has(basename(child))) {
          pending.push(child);
        }
        hash.update(`${name}\0${stat.isDirectory() ? "d" : stat.isFile() ? "f" : "o"}\0${stat.size}\0${stat.mtimeMs}\n`);
      });
    }
  }
  return hash.digest("hex");
}

/** Up to `DESCRIBED_FILES` regular files and links under a folder that is not a worktree. */
async function listedFiles(path: string): Promise<{ files: string[]; moreFiles: boolean }> {
  const files: string[] = [];
  const pending = [path];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    // Gone or unreadable since it was kept: the signature records that, so skip it here.
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const child = join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(child);
        continue;
      }
      if (files.length === DESCRIBED_FILES) return { files, moreFiles: true };
      files.push(relative(path, child));
    }
  }
  return { files, moreFiles: false };
}

/**
 * The worktree's changed, untracked and ignored paths, as `git status` lists them, or null when
 * Git cannot read it. Ignored paths are read in matching mode, as the work check reads them, so a
 * file an ignore pattern names is listed by itself rather than folded into its directory. One the
 * delete rule discounts is labelled regenerable: it is deleted too, but loses no work.
 */
async function statusFiles(
  path: string,
  execute: typeof run,
): Promise<{ files: string[]; moreFiles: boolean } | null> {
  const status = await execute(
    "git",
    ["--no-optional-locks", "-C", path, "status", "--porcelain", "--ignored=matching", "--untracked-files=normal"],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (!ok(status)) return null;
  const lines = status.stdout.split("\n").filter(Boolean).map((line) => {
    const code = line.slice(0, 2);
    const name = line.slice(3);
    if (code === "??") return `${name} (untracked)`;
    if (code === "!!") return `${name} (${regenerableIgnoredPath(name) ? "regenerable" : "ignored"})`;
    return `${name} (changed)`;
  });
  return { files: lines.slice(0, DESCRIBED_FILES), moreFiles: lines.length > DESCRIBED_FILES };
}

/** What a discard preview states about a folder Git may or may not be able to read. */
export type TreeDiscard = Pick<UnownedTreeDescription, "worktree" | "work" | "files" | "moreFiles" | "signature">;

/**
 * What deleting this folder loses, by the delete rule when Git can read it, and otherwise up to
 * `DESCRIBED_FILES` of its files.
 */
export async function describeTreeDiscard(path: string, execute: typeof run = run): Promise<TreeDiscard> {
  const worktree = (await gitMarker(path)).kind === "worktree";
  const status = worktree ? await statusFiles(path, execute) : null;
  const work = worktree ? await worktreeDiscardedWork(path, { regenerableIgnored: true, execute }) : [];
  const { files, moreFiles } = status ?? await listedFiles(path);
  return { worktree, work, files, moreFiles, signature: await treeSignature(path) };
}

/**
 * Lists the children of the overflow and check-fallback directories that no live owner
 * references and that hold work, and discards one only when the operator confirms it. One
 * inspection runs at a time; a caller that asks while one runs waits for it.
 */
export class UnownedTreeInventory implements UnownedTreeDiscards {
  private readonly deps: UnownedTreeInventoryDeps;
  private running: Promise<UnownedTreeInspection> | null = null;
  /** Inspections and discards, one at a time, so a removal never races a pass over the same tree. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Unreferenced children past their grace that the last pass saw, occupied ones included. */
  private unreferencedTrees: string[] = [];
  /** Kept children by subject (`<path>:<inode>`), as of the last pass. */
  private keptTrees = new Map<string, KeptUnownedTree>();

  constructor(deps: Partial<UnownedTreeInventoryDeps> = {}) {
    this.deps = {
      directories: [WORKTREES_DIR, CHECK_WORKTREES_DIR],
      referencedPaths: () => referencedTreePaths(),
      inFlight: inFlightTrees,
      occupancy: inspectWorktreeOccupancy,
      blocker: (path) => worktreeReturnBlocker(path, { regenerableIgnored: true }),
      execute: run,
      now: Date.now,
      graceMs: UNOWNED_TREE_GRACE_MS,
      changed: () => {},
      ...deps,
    };
  }

  /**
   * A pass that starts after this call, never one already in flight. A Kill's retry needs this:
   * a pass that began before the kill may have seen the process and would skip the tree again.
   */
  inspectFresh(): Promise<UnownedTreeInspection> {
    return this.exclusive(() => this.pass());
  }

  inspect(): Promise<UnownedTreeInspection> {
    this.running ??= this.exclusive(() => this.pass()).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * Every unreferenced tree the last pass saw past its grace: the kept ones, and the ones it
   * skipped because a process occupies them or their occupancy was unknown. The orphan process
   * scan inspects these, so a process holding an unowned tree is reported and can be killed.
   */
  unreferenced(): string[] {
    return [...this.unreferencedTrees];
  }

  kept(): UnownedTreeView[] {
    return [...this.keptTrees.values()].map(({ path, reason }) => ({ path, reason }));
  }

  async describe(path: string): Promise<UnownedTreeDescription | null> {
    const real = await realpath(path).catch(() => null);
    const tree = real === null ? undefined : [...this.keptTrees.values()].find((each) => each.path === real);
    if (!tree) return null;
    const stat = await lstat(tree.path).catch(() => null);
    if (!stat?.isDirectory() || stat.ino !== tree.inode) return null;
    return { ...tree, ...await describeTreeDiscard(tree.path, this.deps.execute) };
  }

  discard(path: string): Promise<string | null> {
    return this.exclusive(() => this.discardNow(path));
  }

  /** Every path a row names, in both its resolved and canonical spellings. */
  private referencedSet(): Set<string> {
    const referenced = new Set<string>();
    for (const path of this.deps.referencedPaths()) {
      referenced.add(resolve(path));
      referenced.add(canonicalWorktreePath(path));
    }
    return referenced;
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => {});
    return next;
  }

  /**
   * The proof taken again before a confirmed discard touches a tree: it is still kept, it is the
   * same folder (inode included), no row names it, nothing is creating it, and no process is in it.
   */
  private async discardNow(path: string): Promise<string | null> {
    const tree = [...this.keptTrees.values()].find((each) => each.path === path);
    if (!tree) return "that tree is no longer kept; preview it again";
    const subject = `${tree.path}:${tree.inode}`;
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isDirectory() || stat.ino !== tree.inode || await realpath(path).catch(() => null) !== path) {
      return "the folder changed since it was kept; preview it again";
    }
    if (this.deps.referencedPaths().some((named) => pathContains(path, resolve(named)) || pathContains(path, canonicalWorktreePath(named)))) {
      return "a task or check now names that tree";
    }
    if (this.deps.inFlight.has(path)) return "it is being created";
    const occupied = (await this.deps.occupancy([path])).get(path);
    if (!occupied || occupied.status === "unknown") return `its processes could not be inspected: ${occupied?.reason ?? "occupancy is unknown"}`;
    if (occupied.occupants.length > 0) return `${occupied.occupants.length} process(es) still use it`;
    try {
      if ((await gitMarker(path)).kind === "worktree") {
        const refused = await this.removeWorktree(path);
        if (refused) return refused;
      }
      // `worktree remove` deletes the folder; anything else is deleted here, every file in it.
      await removeTree(path);
    } catch (error) {
      return `it could not be removed: ${message(error)}`;
    }
    this.keptTrees.delete(subject);
    this.unreferencedTrees = this.unreferencedTrees.filter((each) => each !== path);
    this.deps.changed();
    return null;
  }

  private async pass(): Promise<UnownedTreeInspection> {
    const result: UnownedTreeInspection = { kept: [], skipped: [] };
    const referenced = this.referencedSet();
    const isReferenced = (path: string) => [...referenced].some((named) => pathContains(path, named));

    const candidates: Array<{ path: string; inode: number }> = [];
    const present = new Set<string>();
    for (const directory of this.deps.directories) {
      const listed = await this.children(directory);
      for (const { path, inode } of listed) {
        present.add(`${path}:${inode}`);
        if (isReferenced(path)) continue;
        if (this.deps.inFlight.has(path)) {
          result.skipped.push({ path, reason: "being created" });
        } else if (await this.recentlyModified(path)) {
          result.skipped.push({ path, reason: "modified within the grace period" });
        } else {
          candidates.push({ path, inode });
        }
      }
    }

    // The occupancy query answers at most `OCCUPANCY_BATCH` paths at once.
    const occupancy = new Map<string, WorktreeOccupancy>();
    for (let start = 0; start < candidates.length; start += OCCUPANCY_BATCH) {
      const batch = candidates.slice(start, start + OCCUPANCY_BATCH).map((each) => each.path);
      for (const [path, each] of await this.deps.occupancy(batch)) occupancy.set(path, each);
    }
    for (const candidate of candidates) {
      const occupied = occupancy.get(candidate.path);
      if (!occupied || occupied.status === "unknown") {
        result.skipped.push({ path: candidate.path, reason: occupied?.reason ?? "occupancy is unknown" });
      } else if (occupied.occupants.length > 0) {
        result.skipped.push({ path: candidate.path, reason: "occupied" });
      } else {
        await this.classify(candidate, result);
      }
    }

    // A kept tree skipped this pass (occupied, or touched within the grace) stays kept while it
    // is still on disk with the same inode, so its row and Discard carry over.
    const kept = new Map(result.kept.map((tree) => [`${tree.path}:${tree.inode}`, tree]));
    const skipped = new Set(result.skipped.map((each) => each.path));
    for (const [subject, tree] of this.keptTrees) {
      if (!kept.has(subject) && present.has(subject) && skipped.has(tree.path)) kept.set(subject, tree);
    }
    const before = JSON.stringify(this.kept());
    this.keptTrees = kept;
    this.unreferencedTrees = candidates.map((each) => each.path);
    if (JSON.stringify(this.kept()) !== before) this.deps.changed();
    return result;
  }

  /** Real directories directly inside `directory`, never a symlink or anything resolving out. */
  private async children(directory: string): Promise<Array<{ path: string; inode: number }>> {
    let real: string;
    let names: string[];
    try {
      real = await realpath(directory);
      names = await readdir(real);
    } catch {
      return [];
    }
    const found: Array<{ path: string; inode: number }> = [];
    for (const name of names) {
      const path = join(real, name);
      try {
        const stat = await lstat(path);
        if (!stat.isDirectory() || await realpath(path) !== path) continue;
        found.push({ path, inode: stat.ino });
      } catch {
        // Gone between the listing and the stat.
      }
    }
    return found;
  }

  private async recentlyModified(path: string): Promise<boolean> {
    const since = this.deps.now() - this.deps.graceMs;
    for (const each of [path, join(path, ".git")]) {
      const stat = await lstat(each).catch(() => null);
      if (stat && stat.mtimeMs > since) return true;
    }
    return false;
  }

  /**
   * Keep a tree that holds work or whose safety could not be read. A husk of git leftovers and a
   * clean worktree are not listed: they hold nothing to discard, and automatic worktree cleanup
   * removes them.
   */
  private async classify(tree: { path: string; inode: number }, result: UnownedTreeInspection): Promise<void> {
    const keep = (reason: string): void => {
      result.kept.push({ ...tree, reason });
    };
    try {
      const marker = await gitMarker(tree.path);
      if (marker.kind === "worktree") {
        const blocked = await this.deps.blocker(tree.path);
        if (blocked) keep(blocked);
        return;
      }
      if (marker.kind === "other" || !await isHusk(tree.path, marker.kind === "leftover")) {
        keep("folder is not a Git worktree but still holds files");
      }
    } catch (error) {
      keep(`folder could not be inspected: ${message(error)}`);
    }
  }

  /**
   * Remove a worktree through its own repository, then delete its `harness/*` branch only when a
   * remote branch contains it. Returns why it was kept, or null once removed.
   */
  private async removeWorktree(path: string): Promise<string | null> {
    const git = (args: string[]) => this.deps.execute("git", args, { timeoutMs: GIT_TIMEOUT_MS });
    const common = await git(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (!ok(common)) return "its repository could not be read";
    const commonDir = common.stdout.trim();
    const head = await git(["-C", path, "symbolic-ref", "-q", "--short", "HEAD"]);
    const branch = head.code === 0 ? head.stdout.trim() : "";
    if (this.deps.inFlight.has(path)) return "it is being created";
    const removed = await git(["--git-dir", commonDir, "worktree", "remove", "--force", path]);
    if (!ok(removed)) return `it could not be removed: ${commandFailureText(removed)}`;
    if (branch.startsWith("harness/")) {
      const contained = await git([
        "--git-dir", commonDir, "for-each-ref", "--contains", `refs/heads/${branch}`, "--format=%(refname)", "refs/remotes",
      ]);
      if (ok(contained) && contained.stdout.trim()) {
        await git(["--git-dir", commonDir, "branch", "-D", branch]);
      }
    }
    return null;
  }
}
