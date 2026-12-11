import { execFileSync } from "node:child_process";
import type { ExecutableId } from "@shared/executables.ts";
import { locateExecutableSync } from "../executables/locator.ts";
import { run, type RunResult } from "../util/exec.ts";
import { flattenProcessText, type ProcessInspector, type ProcessRow } from "./contract.ts";

/**
 * How the POSIX inspector reaches its commands. Injected so a test can pin the exact argv
 * and options it issues; production resolves both through the executable catalog.
 */
export interface CommandRunner {
  run(
    bin: ExecutableId,
    args: string[],
    opts: { timeoutMs: number; maxBuffer?: number; env?: Record<string, string> },
  ): Promise<RunResult>;
  /** stdout of a synchronous read, or null when the command is missing or fails. */
  runSync(bin: ExecutableId, args: string[], opts: { timeoutMs: number; maxBuffer: number }): string | null;
}

/**
 * Every command runs in the C locale, as `resume-guard.ts` already does. `ps lstart` is
 * localized text that `Date.parse` reads, so a non-English `LC_TIME` would turn every start
 * time into 0 and fail launch verification. Under an English locale the output is identical.
 */
export const POSIX_COMMAND_LOCALE = Object.freeze({ LC_ALL: "C" });

/**
 * The child env for `run`: the daemon's env in the C locale. PATH is left out so the locator
 * supplies its own snapshot, rather than treating the daemon's PATH as an explicit child PATH.
 */
function commandEnv(): NodeJS.ProcessEnv {
  const { PATH: _path, ...env } = process.env;
  return { ...env, ...POSIX_COMMAND_LOCALE };
}

export const defaultCommandRunner: CommandRunner = {
  // `opts.env` names variables laid over the command env, never a replacement for it.
  run: (bin, args, opts) => run(bin, args, { ...opts, env: { ...commandEnv(), ...opts.env } }),
  runSync(bin, args, opts) {
    try {
      const executable = locateExecutableSync(bin);
      if (!executable) return null;
      return execFileSync(executable.path, args, {
        encoding: "utf8",
        env: { ...executable.env, ...POSIX_COMMAND_LOCALE },
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer,
        // stderr discarded: a dead pid is an ordinary answer here, not something to print.
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // A non-zero exit means no such process, which is an unreadable answer, not an error.
      return null;
    }
  },
};

/**
 * How long a SYSTEM-WIDE `ps` may take before we stop believing its answer.
 *
 * `run`'s four-second default is sized for the small, targeted discovery commands it was
 * written for. These two are neither: their cost grows with the machine's whole process
 * table and with the argv length of everything on it, and the answer is consumed by
 * `unknownReason`, which destructive worktree decisions correctly treat as a refusal.
 *
 * So impatience here does not degrade gracefully - it becomes "native worktree release
 * refused: process listing failed", an operator watching Clean up decline to release a
 * checkout that nothing is actually holding. Measured, `ps -A` answers in about 40ms on a
 * thousand-process machine and stays under 300ms with forty of these running at once, so
 * the four seconds was never about `ps` being slow. It is about the DAEMON: under real
 * load its event loop stalls, and a timer that fires during the stall kills a read that had
 * already finished. A wider window costs nothing on the normal path and takes that whole
 * class of false refusal off the table, while leaving the fail-closed rule intact.
 */
const PS_TIMEOUT_MS = 30_000;

/**
 * The cwd listing is a system-wide read over every process the daemon user owns. The
 * four-second default turned host contention into a permanent worktree quarantine. Match the
 * process snapshot budget: uncertainty still fails closed, but ordinary load gets time to
 * produce the evidence cleanup requires.
 */
const CWD_LIST_TIMEOUT_MS = 30_000;

/**
 * Whether an `lsof` name record is a resolved path. On Linux `lsof` reports a cwd it could not
 * read as `n/proc/<pid>/cwd (readlink: <error>)` and still exits 0; that is not a directory
 * the process sits in.
 */
function isResolvedPath(name: string): boolean {
  return name.startsWith("/") && !name.includes("(readlink:");
}

/** The record for a same-user process the kernel will not let this user inspect. */
function isPermissionDenied(name: string): boolean {
  return name.includes("(readlink: Permission denied)");
}

/** Pair `lsof -F` records: `p<pid>` opens a process, each following `n<path>` belongs to it. */
function parseLsofNames(text: string): Map<number, string[]> {
  const found = new Map<number, string[]>();
  let pid: number | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      const n = Number(line.slice(1));
      pid = Number.isSafeInteger(n) && n > 0 ? n : null;
    } else if (pid && line.startsWith("n")) {
      const list = found.get(pid) ?? [];
      list.push(line.slice(1));
      found.set(pid, list);
    }
  }
  return found;
}

