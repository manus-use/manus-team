import { execFileSync } from 'node:child_process';
import { OVERRIDES } from '../kanban/worktree.js';

/**
 * The git that placing a role's skills in a run's working directory runs
 * (traex renderer spec §4): to find the repository's exclude file, to check a
 * copy is ignored, and to ask whether git tracks a folder before one is
 * removed.
 *
 * **Synchronous**, so the dispatcher stays synchronous from its render to the
 * run's entry among its open runs, as it was before placing: about one call,
 * plus two for each own skill, per placing, and one per copy removed, each
 * blocking the gateway while it runs.
 *
 * **Hardened.** A repository's configuration can name programs git runs, an
 * agent can write that configuration, and the gateway's environment holds its
 * secrets. So every call takes the worktree code's overrides (no fsmonitor,
 * no hooks, no automatic gc or maintenance), runs in the environment agents
 * get, and is killed past its time. A call that fails, is refused or is
 * stopped is never read as an empty answer.
 */

/** A git call's exit and output, or why it gave none. */
export type PlaceGitResult = { code: number; stdout: string; stderr: string } | { failed: string };

/** Runs git with `args` in `cwd`. Tests stand in for it. */
export type PlaceGit = (args: readonly string[], cwd: string) => PlaceGitResult;

/** How long one call may take before it is killed. */
export const PLACE_GIT_TIMEOUT_MS = 10_000;

/** The real git, in `env`: the environment agents get, `buildEnv(process.env)`, in the gateway. */
export function placeGitRunner(env: Readonly<Record<string, string>>, timeoutMs = PLACE_GIT_TIMEOUT_MS): PlaceGit {
  return (args, cwd) => {
    try {
      const stdout = execFileSync('git', [...OVERRIDES, '-C', cwd, ...args], {
        cwd,
        env: { ...env },
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status?: number | null; signal?: string | null; code?: string; stdout?: string; stderr?: string; message?: string };
      if (e.code === 'ETIMEDOUT') return { failed: `git did not answer in ${timeoutMs} ms, and was stopped` };
      if (e.code === 'ENOBUFS') return { failed: "git's output was too large, and it was stopped" };
      if (typeof e.status === 'number') return { code: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      if (typeof e.signal === 'string') return { failed: `git was stopped by ${e.signal}` };
      return { failed: e.message ?? String(err) };
    }
  };
}
