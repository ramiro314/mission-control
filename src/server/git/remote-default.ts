import { run } from "../util/exec.ts";
import { classifyGitHubFailure, type GitHubTransient } from "../github/quota.ts";
import { FULL_SHA } from "../workflows/commit-id.ts";
import { isBareRepository } from "../util/git.ts";
import { isGitBranchName } from "./branch-name.ts";

/**
 * Probing a repository's remote default branch, fail-closed.
 *
 * Two callers need the same answer for the same reason and must not diverge on how they
 * get it: task dispatch, which freezes the commit a scheduled task starts from, and the
 * native allocator's Return, which resets a warm pool slot back to the remote default. A
 * second parsing rule for one of them is a second set of edge cases, and the edge case
 * that matters here is silent: a repository whose server-side default was renamed still
 * has a stale `refs/remotes/origin/HEAD` locally, and `git fetch` does not refresh it.
 * Reading the cached symref would then start every task on a branch the server stopped
 * publishing, with nothing anywhere reporting a problem.
 *
 * So the current default is asked of the REMOTE (`ls-remote --symref`) rather than of the
 * checkout's cache, and every uncertain answer is an error rather than a fallback. A
 * dispatch that cannot prove where it should start is cheap to refuse and expensive to get
 * wrong: refusing costs an error on a card, guessing costs an agent working from the wrong
 * base and a branch nobody chose.
 */
export type RemoteProbe<T> = { ok: true; value: T } | RemoteFailure;
type RemoteFailure = {
  ok: false;
  reason: string;
  outcomeUnknown: boolean;
  code?: "branch_missing" | "default_sha_mismatch";
  transient?: GitHubTransient;
};

/** Bounded because these run in front of a dispatch a person is waiting on. */
const LOCAL_TIMEOUT_MS = 15_000;
const NETWORK_TIMEOUT_MS = 30_000;
const MAX_FETCH_ATTEMPTS = 3;
const MAX_DEFAULT_OBSERVATIONS = 3;

type Run = typeof run;

function failed(result: Awaited<ReturnType<Run>>): boolean {
  return result.code !== 0 || result.outcomeUnknown || result.overflowed;
}

/**
 * Why a step did not answer, in words an operator can act on.
 *
 * A child killed by our own timeout arrives from `run` as `code: 1` with empty stderr, so
 * reading the exit code alone reports "exit 1" - a status git never returned. That is the
 * sentence a dispatch into a repository whose first fetch needed minutes actually showed,
 * and nothing in it says the command was simply stopped. So a death is named as one, with
 * the limit it was given; what git did say, if anything, still follows.
 */
function failure(
  step: string,
  result: Awaited<ReturnType<Run>>,
  timeoutMs: number,
  timeoutCause?: string,
): RemoteFailure {
  const said = result.stderr.trim();
  const unanswered = result.timedOut && timeoutCause
    ? `${timeoutCause}: ${step} timed out after ${timeoutMs / 1000} s`
    : `${step} was stopped before it finished (it is allowed ${timeoutMs / 1000}s)`;
  const reason = result.outcomeUnknown
    ? unanswered + (said ? `: ${said}` : "")
    : `${step} failed: ${said || `exit ${result.code}`}`;
  return {
    ok: false,
    reason,
    // A killed or overflowed child never reported its own outcome. For a read that only
    // matters as "what is true", that is still an unknown rather than a "no".
    outcomeUnknown: result.outcomeUnknown || result.overflowed,
  };
}

// Git transport may use SSH, a mirror or a different credential from gh. Reuse
// the retry policy without charging or pausing a REST or GraphQL bucket. Keep
// ref names and remote URLs (which can contain "rate-limit") out of diagnostics.
function branchReadFailure(step: string, result: Awaited<ReturnType<Run>>): RemoteFailure {
  const problem = failure(step, result, NETWORK_TIMEOUT_MS);
  const stderr = result.stderr.replace(/(?:refs\/|\w+:\/\/)\S+/g, "");
  const transient = classifyGitHubFailure({ ...result, stderr, stdout: "" });
  if (transient) problem.transient = transient;
  return problem;
}