export function createPosixProcessInspector(runner: CommandRunner = defaultCommandRunner): ProcessInspector {
  return {
    /**
     * Two `ps` passes because macOS `ps` has no field delimiter: pass A puts the
     * multi-token `lstart` at the tail (uid, pid, ppid, state, and tty are single tokens
     * before it); pass B puts the multi-token `command` at the tail. We join on pid.
     */
    async listProcesses(options) {
      const timeoutMs = PS_TIMEOUT_MS * (options?.timeoutScale ?? 1);
      // Under `utcStart` the identity pass prints its starts in UTC, in the C locale as always.
      const identity = options?.utcStart ? { timeoutMs, env: { TZ: "UTC0", ...POSIX_COMMAND_LOCALE } } : { timeoutMs };
      const [a, b] = await Promise.all([
        runner.run("ps", ["-Ao", "uid=,pid=,ppid=,state=,tty=,lstart="], identity),
        runner.run("ps", ["-ww", "-A", "-o", "pid=,command="], { timeoutMs }),
      ]);

      const commands = new Map<number, string>();
      for (const line of b.stdout.split("\n")) {
        const m = line.match(/^\s*(\d+)\s+(.*)$/);
        if (!m) continue;
        commands.set(Number(m[1]), (m[2] ?? "").trim());
      }

      const rows: ProcessRow[] = [];
      let incompleteRows = false;
      for (const line of a.stdout.split("\n")) {
        // uid pid ppid state tty <lstart: Www Mmm DD HH:MM:SS YYYY>
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
        if (!m) {
          if (line.trim()) incompleteRows = true;
          continue;
        }
        const pid = Number(m[2]);
        rows.push({
          uid: Number(m[1]),
          pid,
          ppid: Number(m[3]),
          state: m[4] ?? "",
          tty: m[5] ?? "",
          start: (m[6] ?? "").trim(),
          command: commands.get(pid) ?? "",
        });
      }
      const failure = [a, b].find(
        (result) => result.code !== 0 || result.outcomeUnknown || result.overflowed,
      ) ?? null;
      return {
        rows,
        incompleteRows,
        failure,
        overflowed: a.overflowed === true || b.overflowed === true,
        collectorPids: [a.childPid, b.childPid].filter(
          (pid): pid is number => Number.isInteger(pid) && (pid ?? 0) > 0,
        ),
      };
    },

    /**
     * One batched `lsof`. `-Fpn` prints `p<pid>` then `n<path>` records; we pair them.
     * lsof may exit non-zero when some pids vanish mid-call, but still prints the survivors.
     * A record that is not a resolved path is never a cwd. A permission refusal puts its pid
     * in `unreadable`; any other such record leaves the pid out, which callers read as
     * unresolved.
     */
    async readCwds(pids, options) {
      const result = await runner.run("lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"], {
        timeoutMs: CWD_LIST_TIMEOUT_MS * (options?.timeoutScale ?? 1),
      });
      const cwds = new Map<number, string>();
      const unreadable = new Set<number>();
      let pid: number | null = null;
      for (const line of result.stdout.split("\n")) {
        if (line.startsWith("p")) {
          const n = Number(line.slice(1));
          pid = Number.isNaN(n) ? null : n;
        } else if (line.startsWith("n") && pid !== null) {
          const name = line.slice(1);
          if (isResolvedPath(name)) cwds.set(pid, name);
          else if (isPermissionDenied(name)) unreadable.add(pid);
        }
      }
      return { cwds, unreadable, result };
    },

    async readOpenFiles(pids) {
      const result = await runner.run("lsof", ["-a", "-p", pids.join(","), "-Fn"], {
        timeoutMs: 3000,
        maxBuffer: 2 * 1024 * 1024,
      });
      return { files: parseLsofNames(result.stdout), result };
    },

    /**
     * `ps -ww -o lstart=,command=` - ONE subprocess for both halves.
     *
     * `-ww` is not optional: without it macOS clips the line to the terminal width, which
     * would silently truncate the command line. `lstart` is printed to a fixed width and
     * `command` renders control characters as escape TEXT, both of which are deterministic.
     */
    readStartAndCommandSync(pid) {
      const raw = runner.runSync("ps", ["-ww", "-o", "lstart=,command=", "-p", String(pid)], {
        timeoutMs: 5_000,
        maxBuffer: 1024 * 1024,
      });
      if (raw === null) return null;
      // `lstart` is five whitespace-separated tokens (`Fri Jul 31 15:15:37 2026`); a line with
      // nothing after them is not a row we understand, and guessing at a half-read one is
      // exactly what an identity must not do.
      const tokens = flattenProcessText(raw).split(" ");
      if (tokens.length < 6) return null;
      const start = tokens.slice(0, 5).join(" ");
      const command = tokens.slice(5).join(" ");
      if (!start || !command) return null;
      return { start, command };
    },

    readStartTimeSync(pid) {
      return runner.runSync("ps", ["-o", "lstart=", "-p", String(pid)], { timeoutMs: 1000, maxBuffer: 4096 });
    },

    /** `lsof -t` prints bare pids, one per line, for the sockets in LISTEN on that port. */
    async findListeningPid(port) {
      const result = await runner.run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
        timeoutMs: 4000,
      });
      const pid = Number(result.stdout.split("\n")[0]?.trim());
      return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    },

    /**
     * `lsof -t` prints bare pids, one per line. It exits 1 with no output when nothing holds
     * the file, which is the one non-zero exit that is an answer; `-w` keeps its warnings
     * about unrelated unreadable mounts off stderr, so any stderr left is a real failure.
     */
    async findFileHolders(path) {
      const result = await runner.run("lsof", ["-w", "-t", "--", path], { timeoutMs: 10_000 });
      const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
      const pids = lines.map(Number);
      const parsed = pids.every((pid) => Number.isSafeInteger(pid) && pid > 0);
      if (result.outcomeUnknown || result.overflowed || !parsed || result.stderr.trim()) {
        return { pids: null, result };
      }
      if (result.code === 0 && pids.length > 0) return { pids, result };
      if (result.code === 1 && pids.length === 0) return { pids: [], result };
      return { pids: null, result };
    },
  };
}

export const posixProcessInspector = createPosixProcessInspector();