/**
 * Git protects a remote-tracking ref with a compare-and-swap. Two fetches that read the
 * same predecessor can therefore race: the winner advances the ref, and the loser reports
 * that the ref "is at" the winner's value rather than the value it "expected". That is a
 * completed, retry-safe local refusal, not an unknown network outcome or a broken checkout.
 */
function staleRemoteTrackingRef(result: Awaited<ReturnType<Run>>): boolean {
  return (
    result.code !== 0 &&
    !result.outcomeUnknown &&
    !result.overflowed &&
    /\bcannot lock ref 'refs\/remotes\/origin\/[^']+': is at [0-9a-f]{40,64} but expected [0-9a-f]{40,64}\b/i.test(
      result.stderr,
    )
  );
}

/** The exact remote names `git remote` listed - one per line, no parsing beyond trimming. */
export function parseRemoteNames(stdout: string): string[] {
  return stdout.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * The branch name behind `ls-remote --symref origin HEAD`'s first symref line.
 *
 * The line is `ref: refs/heads/<branch>\tHEAD`, and the branch is everything after
 * `refs/heads/` up to the tab - taken whole rather than split on "/", so a repository
 * whose default is `release/next` reads as that branch and not as `release`.
 *
 * Null means "this output does not state a branch", which every caller treats as a
 * failure. A remote whose HEAD is itself detached, or an output shape a future Git
 * changes, both land here and both are refused rather than guessed at.
 */
export function parseSymrefHeadBranch(stdout: string): string | null {
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("ref: ")) continue;
    const [ref, name] = line.slice("ref: ".length).split("\t");
    if (name?.trim() !== "HEAD") continue;
    const branch = ref?.trim() ?? "";
    if (!branch.startsWith("refs/heads/")) return null;
    const short = branch.slice("refs/heads/".length);
    return short.length > 0 ? short : null;
  }
  return null;
}

/**
 * The object id `ls-remote --symref origin HEAD` advertised for HEAD itself.
 *
 * The same output carries two facts, and both matter: a `ref: …\tHEAD` line naming the
 * branch, and a `<oid>\tHEAD` line naming the commit that branch was on at the instant the
 * remote answered. Reading only the first is what leaves a window - the fetch happened
 * earlier, so the local remote-tracking ref may already be a commit behind what this same
 * answer says HEAD is.
 *
 * Null means the output did not state one, which is a refusal rather than a shrug.
 */
export function parseLsRemoteHeadSha(stdout: string): string | null {
  for (const line of stdout.split("\n")) {
    const [oid, name] = line.split("\t");
    if (name?.trim() !== "HEAD") continue;
    const sha = oid?.trim() ?? "";
    // `FULL_SHA`, never a private 40-hex rule: a repository created with
    // `--object-format=sha256` advertises 64-character ids everywhere, and a narrower
    // spelling here would refuse every unpinned dispatch and every native Return in one as
    // though origin had supplied no commit at all. That module owns the width question for
    // exactly this reason - see its note on the same defect found in the pin path.
    if (FULL_SHA.test(sha)) return sha;
  }
  return null;
}

/**
 * Whether this repository has a remote named exactly `origin`.
 *
 * A `false` is a positive finding, not a shrug: only a listing that SUCCEEDED and did not
 * contain the name establishes an origin-less repository, because that answer is what
 * unlocks the local-HEAD fallback. A timeout, a spawn refusal, an overflow or a nonzero
 * exit all arrive here as `ok: false`, and a caller that treated those as "no origin"
 * would silently take the fallback for a repository that has one - which is the stale-base
 * dispatch this whole path exists to prevent.
 */
export async function originConfigured(
  root: string,
  execute: Run = run,
): Promise<RemoteProbe<boolean>> {
  const listed = await execute("git", ["-C", root, "remote"], { timeoutMs: LOCAL_TIMEOUT_MS });
  if (failed(listed)) return failure("git remote", listed, LOCAL_TIMEOUT_MS);
  return { ok: true, value: parseRemoteNames(listed.stdout).includes("origin") };
}

/**
 * Bring `origin`'s refs up to date, or refuse. Never falls back to what is already local.
 *
 * A repository with no refs at all is refused before anything is fetched. That is what a
 * `git clone` looks like while it is still downloading - config and `origin` are written
 * first, refs only once the whole pack has arrived - and it is also a repository that was
 * `init`ed and given a remote but never fetched. In both, this fetch would be a second full
 * download of the entire history: into the same object store a running clone is writing,
 * inside a limit sized for an incremental update. A large repository cannot finish it, so
 * the dispatch fails after the whole limit, reports only that the child died, and leaves a
 * few hundred MB of abandoned `tmp_pack_*` behind for every retry. Refusing up front costs
 * nothing and names the state the repository is actually in.
 */
export async function fetchOrigin(root: string, execute: Run = run): Promise<RemoteProbe<void>> {
  const anyRef = await execute(
    "git",
    ["-C", root, "for-each-ref", "--count=1", "--format=%(refname)"],
    { timeoutMs: LOCAL_TIMEOUT_MS },
  );
  // An empty listing is also what a killed child prints, so the flags come first.
  if (failed(anyRef)) return failure("git for-each-ref", anyRef, LOCAL_TIMEOUT_MS);
  if (anyRef.stdout.trim() === "") {
    return {
      ok: false,
      reason:
        "this repository has no commits yet, so fetching origin would download its entire history. " +
        "If a clone into it is still running, let it finish; if it was never fetched, " +
        "run `git fetch origin` in it once",
      outcomeUnknown: false,
    };
  }
  // `clone --bare` has no remote.origin.fetch mapping. Explicit remote-tracking refs
  // also keep a mirror clone's fetch from rewriting branches held by linked worktrees.
  const refspec = isBareRepository(root) ? ["--refmap=", "+refs/heads/*:refs/remotes/origin/*"] : [];
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt += 1) {
    const fetched = await execute("git", ["-C", root, "fetch", "origin", ...refspec], {
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    if (!failed(fetched)) return { ok: true, value: undefined };
    if (!staleRemoteTrackingRef(fetched) || attempt === MAX_FETCH_ATTEMPTS) {
      return failure("git fetch origin", fetched, NETWORK_TIMEOUT_MS);
    }
    // The conflicting writer already changed the ref before Git emitted this error, so the
    // next fetch can start immediately from that settled value. A delay is unnecessary.
  }
  throw new Error("unreachable fetch attempt state");
}

/** Read origin's default branch and its tip together without updating a local ref. */
export async function advertisedRemoteDefault(root: string, execute: Run = run): Promise<RemoteProbe<{ branch: string; head: string }>> {
  const symref = await execute("git", ["-C", root, "ls-remote", "--symref", "origin", "HEAD"], {
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (failed(symref)) return failure("git ls-remote --symref origin HEAD", symref, NETWORK_TIMEOUT_MS, "network probe timeout");
  const branch = parseSymrefHeadBranch(symref.stdout);
  if (!branch) return { ok: false, reason: "origin did not advertise a branch as its HEAD", outcomeUnknown: false };
  const head = parseLsRemoteHeadSha(symref.stdout);
  if (!head) return { ok: false, reason: `origin advertised ${branch} as its HEAD without a commit id`, outcomeUnknown: false };
  return { ok: true, value: { branch, head } };
}

/**
 * The full commit id `origin` currently advertises as its default branch's tip.
 *
 * The returned SHA is the one the REMOTE stated, not one read off a local ref - and that
 * distinction is the whole point rather than a stylistic one. The fetch happens before this
 * observation, so a remote that advances in between leaves `refs/remotes/origin/<branch>`
 * one commit behind the very answer this call is reading. Taking the branch NAME from the
 * advertisement and the SHA from the local ref would accept exactly that stale commit and
 * report it as a fresh freeze, which is the drift this whole path exists to remove.
 *
 * So both halves of one answer are used together: the advertised branch and the advertised
 * object id. The local remote-tracking ref then has to agree with that object id, which is
 * what proves the fetch actually brought this commit down - a caller is about to check it
 * out, and an id no local object backs would fail later, inside a leased slot. Only two
 * valid but different ids let the caller retry the whole observation.
 */
export async function currentRemoteDefaultSha(
  root: string,
  execute: Run = run,
): Promise<RemoteProbe<string>> {
  const remote = await advertisedRemoteDefault(root, execute);
  if (!remote.ok) return remote;
  const { branch, head: advertised } = remote.value;
  const ref = `refs/remotes/origin/${branch}`;
  const resolved = await execute(
    "git",
    ["-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { timeoutMs: LOCAL_TIMEOUT_MS },
  );
  // `--quiet` makes a genuine miss an exit 1 with empty stderr, which is byte-identical to
  // a killed child - so the uncertainty flags are read before the exit code.
  if (resolved.outcomeUnknown || resolved.overflowed) {
    return failure(`git rev-parse ${ref}`, resolved, LOCAL_TIMEOUT_MS);
  }
  const local = resolved.stdout.trim();
  if (resolved.code !== 0 || !FULL_SHA.test(local)) {
    return {
      ok: false,
      reason: `origin's default branch ${branch} is not in this repository's remote-tracking refs`,
      outcomeUnknown: false,
    };
  }
  if (local !== advertised) {
    return {
      ok: false,
      reason:
        `origin advertised ${branch} at ${advertised} but this repository fetched ${local} - ` +
        "the remote moved during the observation",
      code: "default_sha_mismatch",
      outcomeUnknown: false,
    };
  }
  if (isBareRepository(root)) {
    // Bare clones also lack origin/HEAD. Keep the verified default available to local
    // worktree status/reset operations, including defaults other than main or master.
    const remembered = await execute("git", ["-C", root, "symbolic-ref", "refs/remotes/origin/HEAD", ref], {
      timeoutMs: LOCAL_TIMEOUT_MS,
    });
    if (failed(remembered)) return failure("record origin's default branch", remembered, LOCAL_TIMEOUT_MS);
  }
  return { ok: true, value: advertised };
}

/**
 * Fetch `origin`, then freeze the commit it currently calls default.
 *
 * The one operation dispatch and native Return share. Both want the same sentence - "the
 * newest commit on whatever branch the server publishes as default" - and both fail rather
 * than settle for an older or differently-named one.
 */
export async function freshRemoteDefaultSha(
  root: string,
  execute: Run = run,
): Promise<RemoteProbe<string>> {
  // A successful fetch can already be stale by the time origin answers ls-remote.
  // Repeat both reads, including the branch name, before either caller uses the SHA.
  for (let attempt = 1; ; attempt += 1) {
    const fetched = await fetchOrigin(root, execute);
    if (!fetched.ok) return fetched;
    const observed = await currentRemoteDefaultSha(root, execute);
    if (observed.ok || observed.code !== "default_sha_mismatch") return observed;
    if (attempt === MAX_DEFAULT_OBSERVATIONS) {
      return { ...observed, reason: `${observed.reason} on all ${attempt} attempts` };
    }
  }
}

/**
 * The tip `ls-remote origin refs/heads/<branch>` advertised for exactly that branch.
 *
 * Matched on the whole ref name rather than trusted as the only line: `ls-remote` patterns
 * match from the tail, so `refs/heads/next` also lists `refs/heads/release/refs/heads/next`.
 * Null means origin did not advertise the branch.
 */
export function parseLsRemoteBranchSha(stdout: string, branch: string): string | null {
  const ref = `refs/heads/${branch}`;
  for (const line of stdout.split("\n")) {
    const [oid, name] = line.split("\t");
    if (name?.trim() !== ref) continue;
    const sha = oid?.trim() ?? "";
    return FULL_SHA.test(sha) ? sha : null;
  }
  return null;
}

/**
 * The commit `origin` currently advertises for one named branch, or null when it has none.
 *
 * A null is a positive finding - the listing succeeded and did not name the branch - and
 * every uncertain answer is `ok: false`, for the reason `originConfigured` gives.
 */
export async function remoteBranchSha(
  root: string,
  branch: string,
  execute: Run = run,
): Promise<RemoteProbe<string | null>> {
  const listed = await execute("git", ["-C", root, "ls-remote", "origin", `refs/heads/${branch}`], {
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (failed(listed)) return failure(`git ls-remote origin ${branch}`, listed, NETWORK_TIMEOUT_MS);
  return { ok: true, value: parseLsRemoteBranchSha(listed.stdout, branch) };
}

/**
 * Whether `branch`, as origin has it now, has landed in `target`: it was deleted, its tip is
 * still `mergedHead` (the head commit of the pull request that merged it, which a squash merge
 * leaves outside `target`), or its tip is already contained in the fetched `origin/<target>`.
 *
 * Asked before an in-flight task's base moves to where its base merged. A branch name with an
 * old merged pull request - a long-lived `develop` that once merged into `main`, or a reused
 * feature branch name - is still live with work `target` does not have, and moving onto
 * `target` would strand the task there. Fetch `origin/<target>` first: the ancestry check reads
 * local refs, and a tip missing from the local store is read as outside the target.
 */
export async function branchLandedIn(
  root: string,
  branch: string,
  target: string,
  mergedHead: string | null,
  execute: Run = run,
): Promise<RemoteProbe<boolean>> {
  const tip = await remoteBranchSha(root, branch, execute);
  if (!tip.ok) return tip;
  if (tip.value === null || tip.value === mergedHead) return { ok: true, value: true };
  // With `origin/<target>` fetched, every commit it contains is local: a tip that is not is work
  // the target does not have, so it has not landed - an answer, not a failed check.
  const local = await execute("git", ["-C", root, "cat-file", "-e", `${tip.value}^{commit}`], { timeoutMs: LOCAL_TIMEOUT_MS });
  if (local.outcomeUnknown || local.overflowed) return failure(`git cat-file ${tip.value}`, local, LOCAL_TIMEOUT_MS);
  if (local.code !== 0) return { ok: true, value: false };
  const contained = await execute(
    "git",
    ["-C", root, "merge-base", "--is-ancestor", tip.value, `refs/remotes/origin/${target}`],
    { timeoutMs: LOCAL_TIMEOUT_MS },
  );
  // `--is-ancestor` answers no with exit 1 and nothing on stderr; anything else is a failure.
  if (!contained.outcomeUnknown && !contained.overflowed && contained.code === 0) return { ok: true, value: true };
  if (!contained.outcomeUnknown && !contained.overflowed && contained.code === 1 && !contained.stderr.trim()) {
    return { ok: true, value: false };
  }
  return failure(`git merge-base --is-ancestor ${branch} origin/${target}`, contained, LOCAL_TIMEOUT_MS);
}

/**
 * The commit the fetched `origin/<branch>` names, or why there is none. Read after a fetch.
 */
export async function trackingBranchSha(
  root: string,
  branch: string,
  execute: Run = run,
): Promise<RemoteProbe<string>> {
  const ref = `refs/remotes/origin/${branch}`;
  const resolved = await execute("git", ["-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    timeoutMs: LOCAL_TIMEOUT_MS,
  });
  // A killed child prints what a genuine miss prints, so the uncertainty flags come first.
  if (resolved.outcomeUnknown || resolved.overflowed) return failure(`git rev-parse ${ref}`, resolved, LOCAL_TIMEOUT_MS);
  const sha = resolved.stdout.trim();
  return resolved.code === 0 && FULL_SHA.test(sha)
    ? { ok: true, value: sha }
    : { ok: false, reason: `${branch} is not in this repository's remote-tracking refs`, outcomeUnknown: false };
}

/**
 * Whether commit `descendant` carries `ancestor` (is it, or descends from it).
 *
 * Asked of a merged pull request's head and the commit an in-flight task started from, before
 * the task's base moves to where that pull request merged: a pull request listed by head NAME
 * may be an older use of a reused branch name, and only one that carries the task's own start
 * commit is the merge of the base the task was stacked on. A head missing locally - a
 * squash-merged branch deleted before this checkout fetched its last commit - is fetched by id
 * once (GitHub keeps every pull request's head). Only a fetch that succeeded and still left it
 * missing reads as "does not carry"; a failed or interrupted fetch or `cat-file` is a failure
 * with its reason, which the caller reports as one rather than as a verdict on the pull request.
 */
export async function commitCarries(
  root: string,
  ancestor: string,
  descendant: string,
  execute: Run = run,
): Promise<RemoteProbe<boolean>> {
  // Present, absent, or unknown. A killed or overflowed `cat-file` answered nothing, and an
  // absent head must not be read off it: that would turn an interrupted probe into a refusal.
  const present = async (): Promise<RemoteProbe<boolean>> => {
    const listed = await execute("git", ["-C", root, "cat-file", "-e", `${descendant}^{commit}`], {
      timeoutMs: LOCAL_TIMEOUT_MS,
    });
    if (listed.outcomeUnknown || listed.overflowed) return failure(`git cat-file ${descendant}`, listed, LOCAL_TIMEOUT_MS);
    return { ok: true, value: listed.code === 0 };
  };
  const local = await present();
  if (!local.ok) return local;
  if (!local.value) {
    // Only a fetch that SUCCEEDED and still left the head missing says it is not there; a failed
    // or interrupted one says nothing about the pull request, and a retry may well work.
    const fetched = await execute("git", ["-C", root, "fetch", "-q", "origin", descendant], {
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    if (failed(fetched)) return failure(`git fetch origin ${descendant}`, fetched, NETWORK_TIMEOUT_MS);
    const after = await present();
    if (!after.ok || !after.value) return after;
  }
  const carried = await execute("git", ["-C", root, "merge-base", "--is-ancestor", ancestor, descendant], {
    timeoutMs: LOCAL_TIMEOUT_MS,
  });
  if (!carried.outcomeUnknown && !carried.overflowed && carried.code === 0) return { ok: true, value: true };
  if (!carried.outcomeUnknown && !carried.overflowed && carried.code === 1 && !carried.stderr.trim()) {
    return { ok: true, value: false };
  }
  return failure(`git merge-base --is-ancestor ${ancestor} ${descendant}`, carried, LOCAL_TIMEOUT_MS);
}

/**
 * The base branch a task should store for `branch` in `root`, or why it may not take it.
 *
 * Asked when a task is created or edited with a base branch: the branch has to exist on
 * this repository's `origin` right now. It does not fetch - creating a task provisions
 * nothing, and `freshRemoteBranchSha` asks again, with a fetch, when the task dispatches.
 *
 * A branch that IS origin's default comes back as null, the stored spelling of "the default
 * branch", so a non-null `Task.baseBranch` was not the default when it was written and the
 * board can label it without knowing each repository's default itself. That holds at write
 * time; rows written before this, or whose origin later moved its default, are cleared at
 * startup by `clearStoredDefaultBaseBranches`. One `ls-remote`
 * answers both questions. An origin that advertises no HEAD branch keeps the name as given.
 */
export async function resolveBaseBranch(
  root: string,
  branch: string,
  execute: Run = run,
): Promise<{ ok: true; baseBranch: string | null } | { ok: false; error: string }> {
  const origin = await originConfigured(root, execute);
  if (!origin.ok) return { ok: false, error: `could not check base branch ${branch}: ${origin.reason}` };
  if (!origin.value) {
    return { ok: false, error: `base branch ${branch} needs an origin remote, and ${root} has none` };
  }
  const listed = await execute(
    "git",
    ["-C", root, "ls-remote", "--symref", "origin", "HEAD", `refs/heads/${branch}`],
    { timeoutMs: NETWORK_TIMEOUT_MS },
  );
  if (failed(listed)) {
    const why = failure(`git ls-remote origin ${branch}`, listed, NETWORK_TIMEOUT_MS);
    return { ok: false, error: `could not check base branch ${branch} on origin: ${why.reason}` };
  }
  if (parseLsRemoteBranchSha(listed.stdout, branch) === null) {
    return { ok: false, error: `base branch ${branch} does not exist on ${root}'s origin` };
  }
  return { ok: true, baseBranch: parseSymrefHeadBranch(listed.stdout) === branch ? null : branch };
}
/** A branch name that is safe to splice into a refspec: no option, no ref syntax. */
function remoteBranchProblem(branch: string, remote: string): RemoteProbe<never> | null {
  if (branch.length > 255 || !isGitBranchName(branch)) {
    return { ok: false, reason: `"${branch.slice(0, 80)}" is not a branch name this can read`, outcomeUnknown: false };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) {
    return { ok: false, reason: `"${remote.slice(0, 80)}" is not a remote name this can read`, outcomeUnknown: false };
  }
  return null;
}

/** Read the exact branch tip advertised by the remote without updating any local ref. */
export async function advertisedRemoteBranchSha(root: string, branch: string, execute: Run = run,
  remote = "origin"): Promise<RemoteProbe<string>> {
  const problem = remoteBranchProblem(branch, remote);
  if (problem) return problem;
  const remoteRef = `refs/heads/${branch}`;
  const listed = await execute("git", ["-C", root, "ls-remote", remote, remoteRef], { timeoutMs: NETWORK_TIMEOUT_MS });
  if (failed(listed)) return branchReadFailure(`git ls-remote ${remote} ${branch}`, listed);
  let exactRefListed = false;
  for (const line of listed.stdout.split("\n")) {
    const [oid, name] = line.split("\t");
    if (name?.trim() !== remoteRef) continue;
    exactRefListed = true;
    if (oid && FULL_SHA.test(oid.trim())) return { ok: true, value: oid.trim() };
  }
  if (!exactRefListed) {
    return { ok: false, reason: `${remote} has no branch ${branch}`, outcomeUnknown: false, code: "branch_missing" };
  }
  return { ok: false, reason: `${remote} did not advertise a verifiable tip for ${branch}`, outcomeUnknown: false };
}

/**
 * Fetch ONE branch of `origin` into its remote-tracking ref, then return the commit it is at,
 * verified against what the remote itself advertises.
 *
 * Stacked pull requests need this twice: a stacked dispatch pins its prerequisite branch's
 * current head, and every review diff of a stacked task is taken against its parent branch,
 * which keeps moving while the child is reviewed. Both run at the repository root and touch
 * nothing but `refs/remotes/origin/<branch>` - no checkout, no local branch, no worktree.
 *
 * The same discipline as `currentRemoteDefaultSha`: the SHA returned is the one `ls-remote`
 * advertised, and the fetched remote-tracking ref must equal it, which proves the commit is
 * present locally. A missing remote branch, a failed fetch, and a disagreement (the branch
 * moved mid-observation) are all refusals with a reason, never a fall back to a stale ref.
 */
export async function freshRemoteBranchSha(
  root: string,
  branch: string,
  execute: Run = run,
  remote = "origin",
): Promise<RemoteProbe<string>> {
  const problem = remoteBranchProblem(branch, remote);
  if (problem) return problem;
  const remoteRef = `refs/heads/${branch}`;
  const trackingRef = `refs/remotes/${remote}/${branch}`;
  let fetched: Awaited<ReturnType<Run>> | null = null;
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt += 1) {
    fetched = await execute(
      "git",
      ["-C", root, "fetch", "--no-tags", remote, `+${remoteRef}:${trackingRef}`],
      { timeoutMs: NETWORK_TIMEOUT_MS },
    );
    if (!failed(fetched)) break;
    if (!staleRemoteTrackingRef(fetched) || attempt === MAX_FETCH_ATTEMPTS) {
      // A fetch error alone cannot distinguish deletion from access/network trouble.
      // Only a successful empty advertisement proves the branch is absent. Keep unknown
      // fetch outcomes as failures, and never classify them by localized stderr text.
      const problem = branchReadFailure(`git fetch ${remote} ${branch}`, fetched);
      if (!problem.transient && !problem.outcomeUnknown) {
        const advertised = await execute("git", ["-C", root, "ls-remote", remote, remoteRef], {
          timeoutMs: NETWORK_TIMEOUT_MS,
        });
        if (!failed(advertised) && advertised.stdout.trim() === "") {
          return { ok: false, reason: `${remote} has no branch ${branch}`, outcomeUnknown: false, code: "branch_missing" };
        }
      }
      return problem;
    }
  }
  const advertised = await advertisedRemoteBranchSha(root, branch, execute, remote);
  if (!advertised.ok) return advertised;
  const resolved = await execute(
    "git",
    ["-C", root, "rev-parse", "--verify", "--quiet", `${trackingRef}^{commit}`],
    { timeoutMs: LOCAL_TIMEOUT_MS },
  );
  if (resolved.outcomeUnknown || resolved.overflowed) {
    return failure(`git rev-parse ${trackingRef}`, resolved, LOCAL_TIMEOUT_MS);
  }
  const local = resolved.stdout.trim();
  if (resolved.code !== 0 || !FULL_SHA.test(local)) {
    return { ok: false, reason: `${trackingRef} is not in this repository after the fetch`, outcomeUnknown: false };
  }
  if (local !== advertised.value) {
    return {
      ok: false,
      reason: `${remote} advertised ${branch} at ${advertised.value} but this repository fetched ${local} - the branch moved during the observation`,
      outcomeUnknown: false,
    };
  }
  return advertised;
}
