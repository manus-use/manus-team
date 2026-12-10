# Plan J: A TRAE CLI renderer for roles. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a role whose agent is TRAE CLI (`traex`, on the `acp` driver) gets its `role.md` and skills natively on its board runs, as a rendered bytesec role does: `role.md` as the session's system prompt, and the session's skills narrowed to exactly the role's, sent over ACP. The role's own skills are copied, for the run's length, into its working directory's `.trae/skills/` under names of their own, marked as the gateway's and kept out of git by the repository's local exclude file; the skills it imports are read where TRAE CLI reads them. Whatever cannot be done sends the role in the task prompt, as today, with a note. Chat sessions are unchanged.

**Architecture:** six phases, each ending green: every test passing and the typecheck clean, a checkpoint to review at, not a release. The branch merges whole, after Phase 6.

- **Phase 1, the role side** (Tasks 1, 2): `isOwnSkill`, the one test of a role's own skill, in `src/roles.ts`, used by `mt role check`; `taskDirectories(db)`, the tasks' own directories still recorded (Task 1); what loading a role records for the renderer: `Role.traexSkillDirs`, where TRAE CLI would read each imported skill, and `Skill.plainName`, whether an own skill's `name:` is one plain line, with `withSkillName` and `skillMdName`, the rewrite and the parse a copy's `SKILL.md` gets (Task 2).
- **Phase 2, the renderer** (Tasks 3, 4): `Renderer.packagedSkills`, `Renderer.workspaceSkills` and `Launch.session`; `traexRenderer` in `src/render/traex.ts`, with `copyName`, after bytesec in `RENDERERS` (Task 3); the startup note for a role a renderer refuses, `refusalOf`, and `mt role check`'s lines for a traex role (Task 4).
- **Phase 3, the session fields** (Tasks 5, 6): `StartOptions.session`; the ACP driver sending the skills on `session/new`, `session/resume`, `session/load` and a refused resume's fresh session, and the system prompt on `session/new` only; the structured-CLI driver refusing them (Task 5); the registry's `sessionFor` and the actor's `session` (Task 6).
- **Phase 4, placing** (Tasks 7 to 10): the copies' key space in `PackagesInUse`, and `PlaceGit`, the synchronous hardened git runner, with `OVERRIDES` exported (Task 7); `placeSkills` and `removeCopies` in `src/render/native.ts`, tested outside git and through a stand-in git (Task 8); the same against the real git, and `shadowNotes` (Task 9); `sweepCopies`, the startup sweep (Task 10).
- **Phase 5, wiring** (Tasks 11, 12): the dispatcher's `cwdOf`, `workspaceDirs`, `home` and `placeGit`, its `#render` placing and holding the copies on the run's handle, `#run`'s `finally` releasing them, `sessionFor` and the boot sweep, wired in `src/index.ts` (Task 11); the scheduler the same, its `Entry`, `leave()`, the fallback that releases its package, and its boot sweep in cron-only mode (Task 12).
- **Phase 6, the docs and the checks** (Tasks 13, 14): `docs/configuration.md`, the README and `docs/kanban-guide.md` (Task 13); the full checks, the real TRAE CLI check for the controller, the release note, and what the final review looks at (Task 14).

**Tech Stack:** TypeScript (Node 22, ESM/NodeNext, strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`), vitest, better-sqlite3 11, `@agentclientprotocol/sdk`, git. No new dependency, no migration.

**Spec:** `docs/specs/2026-12-10-traex-renderer-design.md`, as approved at `12b71eb`. Below, "§n" is that spec's.

---

## Ground rules

- **Merging.** The branch `traex-renderer` merges into `main` whole, once Phase 6 is done. Each phase ends green; none is merged alone.
- **Where to work.** The worktree `/Users/x/Develop/manus/prime-gateway-wt3`, on the branch `traex-renderer`, which holds the spec and this plan, on top of `12b71eb`. Never edit the main checkout `/Users/x/Develop/manus/prime-gateway`: the live gateway runs from it. Never start the gateway, reach Lark or the network, run the real `traex` or `bytesec`, or read or write `~/.manus-team`, `~/.agents`, `~/.trae` or the launchd service (Task 14's real TRAE CLI check, §8's last bullet, is the controller's, by hand). Every test makes its own home in a temporary directory, and its own made-up `HOME` wherever a role imports a skill; every test that runs git runs it through `tests/helpers/git.ts`'s isolated environment.
- **Commits.** One a task, test first, named files only; never `git add -A`. `node_modules` is an untracked symlink to another checkout's and stays untracked. Plain-English messages: no trailer, no mention of Claude or AI, no Chinese text, no long dash. The letters `p`, `g`, `w` in that order, in any case, must not appear in anything written. No plan letter in a word a person sees: a code string, a message, a document.
- **Node 22.** `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH` before every npm, npx or vitest command. The default Node 23 breaks `better-sqlite3`.
- **Baseline.** At `12b71eb`, `npx tsc --noEmit -p .` is clean, `npx vitest run --project unit --maxWorkers=4` gives `Tests  3892 passed (3892)` and `npx vitest run --project e2e --maxWorkers=2` gives `Tests  245 passed (245)`. Tests that time child processes (`tests/update-run.test.ts`, `tests/install-sh.test.ts`) can fail on a loaded machine: run the file again alone before looking for a cause.
- **Finding edits.** Each edit is a block of whole lines, found by its quoted text, which appears exactly once in its file at the point the step applies it. Apply a step's edits in the order given. A step that runs tests says what they give.
- **How this plan was checked.** Every step was applied in that order, from `12b71eb`, in a throwaway worktree, its blocks taken from this text by a script, and gave the counts and failures it states: each "see it fail" step run with that task's test edits on the tree of the task before, each "pass" step on the task's whole tree, and each mutation check on the committed task. The whole plan was then applied again, step by step, to a second fresh worktree, which came out byte for byte the first one's tree.
- **Paths in failures.** A failure quoted below may name a temporary directory (`/private/var/folders/…/mt-…`) or a hash: those differ on each run.

## Decisions

Each tied to the spec.

1. **One test of a role's own skill** (§3). `isOwnSkill(role, skill)` in `src/roles.ts`, a skill whose directory's parent is `join(role.dir, 'skills')`, replaces `mt role check`'s own test and is used by the renderer, placing and the dispatcher.
2. **The renderer reads no file at a run for an imported skill** (§3). `loadRoleDir` records `Role.traexSkillDirs` beside `importSkills`, for a role that imports any: each name looked up in `~/.trae/skills` then `~/.agents/skills`, with the same `env` and `HOME`, as `{kind: 'found', dir}`, `{kind: 'none'}` or `{kind: 'refused', reason}`. `refuses` reads only that record.
3. **An own skill's `name:` line is judged at load too** (§3, §4). `readSkills` records `Skill.plainName` for each own skill: whether its `SKILL.md`, its `name:` line rewritten to the skill's own name by `withSkillName`, parses back to that name. `refuses` reads it, so it too stays a function of the role. The copy's own rewrite and re-parse at a placing use the same two functions.
4. **The package and the launch** (§3). `traexRenderer.packagedSkills` gives the own skills only, so `renderNative` reads no imported skill; `files` writes `role.md` and `skills/<name>/…`; `launch` gives no arguments, no environment, and `session: {systemPrompt?, skills}`, the system prompt the package's own `role.md` (just checked against the claim's bytes), absent when it is missing or empty, the skills in `Role.skills` order, own ones by `copyName(role, skill, basename(dir))`.
5. **Placing is synchronous and in one place** (§4). `placeSkills`, `removeCopies`, `sweepCopies` and `shadowNotes` are in `src/render/native.ts`, beside `renderNative`, sharing `holds()`, `stage()`, `readRegular()` and `realDir()`. Each takes a `CopyDeps`: the home that marks a copy, the git runner, and the shared `PackagesInUse`. `placeSkills` holds each copy as it places it, and on any failure releases those and removes the ones no other run holds, so its caller records a copy list only when it succeeded.
6. **Git is a runner given in** (§4). `PlaceGit`, `(args, cwd) => {code, stdout, stderr} | {failed}`, in `src/render/git.ts`; `placeGitRunner(env)` runs `git [...OVERRIDES] -C <cwd> <args>` with `execFileSync`, `cwd` set too, `SIGKILL` after 10 s, `env` the environment given: `buildEnv(process.env)` in `src/index.ts`, `gitEnv(home)` in tests.
7. **The handle holds the copies** (§4, §6). The dispatcher's `RunHandle.copies` and the scheduler's `Entry.copies` are `{cwd, paths}`, set inside `#render` when placing succeeds, released, and removed when free, in `#run`'s `finally` and in `leave()`.
8. **Session fields ride beside the arguments** (§5). `LaunchSession` is in `src/render/types.ts`; `StartOptions.session`, the registry's `sessionFor` and the actor's `session` carry it, asked on every actor build as `argsFor` is.

## Where the spec was read, or the code forced a reading

- **Task 2.** §3's lookup "found" is `importSkills`' test, and a name whose entry in an earlier traex folder is not a real directory is refused. An entry there that is a real directory but whose `SKILL.md` is missing or a link is refused too, naming it, with a message of its own ("holds no regular SKILL.md, and TRAE CLI would look for the skill there before any later folder"): the plan does not guess what traex does with a directory it cannot load. A link is refused as "not a real directory, and TRAE CLI would follow a link there and read it". A folder found must pass `readSkillDir`; its error is the refusal's reason. `Role.traexSkillDirs` is set only for a role that imports a skill, so a role loaded with none compares as before; a role built by hand with an imported skill and no record is refused ("was not looked up").
- **Task 2.** §3 does not say where an own skill's multi-line `name:` is found. It is found at load, as `Skill.plainName`, for own skills only (an imported skill is never copied), so `refuses` reads no file. A role built by hand without it is refused for that skill.
- **Task 3.** The copy-name length check uses the copy's real length, `mt-<role>-<skill>-` and 8 characters; its message writes the hash as `<hash>`. The own-skill name check refuses before the `name:` check, which refuses before the length check.
- **Task 4.** §3's startup note is made by `loadTeam` for every renderer, so a bytesec role a renderer refuses now gets the note too; its runs are unchanged. `mt role check`'s `native:` line for such a role ends `; its role.md and skills go in the task prompt`. A rendered traex role's skills line names an own skill `(own, copied into the run's working directory as mt-<role>-<skill>-<hash>)`, the hash written as `<hash>`, and an imported one `(imported, from <folder>)`, the folder of its `traexSkillDirs` record; a role not rendered keeps today's line.
- **Task 5.** The ACP SDK passes `_meta` and `systemPrompt` through as given: the fake agent logs them as sent. The fake agent's log line gains `_meta` and `systemPrompt` only when they are sent, so every existing log comparison holds.
- **Task 7.** `placeGitRunner` takes the time limit as a second argument, 10 s by default, so a test can stop a slow call (a git alias running `sleep`) in 200 ms. A refused call gives its exit; only a call that never ran, or was stopped, is `{failed}`.
- **Task 8.** The marker's content is the home and one newline. A folder whose name is a copy's but which is not the gateway's, a link, a file, or a marker that is a link, fails the placing, untouched. `removeCopies` notes every folder it keeps, but passes over one already gone. In a repository with no runner, placing fails with "there is no git to keep the copies out of its commits", and removal keeps the folder with a note. The exclude file is never written through a link, since an agent may point it, or its `info/`, at any file of the user's: `info/` is made only if missing (not recursively) and must be a real directory, the file must be missing or a regular file, read through `readRegular` and appended to through `openSync` with `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW`; anything else fails the placing.
- **Task 9.** The `.gitignore` negation the test writes is `!.trae/skills/*/`; git's check-ignore then answers 1 for the staging folder, which fails the placing before any rename. The fsmonitor test also shows that git itself, run plainly with the repository's configuration, does run the script, so the test proves the overrides.
- **Task 10.** §4 says the sweep "skips repositories" with no runner: it does, with one note naming the folder and how many it left.
- **Task 11.** `cwdOf` is built where the workspaces and the database are, in `src/index.ts` (and in the test harness), as `team.workspaces.get(id) ?? worktreeOf(db, id)?.rootPath`. A run whose role has no own skills is rendered with no home or working directory at all; only one with own skills needs them. The harness gains `home`, `placeGit` and `supervisedRoles` (a traex agent is supervised, which the board allows only with it, as the gateway runs it).
- **Task 12.** A cron fire's role must be unsupervised (`CronService.unavailable`), and an `acp` role is never unsupervised when loaded (`requireSupervisionMatch`), so no traex role can be a cron job's today. The scheduler's side is built and tested as §4 to §6 give it, with a traex role marked unsupervised in memory, and the docs speak of board runs only. This is listed for the controller to raise.
- **Task 13.** The docs say the copies' exclude lines exactly as `EXCLUDE_LINES` holds them, which the docs test reads from the code.

## Known limitations

From §4 and §10, kept as the spec says: a chat session, or a person's own TRAE CLI, in a working directory where a run's copies are can see them under their `mt-` names; placing's git calls block the gateway while they run (about one, plus two a skill, per placing); an imported skill is not in the package's hash, so a rework's same-package check does not see it edited; a traex role cannot be given a cron job (Task 12's reading).

## File map

| File | Change | Task |
|---|---|---|
| `src/roles.ts` | `isOwnSkill` (1); `Skill.plainName`, `TraexSkillDir`, `Role.traexSkillDirs`, `traexUserSkillDirs`, `skillMdName`, `withSkillName`, the lookup at load (2) | 1, 2 |
| `src/cli/role.ts` | `isOwnSkill` in the skills line (1); `nativeLine`, `skillCell` (4) | 1, 4 |
| `src/db/workspaces.ts` | `taskDirectories` | 1 |
| `src/render/types.ts` | `LaunchSession`, `Launch.session`, `Renderer.workspaceSkills`, `Renderer.packagedSkills` | 3 |
| `src/render/traex.ts` | new: `traexRenderer`, `copyName`, `TRAEX_SKILL_NAME_MAX` | 3 |
| `src/render/bytesec.ts` | `packagedSkills` | 3 |
| `src/render/native.ts` | `RENDERERS`, `packagedSkills` in `renderNative` (3); `refusalOf` (4); `PackagesInUse` copies (7); `Rendered.files`, `stage`'s prefix, `placeSkills`, `removeCopies`, `gitRootOf`, `EXCLUDE_LINES`, `CopyDeps` (8); `shadowNotes` (9); `sweepCopies` (10) | 3, 4, 7, 8, 9, 10 |
| `src/team.ts` | the startup note | 4 |
| `src/driver/types.ts` | `StartOptions.session` | 5 |
| `src/driver/acp/driver.ts` | `_meta` and `systemPrompt` | 5 |
| `src/driver/cli/driver.ts` | refuses `session` | 5 |
| `src/core/registry.ts`, `src/core/session-actor.ts` | `sessionFor`, `session` | 6 |
| `src/render/git.ts` | new: `PlaceGit`, `placeGitRunner` | 7 |
| `src/kanban/worktree.ts` | `export const OVERRIDES` | 7 |
| `src/kanban/dispatcher.ts` | the four deps, `RunHandle.copies`, `OpenRun.session`, `sessionFor`, `#place`, `#dropCopies`, `#sweepCopies` | 11 |
| `src/cron/scheduler.ts` | `home`, `placeGit`, `Entry.copies`, `Entry.session`, `sessionFor`, `#place`, `#dropCopies`, the boot sweep | 12 |
| `src/index.ts` | `realHome`, `placeGitRunner`, the dispatcher's deps, `sessionFor` (11); the scheduler's deps (12) | 11, 12 |
| `docs/configuration.md`, `README.md`, `docs/kanban-guide.md` | §9 | 13 |
| `tests/traex-own-skill.test.ts` | new | 1 |
| `tests/traex-role-load.test.ts` | new | 2 |
| `tests/roles.test.ts` | an own skill's `plainName` | 2 |
| `tests/helpers/traex.ts`, `tests/render-traex.test.ts` | new | 3 |
| `tests/traex-check.test.ts` | new | 4 |
| `tests/acp-session-fields.e2e.ts` | new | 5 |
| `tests/fakes/agent.mjs` | logs `_meta` and `systemPrompt` | 5 |
| `tests/registry.test.ts` | `sessionFor` | 6 |
| `tests/place-git.test.ts` | new | 7 |
| `tests/place-skills.test.ts` | new | 8 |
| `tests/place-real-git.test.ts` | new | 9 |
| `tests/sweep-copies.test.ts` | new | 10 |
| `tests/helpers/dispatch.ts`, `tests/kanban-dispatch-traex.test.ts` | the harness's new options; new | 11 |
| `tests/helpers/cron.ts`, `tests/cron-fire-traex.test.ts` | `sessionFor`, `home`, `placeGit`; new | 12 |
| `tests/docs-traex.test.ts` | new | 13 |

---

## Phase 1: the role side

Tasks 1 and 2. What the renderer needs to know of a role, found once, at load: which skills are its own, where TRAE CLI would read the others, and whether each own skill's name can be rewritten; and the tasks' own directories a startup sweep visits. Nothing renders yet. Phase 1 ends green.

---

### Task 1: A role's own skills, and the tasks' own directories

**Files:**

- Create: `tests/traex-own-skill.test.ts`
- Modify: `src/roles.ts`, `src/cli/role.ts`, `src/db/workspaces.ts`

§3's shared helper, `isOwnSkill(role, skill)`, a skill whose directory's parent is the role's `skills/`, replacing `mt role check`'s own test; and §4's `taskDirectories(db)`, every task's directory still recorded, by id, read through the same row type as `worktreeOf`.

- [ ] **Step 1.1: Write the failing test.**

Create `tests/traex-own-skill.test.ts`:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { registerWorkspaces, registerWorktree, taskDirectories, type TaskDirectory } from '../src/db/workspaces.js';
import { isOwnSkill, type Role, type Skill } from '../src/roles.js';
import { testDb, type TestDb } from './helpers/db.js';
import { role } from './helpers/dispatch.js';

/**
 * The role side of the TRAE CLI renderer (traex renderer spec §3, §4): which
 * of a role's skills are its own, and the tasks' own directories a startup
 * sweep visits.
 */

const open: TestDb[] = [];
afterEach(() => {
  while (open.length > 0) open.pop()?.close();
});

const skill = (name: string, dir: string): Skill => ({ name, description: `the ${name} skill`, dir, path: `${dir}/SKILL.md` });

describe('isOwnSkill', () => {
  it("is a skill whose directory's parent is the role's skills/, and not one imported from the user's folders", () => {
    const r: Role = role('implementer', { dir: '/home/mt/roles/implementer' });
    expect(isOwnSkill(r, skill('tdd', '/home/mt/roles/implementer/skills/tdd'))).toBe(true);
    expect(isOwnSkill(r, skill('lark-doc', '/Users/you/.agents/skills/lark-doc'))).toBe(false);
    // Deeper inside skills/, or in another role's, is not its own.
    expect(isOwnSkill(r, skill('tdd', '/home/mt/roles/implementer/skills/x/tdd'))).toBe(false);
    expect(isOwnSkill(r, skill('tdd', '/home/mt/roles/reviewer/skills/tdd'))).toBe(false);
  });

  it('is never one for a role with no directory, as the agent: block has none', () => {
    expect(isOwnSkill(role('default'), skill('tdd', '/skills/tdd'))).toBe(false);
  });
});

describe('taskDirectories', () => {
  it('lists every task directory recorded, by id, and no configured workspace', () => {
    const t = testDb();
    open.push(t);
    expect(taskDirectories(t.db)).toEqual([]);
    const two: TaskDirectory = { id: 'wt:k_two', kind: 'plain-dir', rootPath: '/home/mt/worktrees/notes/k_two', repoRoot: '/srv/notes', branch: null };
    const one: TaskDirectory = { id: 'wt:k_one', kind: 'git-worktree', rootPath: '/home/mt/worktrees/web/k_one', repoRoot: '/srv/web', branch: 'mt/k_one' };
    registerWorkspaces(t.db, new Map([['web', '/srv/web']]), 1);
    registerWorktree(t.db, two, 1);
    registerWorktree(t.db, one, 1);
    expect(taskDirectories(t.db)).toEqual([one, two]);
  });
});
```

- [ ] **Step 1.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
npx vitest run tests/traex-own-skill.test.ts
```

Expected: `Test Files  1 failed (1)`, `Tests  3 failed (3)`: `TypeError: (0 , isOwnSkill) is not a function` for the two `isOwnSkill` tests, and `TypeError: (0 , taskDirectories) is not a function`.

- [ ] **Step 1.3: Write the helper and the query.**

In `src/cli/role.ts`, replace:

```ts
import { basename, dirname, join } from 'node:path';
```

with:

```ts
import { basename, join } from 'node:path';
```

In `src/cli/role.ts`, replace:

```ts
import { discoverRoles, gatewayOwnsVariable, roleLimit, type Role } from '../roles.js';
```

with:

```ts
import { discoverRoles, gatewayOwnsVariable, isOwnSkill, roleLimit, type Role } from '../roles.js';
```

In `src/cli/role.ts`, replace:

```ts
    const own = role.dir === undefined ? undefined : join(role.dir, 'skills');
    const named = role.skills.map((s) => (own !== undefined && dirname(s.dir) === own ? `${s.name} (its own)` : `${s.name} (from ${s.dir})`));
```

with:

```ts
    const named = role.skills.map((s) => (isOwnSkill(role, s) ? `${s.name} (its own)` : `${s.name} (from ${s.dir})`));
```

In `src/db/workspaces.ts`, replace:

```ts
/** A task's directory as it was recorded when made; undefined before then. */
export function worktreeOf(db: Db, id: string): TaskDirectory | undefined {
  if (!isWorktreeId(id)) return undefined;
  const row = db
    .prepare<[string], { id: string; kind: string; root_path: string; repo_root: string | null; branch: string | null }>(
      'SELECT id, kind, root_path, repo_root, branch FROM workspaces WHERE id = ?',
    )
    .get(id);
  if (row === undefined) return undefined;
  return {
    id: row.id,
    kind: row.kind === 'git-worktree' ? 'git-worktree' : 'plain-dir',
    rootPath: row.root_path,
    repoRoot: row.repo_root ?? '',
    branch: row.branch,
  };
}
```

with:

```ts
interface TaskDirectoryRow {
  id: string;
  kind: string;
  root_path: string;
  repo_root: string | null;
  branch: string | null;
}

function taskDirectoryOf(row: TaskDirectoryRow): TaskDirectory {
  return {
    id: row.id,
    kind: row.kind === 'git-worktree' ? 'git-worktree' : 'plain-dir',
    rootPath: row.root_path,
    repoRoot: row.repo_root ?? '',
    branch: row.branch,
  };
}

/** A task's directory as it was recorded when made; undefined before then. */
export function worktreeOf(db: Db, id: string): TaskDirectory | undefined {
  if (!isWorktreeId(id)) return undefined;
  const row = db
    .prepare<[string], TaskDirectoryRow>('SELECT id, kind, root_path, repo_root, branch FROM workspaces WHERE id = ?')
    .get(id);
  return row === undefined ? undefined : taskDirectoryOf(row);
}

/**
 * Every task's directory still recorded, by id: where a startup sweep looks
 * for the copies of a role's skills a run left (traex renderer spec §4),
 * whatever workspace each was made from.
 */
export function taskDirectories(db: Db): TaskDirectory[] {
  return db
    .prepare<[], TaskDirectoryRow>(`SELECT id, kind, root_path, repo_root, branch FROM workspaces WHERE id LIKE 'wt:%' ORDER BY id`)
    .all()
    .map(taskDirectoryOf);
}
```

In `src/roles.ts`, replace:

```ts
import { join } from 'node:path';
```

with:

```ts
import { dirname, join } from 'node:path';
```

In `src/roles.ts`, replace:

```ts
  maxRunning?: number;
}

/** A role's limit in effect, and where it comes from: its own config.yaml, or the gateway's default. */
export interface RoleLimit {
```

with:

```ts
  maxRunning?: number;
}

/**
 * Whether a skill is the role's own, from its `skills/`, rather than one it
 * imports by name from the user's folders (`agent.skills`): its directory's
 * parent is the role's `skills/` (traex renderer spec §3). A role with no
 * directory, the `agent:` block's, has none of its own.
 */
export function isOwnSkill(role: Pick<Role, 'dir'>, skill: Pick<Skill, 'dir'>): boolean {
  return role.dir !== undefined && dirname(skill.dir) === join(role.dir, 'skills');
}

/** A role's limit in effect, and where it comes from: its own config.yaml, or the gateway's default. */
export interface RoleLimit {
```

- [ ] **Step 1.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/traex-own-skill.test.ts tests/mt-role.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Tests  53 passed (53)`; the typecheck is clean; unit `Tests  3895 passed (3895)`, three new. `mt role check`'s own skill lines are unchanged.

- [ ] **Step 1.5: Commit.**

```bash
git add tests/traex-own-skill.test.ts src/roles.ts src/cli/role.ts src/db/workspaces.ts
git commit -m "Tell a role's own skills from those it imports in one place, and list the tasks' own directories still recorded"
```

### Task 2: What loading a role records for TRAE CLI

**Files:**

- Create: `tests/traex-role-load.test.ts`
- Modify: `src/roles.ts`, `tests/roles.test.ts`

§3: `Role.traexSkillDirs`, made by `loadRoleDir` beside `importSkills` for a role that imports a skill, each name looked up in `traexUserSkillDirs(env)`, `~/.trae/skills` then `~/.agents/skills`, by `importSkills`' test, an entry there that is anything else refused, naming it, and a folder found passed through `readSkillDir`; and `Skill.plainName` for each own skill, from §4's `withSkillName` and `skillMdName`, exported for placing. `readSkillDir`'s front matter pattern becomes the shared `FRONT_MATTER`. The existing test of an own skill's fields gains `plainName: true`.

- [ ] **Step 2.1: Write the failing test.**

In `tests/roles.test.ts`, replace:

```ts
      { name: 'testing', description: 'How to run the tests', dir, path: join(dir, 'SKILL.md') },
```

with:

```ts
      { name: 'testing', description: 'How to run the tests', dir, path: join(dir, 'SKILL.md'), plainName: true },
```

Create `tests/traex-role-load.test.ts`:

```ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadRoleDir, skillMdName, withSkillName } from '../src/roles.js';

/**
 * What loading a role records for the TRAE CLI renderer (traex renderer spec
 * §3): where traex would read each imported skill, and whether each own
 * skill's `name:` is one plain line a copy's name can replace.
 */

let base: string;
const HOME = () => ({ HOME: join(base, 'home') });
const TRAEX = 'agent:\n  driver: acp\n  command: traex\n  args: [acp, serve]\n';

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-traex-load-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** A skill folder under the made-up home, its front matter naming `name`. */
function userSkill(folder: string, dirName: string, name = dirName): string {
  const dir = join(base, 'home', folder, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: the ${dirName} skill\n---\nUse it.\n`);
  return dir;
}

function load(config: string, files: Record<string, string> = {}) {
  const dir = join(base, 'roles', 'implementer');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), config);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return loadRoleDir('implementer', dir, HOME(), new Set(['default'])).role;
}

describe('Role.traexSkillDirs', () => {
  it("records the folder traex reads each imported skill from, ~/.trae/skills before ~/.agents/skills", () => {
    const agents = userSkill('.agents/skills', 'lark-doc');
    const trae = userSkill('.trae/skills', 'lark-im');
    userSkill('.agents/skills', 'lark-im');
    const r = load(`${TRAEX}  skills: [lark-doc, lark-im]\n`);
    expect(r.traexSkillDirs).toEqual(
      new Map([
        ['lark-doc', { kind: 'found', dir: agents }],
        ['lark-im', { kind: 'found', dir: trae }],
      ]),
    );
  });

  it('records none for a skill found only where traex does not look, and the role still loads', () => {
    const claude = userSkill('.claude/skills', 'lark-base');
    const r = load(`${TRAEX}  skills: [lark-base]\n`);
    expect(r.skills.map((s) => s.dir)).toEqual([claude]);
    expect(r.traexSkillDirs).toEqual(new Map([['lark-base', { kind: 'none' }]]));
  });

  it('refuses a name whose entry in an earlier traex folder is a link, naming it, as traex would follow it', () => {
    const real = userSkill('.agents/skills', 'lark-sheets');
    mkdirSync(join(base, 'home', '.trae', 'skills'), { recursive: true });
    const link = join(base, 'home', '.trae', 'skills', 'lark-sheets');
    symlinkSync(real, link);
    const r = load(`${TRAEX}  skills: [lark-sheets]\n`);
    expect(r.skills.map((s) => s.dir)).toEqual([real]);
    expect(r.traexSkillDirs?.get('lark-sheets')).toEqual({
      kind: 'refused',
      reason: `${link} is not a real directory, and TRAE CLI would follow a link there and read it`,
    });
  });

  it('refuses a name whose entry in an earlier traex folder is a real directory with no regular SKILL.md, naming it', () => {
    const real = userSkill('.agents/skills', 'lark-wiki');
    const empty = join(base, 'home', '.trae', 'skills', 'lark-wiki');
    mkdirSync(empty, { recursive: true });
    const r = load(`${TRAEX}  skills: [lark-wiki]\n`);
    expect(r.skills.map((s) => s.dir)).toEqual([real]);
    expect(r.traexSkillDirs?.get('lark-wiki')).toEqual({
      kind: 'refused',
      reason: `${empty} holds no regular SKILL.md, and TRAE CLI would look for the skill there before any later folder`,
    });
  });

  it("refuses the folder traex would read when its SKILL.md names another skill, though bytesec's folder loads", () => {
    userSkill('.config/bytesec/skills', 'lark-task');
    const trae = userSkill('.trae/skills', 'lark-task', 'other-task');
    const r = load(`${TRAEX}  skills: [lark-task]\n`);
    expect(r.traexSkillDirs?.get('lark-task')).toEqual({
      kind: 'refused',
      reason: `TRAE CLI would read ${trae}, which is refused: ${join(trae, 'SKILL.md')}: its name "other-task" does not match its directory "lark-task"`,
    });
  });

  it('is absent for a role that imports no skill', () => {
    expect(load(TRAEX)).not.toHaveProperty('traexSkillDirs');
  });
});

describe("an own skill's name line", () => {
  it('is plain for a one-line name, quoted or not, and not for a folded or multi-line quoted one', () => {
    const r = load(TRAEX, {
      'skills/plain/SKILL.md': '---\nname: plain\ndescription: d\n---\n',
      'skills/quoted/SKILL.md': '---\nname: "quoted"\ndescription: d\n---\n',
      'skills/folded/SKILL.md': '---\nname: >\n  folded\ndescription: d\n---\n',
      'skills/split/SKILL.md': '---\nname: "spl\\\n  it"\ndescription: d\n---\n',
    });
    expect(r.skills.map((s) => [s.name, s.plainName])).toEqual([
      ['folded', false],
      ['plain', true],
      ['quoted', true],
      ['split', false],
    ]);
  });

  it('is not recorded for an imported skill, which is never copied', () => {
    userSkill('.agents/skills', 'lark-doc');
    expect(load(`${TRAEX}  skills: [lark-doc]\n`).skills[0]).not.toHaveProperty('plainName');
  });
});

describe('withSkillName and skillMdName', () => {
  it("replace the first name: line between the fences, keeping its line ending, or add one after the opening fence", () => {
    expect(withSkillName('---\nname: tdd\ndescription: d\n---\nname: body\n', 'mt-x-tdd-0123abcd')).toBe(
      '---\nname: mt-x-tdd-0123abcd\ndescription: d\n---\nname: body\n',
    );
    expect(withSkillName('---\r\ndescription: d\r\nname: tdd\r\n---\r\n', 'n')).toBe('---\r\ndescription: d\r\nname: n\r\n---\r\n');
    expect(withSkillName('---\r\ndescription: d\r\n---\r\n', 'n')).toBe('---\r\nname: n\r\ndescription: d\r\n---\r\n');
    expect(withSkillName('no front matter\n', 'n')).toBeUndefined();
    expect(withSkillName('---\nname: tdd\n', 'n')).toBeUndefined();
  });

  it('read the front matter name as a role is loaded, or nothing when there is none or it does not parse', () => {
    expect(skillMdName('---\nname:  tdd \ndescription: d\n---\n')).toBe('tdd');
    expect(skillMdName('---\nname: [a\n---\n')).toBeUndefined();
    expect(skillMdName('---\ndescription: d\n---\n')).toBeUndefined();
    expect(skillMdName('plain text')).toBeUndefined();
  });
});
```

- [ ] **Step 2.2: Run it and see it fail.**

```bash
npx vitest run tests/traex-role-load.test.ts tests/roles.test.ts
```

Expected: `Test Files  2 failed (2)`, `Tests  9 failed | 37 passed (46)`: the five `Role.traexSkillDirs` tests, `expected undefined to deeply equal …`; the plain-name test, `expected [ [ 'folded', undefined ], …(3) ] to deeply equal [ [ 'folded', false ], …(3) ]`; `TypeError: (0 , withSkillName) is not a function` and `(0 , skillMdName)`; and `roles.test.ts`'s own skill, `expected [ { name: 'testing', …(3) } ] to deeply equal [ { name: 'testing', …(4) } ]`. The test that an imported skill records no `plainName` passes already.

- [ ] **Step 2.3: Record them at load.**

In `src/roles.ts`, replace:

```ts
  path: string;
}

export interface Role {
```

with:

```ts
  path: string;
  /**
   * For a role's own skill: whether its SKILL.md's front matter `name:` is one
   * plain line, which a copy's own name can replace (traex renderer spec §3,
   * §4). Not read for an imported skill, which is never copied.
   */
  plainName?: boolean;
}

/**
 * Where TRAE CLI would read one of a role's imported skills from, as looked up
 * when the role was loaded (traex renderer spec §3): the skill's folder, none,
 * or why the folder it would read is refused.
 */
export type TraexSkillDir = { kind: 'found'; dir: string } | { kind: 'none' } | { kind: 'refused'; reason: string };

export interface Role {
```

In `src/roles.ts`, replace:

```ts
  secretValues: readonly string[];
```

with:

```ts
  secretValues: readonly string[];
  /**
   * Each skill it imports by name, looked up where TRAE CLI reads a user's
   * skills (`traexUserSkillDirs`) when the role was loaded, so a renderer
   * reads no file at a run (traex renderer spec §3). Absent for a role that
   * imports none.
   */
  traexSkillDirs?: ReadonlyMap<string, TraexSkillDir>;
```

In `src/roles.ts`, replace:

```ts
  const skills = [...own, ...imported];
```

with:

```ts
  const skills = [...own, ...imported];
  const traexSkillDirs = imported.length === 0 ? undefined : traexSkillDirsOf(imported, env);
```

In `src/roles.ts`, replace:

```ts
      secretValues: secretValuesOf({ ...fromGateway, ...fromFile }, maskExempt),
```

with:

```ts
      secretValues: secretValuesOf({ ...fromGateway, ...fromFile }, maskExempt),
      ...(traexSkillDirs === undefined ? {} : { traexSkillDirs }),
```

In `src/roles.ts`, replace:

```ts
  return out;
}

/**
 * Skills: each `skills/<name>/` directory holding a `SKILL.md` whose front matter
```

with:

```ts
  return out;
}

/**
 * The folders TRAE CLI reads a user's skills from, in its order (traex
 * renderer spec §2): `$TRAE_HOME/skills`, by default `~/.trae/skills`, then
 * `~/.agents/skills`. A role that sets TRAE_HOME or HOME is not rendered for
 * it, and the gateway gives an agent no TRAE_HOME, so the default is the one.
 */
export function traexUserSkillDirs(env: Env): string[] {
  const home = env['HOME'] === '' ? undefined : env['HOME'];
  return home === undefined ? [] : [join(home, '.trae', 'skills'), join(home, '.agents', 'skills')];
}

/** Each imported skill's name, looked up where TRAE CLI reads a user's skills. */
function traexSkillDirsOf(imported: readonly Skill[], env: Env): Map<string, TraexSkillDir> {
  const roots = traexUserSkillDirs(env);
  return new Map(imported.map((skill) => [skill.name, traexLookup(roots, skill.name)]));
}

/**
 * The first of `roots` that holds `name` as `importSkills` finds one: a real
 * directory holding a regular SKILL.md, links not followed. TRAE CLI follows
 * links, so an entry there that is anything else is refused, naming it,
 * rather than passed over: traex would read it first. The folder found must
 * pass `readSkillDir`'s checks too, as traex names a skill by its front matter.
 */
function traexLookup(roots: readonly string[], name: string): TraexSkillDir {
  for (const root of roots) {
    const dir = join(root, name);
    const stat = lstatOrNone(dir);
    if (stat === undefined) continue;
    if (!stat.isDirectory()) {
      return { kind: 'refused', reason: `${dir} is not a real directory, and TRAE CLI would follow a link there and read it` };
    }
    if (lstatOrNone(join(dir, 'SKILL.md'))?.isFile() !== true) {
      return {
        kind: 'refused',
        reason: `${dir} holds no regular SKILL.md, and TRAE CLI would look for the skill there before any later folder`,
      };
    }
    try {
      readSkillDir(dir, name);
    } catch (err) {
      return { kind: 'refused', reason: `TRAE CLI would read ${dir}, which is refused: ${(err as Error).message}` };
    }
    return { kind: 'found', dir };
  }
  return { kind: 'none' };
}

/** A path's own stat, not following a link, or undefined when nothing is there. */
function lstatOrNone(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw err;
  }
}

/** A SKILL.md's front matter, between its leading `---` fences. */
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * A SKILL.md's front matter `name`, as a role's load reads it, trimmed; or
 * undefined when it has no front matter, or one that does not parse to a name.
 */
export function skillMdName(text: string): string | undefined {
  const matter = FRONT_MATTER.exec(text)?.[1];
  if (matter === undefined) return undefined;
  let fields: unknown;
  try {
    fields = parseYaml(matter);
  } catch {
    return undefined;
  }
  const name = typeof fields === 'object' && fields !== null ? (fields as Record<string, unknown>)['name'] : undefined;
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined;
}

/**
 * A SKILL.md with its front matter's top-level `name:` line -- the first line
 * starting `name:` between the leading `---` fences -- replaced by `name:
 * <name>`, keeping that line's ending, or one added after the opening fence
 * when there is none (traex renderer spec §4). Undefined for a file with no
 * front matter. The result is not checked here: its caller parses it again.
 */
export function withSkillName(text: string, name: string): string | undefined {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const bare = (line: string): string => line.replace(/\r?\n$/, '');
  const first = lines[0];
  if (first === undefined || bare(first) !== '---') return undefined;
  const close = lines.findIndex((line, i) => i > 0 && bare(line) === '---');
  if (close === -1) return undefined;
  const at = lines.findIndex((line, i) => i > 0 && i < close && line.startsWith('name:'));
  const line = at === -1 ? undefined : lines[at];
  if (line === undefined) lines.splice(1, 0, `name: ${name}${first.slice(bare(first).length)}`);
  else lines[at] = `name: ${name}${line.slice(bare(line).length)}`;
  return lines.join('');
}

/**
 * Skills: each `skills/<name>/` directory holding a `SKILL.md` whose front matter
```

In `src/roles.ts`, replace:

```ts
    skills.push(readSkillDir(dir, entry.name));
```

with:

```ts
    const skill = readSkillDir(dir, entry.name);
    // Whether a copy's name can replace its name: line, the line rewritten to its own name parsing back to it.
    const text = readFileSync(skill.path, 'utf8');
    skills.push({ ...skill, plainName: skillMdName(withSkillName(text, skill.name) ?? '') === skill.name });
```

In `src/roles.ts`, replace:

```ts
  const matter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
```

with:

```ts
  const matter = FRONT_MATTER.exec(text)?.[1];
```

- [ ] **Step 2.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/traex-role-load.test.ts tests/roles.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Tests  46 passed (46)`; the typecheck is clean; unit `Tests  3905 passed (3905)`, ten new.

- [ ] **Step 2.5: Commit.**

```bash
git add tests/traex-role-load.test.ts tests/roles.test.ts src/roles.ts
git commit -m "Record, as a role is loaded, where TRAE CLI would read each skill it imports, and whether each of its own skills can be renamed"
```

---

## Phase 2: the renderer

Tasks 3 and 4. `traexRenderer`, what it takes, what it refuses, the package and the launch; then how startup and `mt role check` say so. Nothing places a copy yet, and no run is given the session fields: a traex role is rendered by `renderNative` alone in these tests. Phase 2 ends green.

---

### Task 3: The renderer

**Files:**

- Create: `src/render/traex.ts`, `tests/helpers/traex.ts`, `tests/render-traex.test.ts`
- Modify: `src/render/types.ts`, `src/render/bytesec.ts`, `src/render/native.ts`

§3. `Renderer` gains `packagedSkills(role)`, the skills `renderNative` reads (bytesec: every one, as now), and `workspaceSkills?`; `Launch` gains `session?`, of the new `LaunchSession`. `traexRenderer` handles an `acp` role whose command's basename is `traex`, `traecli`, `trae-cli` or `trae-agent`; refuses one whose environment sets `TRAE_HOME` or `HOME`, an own skill whose name is not `A-Za-z0-9_-` or whose `name:` is not plain, a copy name over 64 characters, and an imported skill its record does not show found; packages `role.md` and the own skills; and launches with the session. It has no `maxSteps`. `RENDERERS` lists it after bytesec. The test helper `traexRole` makes a traex role on disk and loads it as startup does, with a made-up home.

- [ ] **Step 3.1: Write the failing test.**

Create `tests/helpers/traex.ts`:

```ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRoleDir, type Role } from '../../src/roles.js';

/**
 * A TRAE CLI role on disk, loaded as startup loads it (traex renderer spec §3):
 * its config.yaml, its role.md, its own skills, and the user skills it imports,
 * from a made-up home under the same base, never the real one.
 */

/** A SKILL.md whose front matter names `name`. */
export const skillMd = (name: string): string => `---\nname: ${name}\ndescription: the ${name} skill\n---\nUse ${name}.\n`;

export interface TraexRoleOptions {
  name?: string;
  command?: string;
  /** Its role.md; null for none. Absent, one line of instructions. */
  roleMd?: string | null;
  /** Its own skills, by name, each its SKILL.md's text. Absent, one: tdd. */
  own?: Readonly<Record<string, string>>;
  /** Skills it imports by agent.skills, each made in the home's `importFrom`. */
  imported?: readonly string[];
  /** Where under the home its imported skills are made; absent, `.agents/skills`. */
  importFrom?: string;
  /** More lines under agent:, each indented two spaces. */
  agent?: string;
  /** More files in the role's directory, by path. */
  files?: Readonly<Record<string, string>>;
}

/** The made-up home the role's imported skills are in. */
export const homeOf = (base: string): string => join(base, 'home');

export function traexRole(base: string, opts: TraexRoleOptions = {}): Role {
  const name = opts.name ?? 'implementer';
  const dir = join(base, 'roles', name);
  const imported = opts.imported ?? [];
  mkdirSync(dir, { recursive: true });
  const skills = imported.length === 0 ? '' : `  skills: [${imported.join(', ')}]\n`;
  writeFileSync(join(dir, 'config.yaml'), `agent:\n  driver: acp\n  command: ${opts.command ?? 'traex'}\n  args: [acp, serve]\n${skills}${opts.agent ?? ''}`);
  if (opts.roleMd !== null) writeFileSync(join(dir, 'role.md'), opts.roleMd ?? 'You change code in this repository.\n');
  for (const [skill, text] of Object.entries(opts.own ?? { tdd: skillMd('tdd') })) {
    mkdirSync(join(dir, 'skills', skill), { recursive: true });
    writeFileSync(join(dir, 'skills', skill, 'SKILL.md'), text);
  }
  for (const skill of imported) {
    const at = join(homeOf(base), opts.importFrom ?? '.agents/skills', skill);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'SKILL.md'), skillMd(skill));
  }
  for (const [path, text] of Object.entries(opts.files ?? {})) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    // Owner-only, as a role's .env must be.
    writeFileSync(join(dir, path), text, { mode: 0o600 });
  }
  return loadRoleDir(name, dir, { HOME: homeOf(base) }, new Set(['default'])).role;
}
```

Create `tests/render-traex.test.ts`:

```ts
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bytesecRenderer } from '../src/render/bytesec.js';
import { MAX_PACKAGE_BYTES, nativeFor, renderNative } from '../src/render/native.js';
import { copyName, traexRenderer } from '../src/render/traex.js';
import type { Role } from '../src/roles.js';
import { role } from './helpers/dispatch.js';
import { homeOf, skillMd, traexRole } from './helpers/traex.js';

/**
 * TRAE CLI's renderer (traex renderer spec §3): which roles it takes, what it
 * refuses, the package a role becomes, and the session fields a run is given.
 */

let base: string;
let root: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-traex-')));
  root = join(base, 'mt', 'rendered');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const on = (driver: Role['agent']['driver'], command: string): Role => {
  const r = role('implementer');
  return { ...r, agent: { ...r.agent, driver, command } };
};

describe('traexRenderer: which roles', () => {
  it('handles an acp agent whose command is traex or one of its own names, by its basename', () => {
    for (const command of ['traex', '/opt/bin/traecli', 'trae-cli', '/usr/local/bin/trae-agent']) {
      expect(traexRenderer.handles(on('acp', command)), command).toBe(true);
    }
  });

  it('does not take ta or coco, too general to claim, nor traex on another driver, nor bytesec', () => {
    for (const command of ['ta', 'coco', '/opt/bin/traex-wrapper']) expect(traexRenderer.handles(on('acp', command)), command).toBe(false);
    expect(traexRenderer.handles(on('structured-cli', 'traex'))).toBe(false);
    expect(traexRenderer.handles(on('structured-cli', 'bytesec'))).toBe(false);
    expect(bytesecRenderer.handles(on('acp', 'traex'))).toBe(false);
  });

  it('renders a traex role with a role.md or skills, and not one that opts out', () => {
    const r = traexRole(base);
    expect(nativeFor(r)).toEqual({ ok: true, renderer: traexRenderer });
    expect(nativeFor({ ...r, agent: { ...r.agent, native: false } })).toEqual({ ok: false, reason: 'agent.native is false' });
  });
});

describe('traexRenderer: what it refuses', () => {
  it('refuses a role whose environment sets TRAE_HOME or HOME, from its .env or by passEnv', () => {
    expect(traexRenderer.refuses(traexRole(base, { name: 'reviewer', files: { '.env': 'TRAE_HOME=/elsewhere\n' } }))).toBe(
      'its environment sets TRAE_HOME, so TRAE CLI would read its skills, and its login, from elsewhere',
    );
    const r = traexRole(base);
    expect(traexRenderer.refuses({ ...r, agent: { ...r.agent, passEnv: ['HOME'] } })).toBe(
      'its environment sets HOME, so TRAE CLI would read its skills, and its login, from elsewhere',
    );
    expect(traexRenderer.refuses({ ...r, agent: { ...r.agent, env: { HOME: '/home/other' } } })).toBe(
      'its environment sets HOME, so TRAE CLI would read its skills, and its login, from elsewhere',
    );
    expect(traexRenderer.refuses(r)).toBeUndefined();
  });

  it('refuses an imported skill found only where traex does not look, naming the folder it was found in', () => {
    const r = traexRole(base, { imported: ['lark-doc'], importFrom: '.claude/skills' });
    expect(r.skills.map((s) => s.name)).toEqual(['tdd', 'lark-doc']);
    expect(traexRenderer.refuses(r)).toBe(
      `TRAE CLI would not read its imported skill lark-doc: it is in ${join(homeOf(base), '.claude', 'skills')}, and TRAE CLI reads only ~/.trae/skills and ~/.agents/skills`,
    );
  });

  it('refuses an imported skill whose traex lookup was refused, or never made, and takes one traex reads', () => {
    const r = traexRole(base, { imported: ['lark-doc'] });
    expect(traexRenderer.refuses(r)).toBeUndefined();
    expect(traexRenderer.refuses({ ...r, traexSkillDirs: new Map([['lark-doc', { kind: 'refused', reason: 'a reason' }]]) })).toBe(
      'its imported skill lark-doc: a reason',
    );
    const { traexSkillDirs: _, ...unlooked } = r;
    expect(traexRenderer.refuses(unlooked)).toBe('its imported skill lark-doc was not looked up where TRAE CLI reads skills');
  });

  it("refuses an own skill named with another character than letters, digits, '_' and '-', and takes capitals and underscores", () => {
    expect(traexRenderer.refuses(traexRole(base, { own: { 'My_Skill-2': skillMd('My_Skill-2') } }))).toBeUndefined();
    expect(traexRenderer.refuses(traexRole(base, { own: { 'my.skill': skillMd('my.skill') } }))).toBe(
      "TRAE CLI cannot load its skill \"my.skill\" under a copy's name: an own skill's name is letters, digits, '_' and '-'",
    );
  });

  it("refuses an own skill whose front matter name: is not one plain line", () => {
    expect(traexRenderer.refuses(traexRole(base, { own: { tdd: '---\nname: >-\n  tdd\ndescription: d\n---\n' } }))).toBe(
      "its skill tdd's SKILL.md gives its name: on more than one line, so its copy cannot be renamed",
    );
  });

  it('refuses an own skill whose copy name would be longer than 64 characters', () => {
    const long = 'a'.repeat(41);
    const fits = 'b'.repeat(64 - 'mt-implementer--01234567'.length);
    expect(traexRenderer.refuses(traexRole(base, { own: { [fits]: skillMd(fits) } }))).toBeUndefined();
    expect(traexRenderer.refuses(traexRole(base, { own: { [long]: skillMd(long) } }))).toBe(
      `its skill ${long}'s copy would be named mt-implementer-${long}-<hash>, 65 characters, and TRAE CLI loads no skill named with more than 64`,
    );
  });
});

describe('traexRenderer: the package and the launch', () => {
  it('packages role.md and the own skills, and no imported skill', () => {
    const r = traexRole(base, { imported: ['lark-doc'], files: { 'skills/tdd/run.sh': 'npm test\n' } });
    expect(traexRenderer.packagedSkills(r).map((s) => s.name)).toEqual(['tdd']);
    expect(bytesecRenderer.packagedSkills(r).map((s) => s.name)).toEqual(['tdd', 'lark-doc']);
    const rendered = renderNative(root, r, traexRenderer, readFileSync(r.roleMdPath ?? ''));
    const files = (path: string) => readFileSync(join(rendered.dir, path), 'utf8');
    expect(files('role.md')).toBe('You change code in this repository.\n');
    expect(files('skills/tdd/SKILL.md')).toBe(skillMd('tdd'));
    expect(files('skills/tdd/run.sh')).toBe('npm test\n');
    expect(() => files('skills/lark-doc/SKILL.md')).toThrow(/ENOENT/);
  });

  it("does not read an imported skill, so one too large for a package does not fail the render", () => {
    const r = traexRole(base, { imported: ['lark-doc'] });
    writeFileSync(join(homeOf(base), '.agents', 'skills', 'lark-doc', 'big.bin'), Buffer.alloc(MAX_PACKAGE_BYTES + 1));
    expect(() => renderNative(root, r, traexRenderer, undefined)).not.toThrow();
    expect(() => renderNative(join(base, 'other'), r, bytesecRenderer, undefined)).toThrow(/at most 16777216 are rendered/);
  });

  it("launches with no arguments and no environment, and a session: role.md as its system prompt, and its skills in the role's order", () => {
    const r = traexRole(base, { own: { tdd: skillMd('tdd'), lint: skillMd('lint') }, imported: ['lark-doc', 'lark-im'] });
    const rendered = renderNative(root, r, traexRenderer, readFileSync(r.roleMdPath ?? ''));
    const hash8 = rendered.hash.slice(0, 8);
    expect(rendered.args).toEqual([]);
    expect(rendered.env).toEqual({});
    expect(rendered.session).toEqual({
      systemPrompt: 'You change code in this repository.\n',
      skills: [`mt-implementer-lint-${hash8}`, `mt-implementer-tdd-${hash8}`, 'lark-doc', 'lark-im'],
    });
    expect(copyName(r, { name: 'tdd' }, rendered.hash)).toBe(`mt-implementer-tdd-${hash8}`);
  });

  it('gives no system prompt for a role with no role.md, or an empty one, and an empty list for a role with no skills', () => {
    const none = traexRole(base, { roleMd: null });
    expect(renderNative(root, none, traexRenderer, undefined).session).toEqual({ skills: [expect.stringMatching(/^mt-implementer-tdd-[0-9a-f]{8}$/)] });
    const empty = traexRole(base, { name: 'reviewer', roleMd: '', own: {} });
    expect(renderNative(root, empty, traexRenderer, Buffer.alloc(0)).session).toEqual({ skills: [] });
  });
});
```

- [ ] **Step 3.2: Run it and see it fail.**

```bash
npx vitest run tests/render-traex.test.ts
```

Expected: the file fails to load, `Error: Cannot find module '../src/render/traex.js' imported from '…/tests/render-traex.test.ts'`: `Test Files  1 failed (1)`, `Tests  no tests`.

- [ ] **Step 3.3: Write the renderer.**

In `src/render/bytesec.ts`, replace:

```ts
    return undefined;
  },

  files(role: Role, roleMd: Buffer | undefined, skills: readonly SkillFiles[]): PackageFile[] {
    const description = oneLine(role.description ?? '') || `the ${role.name} role`;
```

with:

```ts
    return undefined;
  },

  /** Every skill, its own and those it imports: a package's agent may use only the package's. */
  packagedSkills(role) {
    return role.skills;
  },

  files(role: Role, roleMd: Buffer | undefined, skills: readonly SkillFiles[]): PackageFile[] {
    const description = oneLine(role.description ?? '') || `the ${role.name} role`;
```

In `src/render/native.ts`, replace:

```ts
import { bytesecRenderer } from './bytesec.js';
```

with:

```ts
import { bytesecRenderer } from './bytesec.js';
import { traexRenderer } from './traex.js';
```

In `src/render/native.ts`, replace:

```ts
 * This holds for the skills a role imports by name as for its own: both are in
 * `role.skills`.
```

with:

```ts
 * This holds for the skills a role imports by name as for its own, when its
 * renderer reads them into the package (`packagedSkills`).
```

In `src/render/native.ts`, replace:

```ts
const RENDERERS: readonly Renderer[] = [bytesecRenderer];
```

with:

```ts
const RENDERERS: readonly Renderer[] = [bytesecRenderer, traexRenderer];
```

In `src/render/native.ts`, replace:

```ts
  const files = renderer.files(role, roleMd, role.skills.map((s) => readSkill(s, budget)));
```

with:

```ts
  const files = renderer.files(role, roleMd, renderer.packagedSkills(role).map((s) => readSkill(s, budget)));
```

Create `src/render/traex.ts`:

```ts
import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isOwnSkill, type Role, type Skill } from '../roles.js';
import type { Launch, PackageFile, Renderer, SkillFiles } from './types.js';

/**
 * TRAE CLI's renderer (traex renderer spec §2, §3): a role becomes a session's
 * own system prompt and skill selection, sent over ACP.
 *
 * Measured against TRAE CLI 0.221.0 over ACP (`traex acp serve`), each with a
 * code word the model had to repeat:
 * - `session/new` takes `systemPrompt: {mode: "append", content: [{type:
 *   "text", text}]}`, and the model follows it; the project's own AGENTS.md is
 *   still loaded beside it. A session resumed or loaded in a new process keeps
 *   it without its being sent again.
 * - `_meta: {trae: {options: {skills: [names]}}}` on `session/new`,
 *   `session/resume` or `session/load` gives the session exactly the named
 *   skills of those traex found. It does not survive a resume or load on its
 *   own, so it is sent on each. An empty list gives no skills at all; a name
 *   traex did not find is dropped silently.
 * - Skills are found in `$TRAE_HOME/skills` (by default `~/.trae/skills`),
 *   `~/.agents/skills`, installed plugins, and the project's `.trae/skills/`
 *   (the working directory's and the git root's), never in `~/.claude/skills`.
 *   A project skill shadows a user skill of the same name. A skill folder that
 *   is a link is followed. A skill in a `.trae/skills/` that git ignores is
 *   still loaded. Nothing else loads a skill for the model.
 * - A skill name may hold capitals and underscores; one longer than 64
 *   characters is skipped, with a warning in the agent's own message.
 * - TRAE CLI has no setting that bounds the steps of a turn, so this renderer
 *   has no `maxSteps`, and a traex role that sets `agent.maxSteps` is refused.
 *
 * So the package holds `role.md` and the role's own skills; each own skill is
 * copied into the run's working directory under a name of its own (`copyName`,
 * spec §4), and the session is narrowed to those copies and the skills the role
 * imports, which traex reads from the user's folders.
 */

/** traex and the names it is installed under; `ta` and `coco` are too, but too general to claim. */
const COMMANDS = ['traex', 'traecli', 'trae-cli', 'trae-agent'];
/** What an own skill's name may hold: its copy's name is made from it, and no pattern escapes it. */
const OWN_NAME = /^[A-Za-z0-9_-]+$/;
/** The longest skill name TRAE CLI loads. */
export const TRAEX_SKILL_NAME_MAX = 64;
/** How much of the package's hash a copy's name carries. */
const HASH_CHARS = 8;
/** Variables that move where TRAE CLI reads its skills and its login. */
const HOMES = ['TRAE_HOME', 'HOME'];

/**
 * An own skill's copy's name in a run's working directory (spec §4):
 * `mt-<role>-<skill>-<hash8>`, the first 8 characters of the package's hash, so
 * that two runs of one role, claimed either side of an edit, keep their own.
 */
export function copyName(role: Pick<Role, 'name'>, skill: Pick<Skill, 'name'>, hash: string): string {
  return `mt-${role.name}-${skill.name}-${hash.slice(0, HASH_CHARS)}`;
}

export const traexRenderer: Renderer = {
  id: 'traex',
  workspaceSkills: true,

  handles(role) {
    return role.agent.driver === 'acp' && COMMANDS.includes(basename(role.agent.command));
  },

  refuses(role) {
    for (const key of HOMES) {
      if (role.agent.env[key] !== undefined || role.agent.passEnv.includes(key)) {
        return `its environment sets ${key}, so TRAE CLI would read its skills, and its login, from elsewhere`;
      }
    }
    for (const skill of role.skills) {
      if (isOwnSkill(role, skill)) {
        if (!OWN_NAME.test(skill.name)) {
          return `TRAE CLI cannot load its skill ${JSON.stringify(skill.name)} under a copy's name: an own skill's name is letters, digits, '_' and '-'`;
        }
        if (skill.plainName !== true) {
          return `its skill ${skill.name}'s SKILL.md gives its name: on more than one line, so its copy cannot be renamed`;
        }
        const copy = copyName(role, skill, '-'.repeat(HASH_CHARS));
        if (copy.length > TRAEX_SKILL_NAME_MAX) {
          return (
            `its skill ${skill.name}'s copy would be named ${copyName(role, skill, '')}<hash>, ${copy.length} characters, ` +
            `and TRAE CLI loads no skill named with more than ${TRAEX_SKILL_NAME_MAX}`
          );
        }
        continue;
      }
      // Read from the record made at load, never from the disk: the same answer at startup and at every run.
      const found = role.traexSkillDirs?.get(skill.name);
      if (found === undefined) return `its imported skill ${skill.name} was not looked up where TRAE CLI reads skills`;
      if (found.kind === 'refused') return `its imported skill ${skill.name}: ${found.reason}`;
      if (found.kind === 'none') {
        return (
          `TRAE CLI would not read its imported skill ${skill.name}: it is in ${dirname(skill.dir)}, ` +
          'and TRAE CLI reads only ~/.trae/skills and ~/.agents/skills'
        );
      }
    }
    return undefined;
  },

  /** Only the own skills: traex reads an imported one from the user's folders, so none is read into the package. */
  packagedSkills(role) {
    return role.skills.filter((s) => isOwnSkill(role, s));
  },

  files(_role: Role, roleMd: Buffer | undefined, skills: readonly SkillFiles[]): PackageFile[] {
    // role.md as the claim read it, byte for byte: the run records its hash.
    const files: PackageFile[] = roleMd === undefined ? [] : [{ path: 'role.md', bytes: roleMd }];
    for (const skill of skills) {
      for (const f of skill.files) files.push({ path: `skills/${skill.name}/${f.path}`, bytes: f.bytes });
    }
    return files;
  },

  launch(role: Role, dir: string): Launch {
    const roleMd = join(dir, 'role.md');
    // The package's own role.md, just checked against the bytes the claim read.
    const text = lstatSync(roleMd, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(roleMd, 'utf8') : '';
    const skills = role.skills.map((s) => (isOwnSkill(role, s) ? copyName(role, s, basename(dir)) : s.name));
    return { args: [], env: {}, session: { ...(text === '' ? {} : { systemPrompt: text }), skills } };
  },
};
```

In `src/render/types.ts`, replace:

```ts
import type { Role } from '../roles.js';

/**
 * Native rendering (plan R): a role delivered to its coding agent in the
 * agent's own format -- role.md as its system prompt, the skills through its
 * own skill loading -- instead of in the task prompt (spec §2.2, §7.1).
 *
 * A renderer is one coding agent's format. It decides which roles it takes, and
 * says, as files and launch arguments, what a role becomes; `./native.ts` reads
 * the role's files, writes the package and says where it is. Only bytesec has a
 * renderer; Claude Code's is a later one behind the same interface.
```

with:

```ts
import type { Role, Skill } from '../roles.js';

/**
 * Native rendering (plan R): a role delivered to its coding agent in the
 * agent's own format -- role.md as its system prompt, the skills through its
 * own skill loading -- instead of in the task prompt (spec §2.2, §7.1).
 *
 * A renderer is one coding agent's format. It decides which roles it takes, and
 * says, as files and launch arguments, what a role becomes; `./native.ts` reads
 * the role's files, writes the package and says where it is. bytesec and TRAE
 * CLI have one each; Claude Code's is a later one behind the same interface.
```

In `src/render/types.ts`, replace:

```ts
/** What a run is given to use a package: arguments after its agent's own, and environment. */
export interface Launch {
  args: readonly string[];
  env: Readonly<Record<string, string>>;
```

with:

```ts
/**
 * What a session is given at its start, beside its arguments and environment
 * (traex renderer spec §3, §5): a system prompt, and the only skills it may use.
 */
export interface LaunchSession {
  systemPrompt?: string;
  skills: readonly string[];
}

/** What a run is given to use a package: arguments after its agent's own, environment, and session fields. */
export interface Launch {
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  session?: LaunchSession;
```

In `src/render/types.ts`, replace:

```ts
  /** Why a role it handles cannot be rendered, or undefined when it can. */
  refuses(role: Role): string | undefined;
```

with:

```ts
  /**
   * Whether the role's own skills are copied into a run's working directory
   * when it is rendered (traex renderer spec §4), for an agent that finds
   * skills only there or in the user's folders.
   */
  readonly workspaceSkills?: boolean;
  /** Why a role it handles cannot be rendered, or undefined when it can. */
  refuses(role: Role): string | undefined;
  /** The skills read into the package: every one, or only those the agent cannot find where they are. */
  packagedSkills(role: Role): readonly Skill[];
```

- [ ] **Step 3.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/render-traex.test.ts tests/render-native.test.ts tests/render-bytesec.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  3 passed (3)`, `Tests  47 passed (47)`; the typecheck is clean; unit `Tests  3918 passed (3918)`, thirteen new.

- [ ] **Step 3.5: Commit.**

```bash
git add src/render/traex.ts tests/helpers/traex.ts tests/render-traex.test.ts src/render/types.ts src/render/bytesec.ts src/render/native.ts
git commit -m "Render a TRAE CLI role: role.md and its own skills in its package, and a session with role.md as its system prompt and exactly its skills"
```

- [ ] **Step 3.6: Check a skill traex does not read is refused by its record.** With `if (found.kind === 'none') {` in `src/render/traex.ts` replaced by `if (false) {`, so a skill found only in `~/.claude/skills` passes, `npx vitest run tests/render-traex.test.ts` gives `Tests  1 failed | 12 passed (13)`: the skill found only in `~/.claude/skills`, `expected undefined to be 'TRAE CLI would not read its imported …'`. Undo it with `git checkout src/render/traex.ts`.

### Task 4: The startup note, and `mt role check`

**Files:**

- Create: `tests/traex-check.test.ts`
- Modify: `src/render/native.ts`, `src/team.ts`, `src/cli/role.ts`

§3 and §7. `refusalOf(role)`, the renderer that handles a role with something to render and refuses it, with its reason; `loadTeam` notes each such role once, beside its other notes. `mt role check`'s `native:` line says a rendered traex role runs as a traex session, and a refused role that it goes in the prompt; its `skills:` line names a rendered traex role's own skills as copied and its imported ones from the folder traex reads. A traex role with `agent.maxSteps` is refused by the existing rule, with its existing message.

- [ ] **Step 4.1: Write the failing test.**

Create `tests/traex-check.test.ts`:

```ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { loadTeam } from '../src/team.js';
import { mtFixture, type MtFixture } from './helpers/mt.js';
import { skillMd } from './helpers/traex.js';

/**
 * A traex role at startup and in `mt role check` (traex renderer spec §3, §7):
 * a refusal noted once, with its reason; a rendered role's skills, and where
 * each comes from; and agent.maxSteps refused, as for any agent with no limit.
 */

let root: string;
let home: string;
let user: string;
let fx: MtFixture | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt-traex-check-')));
  home = join(root, 'home');
  user = join(root, 'user');
  mkdirSync(join(root, 'repo'), { recursive: true });
});
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
  rmSync(root, { recursive: true, force: true });
});

const TRAEX = 'agent:\n  driver: acp\n  command: traex\n  args: [acp, serve]\n';

/** A role directory under `at`, with a role.md, an own skill tdd, and `files`. */
function roleDir(at: string, name: string, config: string, files: Record<string, string> = {}): void {
  const dir = join(at, 'roles', name);
  mkdirSync(join(dir, 'skills', 'tdd'), { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), config);
  writeFileSync(join(dir, 'role.md'), 'You change code.\n');
  writeFileSync(join(dir, 'skills', 'tdd', 'SKILL.md'), skillMd('tdd'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text, { mode: 0o600 });
}

/** A user skill in the made-up home's `folder`. */
function userSkill(folder: string, name: string): string {
  const dir = join(user, folder, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMd(name));
  return dir;
}

function teamFor() {
  const e = {
    MT_HOME: home,
    MT_WORKSPACE: join(root, 'repo'),
    MT_OWNER_OPEN_ID: 'ou_owner',
    LARK_APP_ID: 'cli_app',
    LARK_APP_SECRET: 'app-secret',
    MT_AGENT_COMMAND: 'claude-agent-acp',
    HOME: user,
  };
  return loadTeam(loadConfig(e, () => undefined), e);
}

describe('loadTeam: a traex role', () => {
  it('notes, once, a role a renderer handles but refuses, with the reason, and nothing for one it renders', () => {
    roleDir(home, 'implementer', TRAEX);
    roleDir(home, 'reviewer', TRAEX, { '.env': 'TRAE_HOME=/elsewhere\n' });
    const team = teamFor();
    expect(team.notes).toEqual([
      'role reviewer is not rendered for traex, so its role.md and skills go in the task prompt: ' +
        'its environment sets TRAE_HOME, so TRAE CLI would read its skills, and its login, from elsewhere',
    ]);
    expect([...team.roles.keys()].sort()).toEqual(['default', 'implementer', 'reviewer']);
  });

  it("refuses agent.maxSteps at startup, with the existing message: traex has no step limit", () => {
    roleDir(home, 'implementer', `${TRAEX}  maxSteps: 20\n`);
    expect(() => teamFor()).toThrow(
      `${join(home, 'roles', 'implementer', 'config.yaml')}: agent.maxSteps: this role's agent (traex over acp) has no step limit the gateway can set`,
    );
  });
});

describe('mt role check: a traex role', () => {
  it("shows a rendered role's skills, its own copied into the working directory and its imported ones from traex's folder", async () => {
    fx = mtFixture();
    roleDir(fx.home, 'implementer', `${TRAEX}  skills: [lark-doc]\n`);
    const doc = userSkill('.trae/skills', 'lark-doc');
    userSkill('.agents/skills', 'lark-doc');
    const r = await fx.run(['role', 'check', 'implementer'], { env: { HOME: user } });
    expect(r.code, r.out).toBe(0);
    const lines = r.out.split('\n');
    expect(lines.filter((l) => l.startsWith('native: '))).toEqual([
      'native: role implementer runs as a traex session, with role.md as its system prompt and only its skills',
    ]);
    expect(lines.filter((l) => l.startsWith('skills: '))).toEqual([
      "skills: role implementer loads tdd (own, copied into the run's working directory as mt-implementer-tdd-<hash>), " +
        `lark-doc (imported, from ${doc})`,
    ]);
  });

  it('shows a refusal with its reason, and the role as going in the prompt', async () => {
    fx = mtFixture();
    roleDir(fx.home, 'implementer', `${TRAEX}  skills: [lark-doc]\n`);
    const claude = userSkill('.claude/skills', 'lark-doc');
    const r = await fx.run(['role', 'check', 'implementer'], { env: { HOME: user } });
    expect(r.code, r.out).toBe(0);
    const reason = `TRAE CLI would not read its imported skill lark-doc: it is in ${join(user, '.claude', 'skills')}, and TRAE CLI reads only ~/.trae/skills and ~/.agents/skills`;
    const lines = r.out.split('\n');
    expect(lines.filter((l) => l.startsWith('native: '))).toEqual([
      `native: role implementer does not: ${reason}; its role.md and skills go in the task prompt`,
    ]);
    expect(lines.filter((l) => l.startsWith('skills: '))).toEqual([`skills: role implementer loads tdd (its own), lark-doc (from ${claude})`]);
    expect(lines).toContain(`note: role implementer is not rendered for traex, so its role.md and skills go in the task prompt: ${reason}`);
  });
});
```

- [ ] **Step 4.2: Run it and see it fail.**

```bash
npx vitest run tests/traex-check.test.ts
```

Expected: `Tests  3 failed | 1 passed (4)`: the startup note, `expected [] to deeply equal [ Array(1) ]`, and the two `mt role check` tests, `expected [ Array(1) ] to deeply equal [ Array(1) ]`, today's lines. The `maxSteps` refusal passes already: it is the existing rule.

- [ ] **Step 4.3: Note the refusal, and show it.**

In `src/cli/role.ts`, replace:

```ts
import { nativeFor } from '../render/native.js';
```

with:

```ts
import { nativeFor, refusalOf } from '../render/native.js';
import { copyName, traexRenderer } from '../render/traex.js';
```

In `src/cli/role.ts`, replace:

```ts
  for (const role of real.roles ?? []) {
    const native = nativeFor(role);
    io.out(
      native.ok
        ? `native: role ${role.name} runs as a ${native.renderer.id} agent package`
        : `native: role ${role.name} does not: ${native.reason}`,
    );
  }
  // One line a role with skills: each by name, its own or imported by agent.skills, and from where.
  for (const role of real.roles ?? []) {
    if (role.skills.length === 0) continue;
    const named = role.skills.map((s) => (isOwnSkill(role, s) ? `${s.name} (its own)` : `${s.name} (from ${s.dir})`));
```

with:

```ts
  for (const role of real.roles ?? []) io.out(nativeLine(role));
  // One line a role with skills: each by name, its own or imported by agent.skills, and from where.
  for (const role of real.roles ?? []) {
    if (role.skills.length === 0) continue;
    const named = role.skills.map((s) => skillCell(role, s));
```

In `src/cli/role.ts`, replace:

```ts
  return out;
}

/** `mt role check`'s line for a role's max_running, and where it comes from. */
function stepsLine(role: Role): string {
```

with:

```ts
  return out;
}

/** `mt role check`'s line for whether a role's runs are rendered, and as what, or why not (traex renderer spec §7). */
function nativeLine(role: Role): string {
  const native = nativeFor(role);
  if (native.ok && native.renderer === traexRenderer) {
    return `native: role ${role.name} runs as a traex session, with role.md as its system prompt and only its skills`;
  }
  if (native.ok) return `native: role ${role.name} runs as a ${native.renderer.id} agent package`;
  const refused = refusalOf(role) === undefined ? '' : '; its role.md and skills go in the task prompt';
  return `native: role ${role.name} does not: ${native.reason}${refused}`;
}

/**
 * A skill in `mt role check`'s line: its own or imported, and from where. A
 * rendered traex role's own skill is copied into the run's working directory,
 * and an imported one is read from the folder traex reads it from.
 */
function skillCell(role: Role, skill: Role['skills'][number]): string {
  const own = isOwnSkill(role, skill);
  const native = nativeFor(role);
  if (!native.ok || native.renderer !== traexRenderer) return own ? `${skill.name} (its own)` : `${skill.name} (from ${skill.dir})`;
  if (own) return `${skill.name} (own, copied into the run's working directory as ${copyName(role, skill, '')}<hash>)`;
  const found = role.traexSkillDirs?.get(skill.name);
  return `${skill.name} (imported, from ${found?.kind === 'found' ? found.dir : skill.dir})`;
}

/** `mt role check`'s line for a role's max_running, and where it comes from. */
function stepsLine(role: Role): string {
```

In `src/render/native.ts`, replace:

```ts
  return refused === undefined ? { ok: true, renderer } : { ok: false, reason: refused };
}

/** What a failed render's note adds for a role whose agent.maxSteps it was to carry: the run goes without it. */
export function stepsDropped(role: Role): string {
```

with:

```ts
  return refused === undefined ? { ok: true, renderer } : { ok: false, reason: refused };
}

/**
 * The renderer that handles a role but refuses it, with its reason; undefined
 * for a role no renderer handles, one that opts out or has nothing to render,
 * and one that is rendered. What startup notes, once, and `mt role check`
 * shows (traex renderer spec §3, §7).
 */
export function refusalOf(role: Role): { renderer: Renderer; reason: string } | undefined {
  if (role.agent.native === false || (role.roleMdPath === undefined && role.skills.length === 0)) return undefined;
  const renderer = rendererFor(role);
  const reason = renderer?.refuses(role);
  return renderer === undefined || reason === undefined ? undefined : { renderer, reason };
}

/** What a failed render's note adds for a role whose agent.maxSteps it was to carry: the run goes without it. */
export function stepsDropped(role: Role): string {
```

In `src/team.ts`, replace:

```ts
import { nativeFor, rendererFor } from './render/native.js';
```

with:

```ts
import { nativeFor, refusalOf, rendererFor } from './render/native.js';
```

In `src/team.ts`, replace:

```ts
    notes.push(...loaded.notes);
```

with:

```ts
    notes.push(...loaded.notes);
    // Once, here: a run of a refused role gets no note of its own (traex renderer spec §3).
    const refused = refusalOf(loaded.role);
    if (refused !== undefined) {
      notes.push(
        `role ${name} is not rendered for ${refused.renderer.id}, so its role.md and skills go in the task prompt: ${refused.reason}`,
      );
    }
```

- [ ] **Step 4.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/traex-check.test.ts tests/mt-role.test.ts tests/team.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  3 passed (3)`, `Tests  70 passed (70)`; the typecheck is clean; unit `Tests  3922 passed (3922)`, four new.

- [ ] **Step 4.5: Commit.**

```bash
git add tests/traex-check.test.ts src/render/native.ts src/team.ts src/cli/role.ts
git commit -m "Note at startup each role a renderer refuses, with why, and show in mt role check a TRAE CLI role's skills and where each comes from"
```

---

## Phase 3: the session fields

Tasks 5 and 6. How a launch's `session` reaches the agent: the drivers (Task 5), then the registry and the actor (Task 6). Nothing gives one yet but the tests. Phase 3 ends green.

---

### Task 5: The drivers

**Files:**

- Create: `tests/acp-session-fields.e2e.ts`
- Modify: `tests/fakes/agent.mjs`, `src/driver/types.ts`, `src/driver/acp/driver.ts`, `src/driver/cli/driver.ts`

§5. `StartOptions.session`. The ACP driver sends `_meta: {trae: {options: {skills}}}` on `session/resume`, `session/load` and `session/new`, the fresh one a refused resume falls back to included, and `systemPrompt: {mode: "append", content: [{type: "text", text}]}` on `session/new` only, when given; nothing when `session` is absent. The structured-CLI driver refuses a `session` before anything else, as the ACP driver refuses arguments. The fake agent logs a session method's `_meta` and `systemPrompt` when they are sent. The test is an e2e file: it spawns the fake agent, as `tests/acp-driver.e2e.ts` does.

- [ ] **Step 5.1: Write the failing test.**

Create `tests/acp-session-fields.e2e.ts`:

```ts
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpDriver } from '../src/driver/acp/driver.js';
import { createCliDriver } from '../src/driver/cli/driver.js';
import type { StartOptions } from '../src/driver/types.js';

/**
 * The session fields a rendered TRAE CLI run starts with (traex renderer spec
 * §5), against the fake agent, which logs each method's params: the skill
 * selection on every way a session is established, since it does not survive
 * a resume or load, and the system prompt on a new session only.
 */

const AGENT = fileURLToPath(new URL('./fakes/agent.mjs', import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const SESSION = { systemPrompt: 'You review code.\n', skills: ['mt-reviewer-tdd-0123abcd', 'lark-doc'] };
const META = { trae: { options: { skills: SESSION.skills } } };
const PROMPT = { mode: 'append', content: [{ type: 'text', text: SESSION.systemPrompt }] };

/** Start a session on the fake agent in `mode`, and give the methods it was asked for, each with what it logged. */
async function started(mode: string, opts: Omit<StartOptions, 'cwd'>): Promise<Array<Record<string, unknown>>> {
  const dir = mkdtempSync(join(tmpdir(), 'mt-acp-fields-'));
  const logPath = join(dir, 'agent.log');
  const driver = createAcpDriver({ command: process.execPath, args: [AGENT], env: { FAKE_AGENT_MODE: mode, FAKE_AGENT_LOG: logPath } });
  const s = await driver.start({ cwd: dir, ...opts });
  cleanups.push(async () => {
    await s.runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((e) => e['method'] !== 'initialize');
}

describe('ACP driver: the session fields', () => {
  it('sends the skills and the system prompt on session/new', async () => {
    expect(await started('basic', { session: SESSION })).toEqual([
      { method: 'session/new', cwd: expect.any(String), _meta: META, systemPrompt: PROMPT },
    ]);
  });

  it('sends the skills, and no system prompt, on session/resume and on session/load', async () => {
    expect(await started('resume', { providerSessionId: 'sess_prior', session: SESSION })).toEqual([
      { method: 'session/resume', sessionId: 'sess_prior', _meta: META },
    ]);
    expect(await started('load', { providerSessionId: 'sess_prior', session: SESSION })).toEqual([
      { method: 'session/load', sessionId: 'sess_prior', _meta: META },
    ]);
  });

  it('sends both on the fresh session a refused resume falls back to, which is a new one', async () => {
    expect(await started('refuse-resume', { providerSessionId: 'ses_gone', session: SESSION })).toEqual([
      { method: 'session/resume', sessionId: 'ses_gone', _meta: META },
      { method: 'session/load', sessionId: 'ses_gone', _meta: META },
      { method: 'session/new', cwd: expect.any(String), _meta: META, systemPrompt: PROMPT },
    ]);
  });

  it('sends an empty list for a session with no skills, and no system prompt when none is given', async () => {
    expect(await started('basic', { session: { skills: [] } })).toEqual([
      { method: 'session/new', cwd: expect.any(String), _meta: { trae: { options: { skills: [] } } } },
    ]);
  });

  it('sends neither when no session fields are given', async () => {
    expect(await started('resume', { providerSessionId: 'sess_prior' })).toEqual([{ method: 'session/resume', sessionId: 'sess_prior' }]);
    expect(await started('basic', {})).toEqual([{ method: 'session/new', cwd: expect.any(String) }]);
  });
});

describe('the structured-cli driver', () => {
  it('refuses session fields it could not apply, as the acp driver refuses arguments', async () => {
    const driver = createCliDriver({ command: 'bytesec', args: ['run'] });
    await expect(driver.start({ cwd: tmpdir(), session: SESSION })).rejects.toThrow(
      'the structured-cli driver takes no session fields; only an acp agent is given them',
    );
  });
});
```

In `tests/fakes/agent.mjs`, replace:

```js
 * prompts, whose output the driver deliberately discards.
```

with:

```js
 * prompts, whose output the driver deliberately discards. A session's `_meta` and
 * `systemPrompt`, when the driver sends them, are logged with its method.
```

In `tests/fakes/agent.mjs`, replace:

```js
  appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
```

with:

```js
  appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

/** A session method's `_meta` and `systemPrompt`, for its log line, only when sent. */
function sessionFields(params) {
  return {
    ...(params._meta === undefined ? {} : { _meta: params._meta }),
    ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
  };
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
```

In `tests/fakes/agent.mjs`, replace:

```js
      record({ method, cwd: params.cwd });
      current = SESSION_ID;
      result(id, { sessionId: SESSION_ID });
      return;

    case 'session/resume':
      record({ method, sessionId: params.sessionId });
```

with:

```js
      record({ method, cwd: params.cwd, ...sessionFields(params) });
      current = SESSION_ID;
      result(id, { sessionId: SESSION_ID });
      return;

    case 'session/resume':
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
```

In `tests/fakes/agent.mjs`, replace:

```js
      record({ method, sessionId: params.sessionId });
```

with:

```js
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
```

- [ ] **Step 5.2: Run it and see it fail.**

```bash
npx vitest run --project e2e tests/acp-session-fields.e2e.ts
```

Expected: `Tests  5 failed | 1 passed (6)`: each session method logged with no `_meta` or `systemPrompt`, the first `expected [ { method: 'session/new', …(1) } ] to deeply equal [ { method: 'session/new', …(3) } ]`, and the structured-CLI start, `promise resolved "{ runtime: CliRuntime{}, …(1) }" instead of rejecting`. Sending nothing without `session` passes already.

- [ ] **Step 5.3: Send the fields.**

In `src/driver/acp/driver.ts`, replace:

```ts
    if (opts.providerSessionId !== undefined) {
      if (canResume) {
        const answer = await refusal(
          'session/resume',
          conn.agent.request('session/resume', {
            sessionId: opts.providerSessionId,
            cwd: opts.cwd,
```

with:

```ts
    // The skill selection on every way in: it does not survive a resume or a
    // load on its own (traex renderer spec §2, §5).
    const meta = opts.session === undefined ? {} : { _meta: { trae: { options: { skills: [...opts.session.skills] } } } };
    if (opts.providerSessionId !== undefined) {
      if (canResume) {
        const answer = await refusal(
          'session/resume',
          conn.agent.request('session/resume', {
            sessionId: opts.providerSessionId,
            cwd: opts.cwd,
            ...meta,
```

In `src/driver/acp/driver.ts`, replace:

```ts
            mcpServers: [],
```

with:

```ts
            mcpServers: [],
            ...meta,
```

In `src/driver/acp/driver.ts`, replace:

```ts
    const created: NewSessionResponse = await conn.agent.request('session/new', {
      cwd: opts.cwd,
      mcpServers: [],
```

with:

```ts
    // The system prompt on a new session only, a refused resume's fresh one
    // included: a resumed or loaded session keeps it, so it is never sent twice.
    const text = opts.session?.systemPrompt;
    const prompt = text === undefined ? {} : { systemPrompt: { mode: 'append', content: [{ type: 'text', text }] } };
    const created: NewSessionResponse = await conn.agent.request('session/new', {
      cwd: opts.cwd,
      mcpServers: [],
      ...meta,
      ...prompt,
```

In `src/driver/cli/driver.ts`, replace:

```ts
    async start(opts: StartOptions) {
```

with:

```ts
    async start(opts: StartOptions) {
      // Only an ACP agent takes a system prompt and a skill selection: starting
      // without them would quietly run the role another way than it was rendered.
      if (opts.session !== undefined) {
        throw new Error('the structured-cli driver takes no session fields; only an acp agent is given them');
      }
```

In `src/driver/types.ts`, replace:

```ts
import type { PermissionOption, TurnTerminal } from '../types.js';
```

with:

```ts
import type { LaunchSession } from '../render/types.js';
import type { PermissionOption, TurnTerminal } from '../types.js';
```

In `src/driver/types.ts`, replace:

```ts
  args?: readonly string[] | undefined;
```

with:

```ts
  args?: readonly string[] | undefined;
  /**
   * What a rendered TRAE CLI run's session starts with (traex renderer spec
   * §5): its role.md as the system prompt, and the only skills it may use.
   * Only the ACP driver takes them; the structured-CLI driver refuses them,
   * rather than start an agent without them.
   */
  session?: LaunchSession | undefined;
```

- [ ] **Step 5.4: Run it and see it pass, then everything.**

```bash
npx vitest run --project e2e tests/acp-session-fields.e2e.ts tests/acp-driver.e2e.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: `Test Files  2 passed (2)`, `Tests  39 passed (39)`; the typecheck is clean; unit `Tests  3922 passed (3922)`, as many as before; e2e `Tests  251 passed (251)`, six new.

- [ ] **Step 5.5: Commit.**

```bash
git add tests/acp-session-fields.e2e.ts tests/fakes/agent.mjs src/driver/types.ts src/driver/acp/driver.ts src/driver/cli/driver.ts
git commit -m "Send a session's skills on every way an ACP session is established and its system prompt on a new one only, and refuse them on the structured CLI driver"
```

- [ ] **Step 5.6: Check the system prompt is sent.** With `const prompt = text === undefined ? {} : { systemPrompt: { mode: 'append', content: [{ type: 'text', text }] } };` in `src/driver/acp/driver.ts` replaced by `const prompt = {};`, so no session is given one, `npx vitest run --project e2e tests/acp-session-fields.e2e.ts` gives `Tests  2 failed | 4 passed (6)`: the new session, and the fresh one after a refused resume, each with no `systemPrompt`. Undo it with `git checkout src/driver/acp/driver.ts`.

### Task 6: The registry and the actor

**Files:**

- Modify: `tests/registry.test.ts`, `src/core/registry.ts`, `src/core/session-actor.ts`

§5. The registry's optional `sessionFor(sessionId, key)`, asked on every actor build after `argsFor`; its answer given to the `SessionActor` as `session`, which the actor passes to every `driver.start`, beside `env` and `args`.

- [ ] **Step 6.1: Write the failing test.**

In `tests/registry.test.ts`, replace:

```ts
    argsFor?: (sessionId: string) => readonly string[] | undefined;
```

with:

```ts
    argsFor?: (sessionId: string) => readonly string[] | undefined;
    sessionFor?: (sessionId: string) => { systemPrompt?: string; skills: readonly string[] } | undefined;
```

In `tests/registry.test.ts`, replace:

```ts
    ...(extra.argsFor === undefined ? {} : { argsFor: extra.argsFor }),
```

with:

```ts
    ...(extra.argsFor === undefined ? {} : { argsFor: extra.argsFor }),
    ...(extra.sessionFor === undefined ? {} : { sessionFor: extra.sessionFor }),
```

In `tests/registry.test.ts`, replace:

```ts
    expect(h.driver.starts[0]?.args).toBeUndefined();
```

with:

```ts
    expect(h.driver.starts[0]?.args).toBeUndefined();
    expect(h.driver.starts[0]?.session).toBeUndefined();
  });

  it("asks for the session's fields on every build, after its arguments, and passes them to every start", async () => {
    // A rendered TRAE CLI run's system prompt and skills (traex renderer spec §5).
    const asked: string[] = [];
    const h = harness(DEFAULT_MAX_LIVE, {
      argsFor: () => {
        asked.push('args');
        return undefined;
      },
      sessionFor: () => {
        asked.push('session');
        return { systemPrompt: `prompt ${asked.length}`, skills: ['mt-implementer-tdd-0123abcd'] };
      },
    });
    const session = h.registry.bindOrCreate(key(), OWNER).session;
    const first = await h.registry.actorFor(session.id, key());
    await first.submit({ messageId: 'om_s', appId: 'cli_app', input: { text: 'hi', paths: [] } });
    await h.registry.release(session.id);
    const second = await h.registry.actorFor(session.id, key());
    await second.submit({ messageId: 'om_s2', appId: 'cli_app', input: { text: 'again', paths: [] } });
    expect(asked).toEqual(['args', 'session', 'args', 'session']);
    expect(h.driver.starts.map((s) => s.session)).toEqual([
      { systemPrompt: 'prompt 2', skills: ['mt-implementer-tdd-0123abcd'] },
      { systemPrompt: 'prompt 4', skills: ['mt-implementer-tdd-0123abcd'] },
    ]);
```

- [ ] **Step 6.2: Run it and see it fail.**

```bash
npx vitest run tests/registry.test.ts
```

Expected: `Tests  1 failed | 63 passed (64)`: the new test, `expected [ 'args', 'args' ] to deeply equal [ Array(4) ]`, as the registry asks no `sessionFor`. The start with nothing given passes already.

- [ ] **Step 6.3: Carry the fields.**

In `src/core/registry.ts`, replace:

```ts
import type { Driver } from '../driver/types.js';
```

with:

```ts
import type { Driver } from '../driver/types.js';
import type { LaunchSession } from '../render/types.js';
```

In `src/core/registry.ts`, replace:

```ts
  argsFor?: (sessionId: string, key: BindingKey) => readonly string[] | undefined;
```

with:

```ts
  argsFor?: (sessionId: string, key: BindingKey) => readonly string[] | undefined;
  /**
   * A session's fields for its agent, asked on every actor build, after
   * `argsFor`: a rendered TRAE CLI run's or fire's system prompt and skills
   * (traex renderer spec §5). Held by the dispatcher and the scheduler, as the
   * arguments are.
   */
  sessionFor?: (sessionId: string, key: BindingKey) => LaunchSession | undefined;
```

In `src/core/registry.ts`, replace:

```ts
    const args = this.#deps.argsFor?.(sessionId, key);
```

with:

```ts
    const args = this.#deps.argsFor?.(sessionId, key);
    const fields = this.#deps.sessionFor?.(sessionId, key);
```

In `src/core/registry.ts`, replace:

```ts
      ...(args === undefined ? {} : { args }),
```

with:

```ts
      ...(args === undefined ? {} : { args }),
      ...(fields === undefined ? {} : { session: fields }),
```

In `src/core/session-actor.ts`, replace:

```ts
import { BOOT_ID, approvalNonce, newApprovalId, newTurnId, sendUuid, turnIdempotencyKey } from './ids.js';
```

with:

```ts
import { BOOT_ID, approvalNonce, newApprovalId, newTurnId, sendUuid, turnIdempotencyKey } from './ids.js';
import type { LaunchSession } from '../render/types.js';
```

In `src/core/session-actor.ts`, replace:

```ts
  args?: readonly string[] | undefined;
```

with:

```ts
  args?: readonly string[] | undefined;
  /** A rendered TRAE CLI run's system prompt and skills, passed to every start (traex renderer spec §5). */
  session?: LaunchSession | undefined;
```

In `src/core/session-actor.ts`, replace:

```ts
  readonly #args: readonly string[] | undefined;
```

with:

```ts
  readonly #args: readonly string[] | undefined;
  readonly #session: LaunchSession | undefined;
```

In `src/core/session-actor.ts`, replace:

```ts
    this.#args = deps.args;
```

with:

```ts
    this.#args = deps.args;
    this.#session = deps.session;
```

In `src/core/session-actor.ts`, replace:

```ts
        args: this.#args,
```

with:

```ts
        args: this.#args,
        session: this.#session,
```

- [ ] **Step 6.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/registry.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Tests  64 passed (64)`; the typecheck is clean; unit `Tests  3923 passed (3923)`, one new.

- [ ] **Step 6.5: Commit.**

```bash
git add tests/registry.test.ts src/core/registry.ts src/core/session-actor.ts
git commit -m "Ask for a session's fields on every actor build, and give them to every start of its agent"
```

---

## Phase 4: placing

Tasks 7 to 10. A rendered role's own skills, copied into a working directory, kept out of git, and removed: the pieces it stands on (Task 7), placing and removal outside git and through a stand-in git (Task 8), the real git and the shadowing note (Task 9), and the startup sweep (Task 10). Nothing calls them from a run yet. Phase 4 ends green.

---

### Task 7: The copies in use, and the git runner

**Files:**

- Create: `src/render/git.ts`, `tests/place-git.test.ts`
- Modify: `src/kanban/worktree.ts`, `src/render/native.ts`

§4. `PackagesInUse` counts copies in a second key space, by path: `holdCopies`, `releaseCopies` (which gives the paths a release leaves held by nobody) and `holdsCopy`. `PlaceGit` and `placeGitRunner`: `execFileSync('git', [...OVERRIDES, '-C', cwd, ...args])`, in `cwd`, in the environment given, killed with `SIGKILL` past its time; a refused call gives its exit and stderr, one that could not start or was stopped gives `{failed}`. `OVERRIDES` is exported from the worktree code.

- [ ] **Step 7.1: Write the failing test.**

Create `tests/place-git.test.ts`:

```ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeGitRunner } from '../src/render/git.js';
import { PackagesInUse } from '../src/render/native.js';
import { git, gitEnv } from './helpers/git.js';

/**
 * What placing a role's skills stands on (traex renderer spec §4): the copies
 * in use, counted beside the packages, and the synchronous git runner, with
 * the worktree code's overrides, stopped past its time.
 */

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-place-git-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('PackagesInUse: copies', () => {
  it('counts copies in a key space of their own, and says which a release leaves held by nobody', () => {
    const inUse = new PackagesInUse();
    inUse.hold('/w/.trae/skills/mt-r-a-01234567');
    expect(inUse.holdsCopy('/w/.trae/skills/mt-r-a-01234567')).toBe(false);
    inUse.holdCopies(['/w/.trae/skills/mt-r-a-01234567', '/w/.trae/skills/mt-r-b-01234567']);
    inUse.holdCopies(['/w/.trae/skills/mt-r-a-01234567']);
    expect(inUse.releaseCopies(['/w/.trae/skills/mt-r-a-01234567', '/w/.trae/skills/mt-r-b-01234567'])).toEqual([
      '/w/.trae/skills/mt-r-b-01234567',
    ]);
    expect(inUse.holdsCopy('/w/.trae/skills/mt-r-a-01234567')).toBe(true);
    expect(inUse.holdsCopy('/w/.trae/skills/mt-r-b-01234567')).toBe(false);
    expect(inUse.releaseCopies(['/w/.trae/skills/mt-r-a-01234567'])).toEqual(['/w/.trae/skills/mt-r-a-01234567']);
    // The package held under the same path is still held: the two never mix.
    expect(inUse.keeping('/x').has('/w/.trae/skills/mt-r-a-01234567')).toBe(true);
  });
});

describe('placeGitRunner', () => {
  const home = () => join(base, 'home');
  function repo(): string {
    const dir = join(base, 'repo');
    mkdirSync(dir);
    git(dir, gitEnv(home()), 'init', '-q');
    return dir;
  }

  it("runs git in the directory it is given, with the worktree code's overrides, and gives its exit and output", () => {
    const run = placeGitRunner(gitEnv(home()));
    const dir = repo();
    expect(run(['rev-parse', '--git-path', 'info/exclude'], dir)).toEqual({ code: 0, stdout: '.git/info/exclude\n', stderr: '' });
    expect(run(['config', '--get', 'core.hooksPath'], dir)).toEqual({ code: 0, stdout: '/dev/null\n', stderr: '' });
    expect(run(['config', '--get', 'core.fsmonitor'], dir)).toMatchObject({ code: 0, stdout: 'false\n' });
    expect(run(['check-ignore', '-q', 'nothing.txt'], dir)).toEqual({ code: 1, stdout: '', stderr: '' });
  });

  it('gives a refused call its exit and its stderr, never an empty answer', () => {
    const run = placeGitRunner(gitEnv(home()));
    const r = run(['rev-parse', '--git-path', 'info/exclude'], base);
    expect(r).toMatchObject({ code: 128, stdout: '' });
    expect('stderr' in r ? r.stderr : '').toMatch(/not a git repository/);
  });

  it('fails a call git cannot be started for, and one past its time, stopped', () => {
    const dir = repo();
    const missing = placeGitRunner({ ...gitEnv(home()), PATH: join(base, 'no-bin') })(['status'], dir);
    expect(missing).toEqual({ failed: expect.stringMatching(/ENOENT/) });
    const slow = placeGitRunner(gitEnv(home()), 200)(['-c', 'alias.slow=!sleep 5', 'slow'], dir);
    expect(slow).toEqual({ failed: 'git did not answer in 200 ms, and was stopped' });
  });
});
```

- [ ] **Step 7.2: Run it and see it fail.**

```bash
npx vitest run tests/place-git.test.ts
```

Expected: the file fails to load, `Error: Cannot find module '../src/render/git.js' imported from '…/tests/place-git.test.ts'`: `Test Files  1 failed (1)`, `Tests  no tests`.

- [ ] **Step 7.3: Count the copies, and run git.**

In `src/kanban/worktree.ts`, replace:

```ts
const OVERRIDES = [
```

with:

```ts
export const OVERRIDES = [
```

Create `src/render/git.ts`:

```ts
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
      if (typeof e.status === 'number') return { code: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      if (typeof e.signal === 'string') return { failed: `git was stopped by ${e.signal}` };
      return { failed: e.message ?? String(err) };
    }
  };
}
```

In `src/render/native.ts`, replace:

```ts
  readonly #held = new Map<string, number>();
```

with:

```ts
  readonly #held = new Map<string, number>();
  /** The copies of roles' own skills in runs' working directories (traex renderer spec §4), by real path: a key space of their own. */
  readonly #copies = new Map<string, number>();
```

In `src/render/native.ts`, replace:

```ts
    return new Set([rendered, ...this.#held.keys()]);
  }
}
```

with:

```ts
    return new Set([rendered, ...this.#held.keys()]);
  }

  holdCopies(paths: readonly string[]): void {
    for (const path of paths) this.#copies.set(path, (this.#copies.get(path) ?? 0) + 1);
  }

  /** Release each of `paths` once, and give those no run or fire holds any longer: the ones to remove. */
  releaseCopies(paths: readonly string[]): string[] {
    const free: string[] = [];
    for (const path of paths) {
      const left = (this.#copies.get(path) ?? 0) - 1;
      if (left > 0) this.#copies.set(path, left);
      else {
        this.#copies.delete(path);
        free.push(path);
      }
    }
    return free;
  }

  holdsCopy(path: string): boolean {
    return this.#copies.has(path);
  }
}
```

- [ ] **Step 7.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/place-git.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Tests  4 passed (4)`; the typecheck is clean; unit `Tests  3927 passed (3927)`, four new.

- [ ] **Step 7.5: Commit.**

```bash
git add src/render/git.ts tests/place-git.test.ts src/kanban/worktree.ts src/render/native.ts
git commit -m "Count the copies of roles' skills in use beside the packages, and run git for them synchronously, hardened and stopped past its time"
```

### Task 8: Placing and removal

**Files:**

- Create: `tests/place-skills.test.ts`
- Modify: `src/render/native.ts`

§4 and §6. `Rendered.files`, the package's files, which copies are made from. `placeSkills(cwd, rendered, role, deps)`: in a repository (`gitRootOf`, a `.git` in `cwd` or a parent), the exclude lines first, in every placing; `.trae` and `.trae/skills` made 0700 and real directories; per own skill, the copy's files (the marker first, `SKILL.md` renamed and parsed again); the exclude file never written through a link, its `info/` a real directory made only if missing, the file a regular one opened with `O_NOFOLLOW`; a folder of its name owned (`ownedFolder`: the pattern, a real directory, a regular marker opened without following a link, holding the home), untracked (`ls-files`), and reused if `holds()` and ignored; else staged as `.mt-stage-<hash8>-…` by the shared `stage()`, checked ignored, renamed in, checked again. Any failure releases what it held and removes what nobody else holds. `removeCopies(cwd, paths, deps)` asks `gitRootOf` afresh, and removes only a folder of the gateway's that `ls-files` says is untracked, noting each it keeps. Outside git no git call is made. Tested with a stand-in git that records every call.

- [ ] **Step 8.1: Write the failing test.**

Create `tests/place-skills.test.ts`:

```ts
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlaceGit, PlaceGitResult } from '../src/render/git.js';
import { EXCLUDE_LINES, PackagesInUse, placeSkills, removeCopies, renderNative, type CopyDeps, type Rendered } from '../src/render/native.js';
import { traexRenderer } from '../src/render/traex.js';
import type { Role } from '../src/roles.js';
import { skillMd, traexRole } from './helpers/traex.js';

/**
 * A rendered traex role's own skills, copied into a run's working directory
 * (traex renderer spec §4), and removed: outside git with no git call, and in
 * a repository through a stand-in git that records each call.
 */

let base: string;
let cwd: string;
let home: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-place-')));
  cwd = join(base, 'work');
  home = join(base, 'mt');
  mkdirSync(cwd);
  mkdirSync(home);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const OK = (stdout = ''): PlaceGitResult => ({ code: 0, stdout, stderr: '' });

/** A stand-in git: each call recorded, answered by `answer`, by default as a repository that ignores every copy. */
function standIn(answer: (args: readonly string[]) => PlaceGitResult | undefined = () => undefined) {
  const calls: string[] = [];
  const run: PlaceGit = (args, at) => {
    calls.push(`${at === cwd ? '' : `${at}: `}${args.join(' ')}`);
    return answer(args) ?? (args[0] === 'rev-parse' ? OK('.git/info/exclude\n') : OK());
  };
  return { calls, run };
}

function render(r: Role): Rendered {
  return renderNative(join(home, 'rendered'), r, traexRenderer, r.roleMdPath === undefined ? undefined : readFileSync(r.roleMdPath));
}

function deps(git?: PlaceGit, inUse = new PackagesInUse()): CopyDeps {
  return { home, git, inUse };
}

const skills = () => join(cwd, '.trae', 'skills');
const listed = () => readdirSync(skills()).sort();
const copyOf = (rendered: Rendered, skill = 'tdd') => join(skills(), `mt-implementer-${skill}-${rendered.hash.slice(0, 8)}`);

describe('placeSkills, outside git', () => {
  it("copies each own skill under its copy's name, its name: rewritten, with the marker, and makes no git call", () => {
    const r = traexRole(base, { imported: ['lark-doc'], files: { 'skills/tdd/run.sh': 'npm test\n' } });
    const rendered = render(r);
    const git = standIn();
    const inUse = new PackagesInUse();
    const placed = placeSkills(cwd, rendered, r, deps(git.run, inUse));
    const copy = copyOf(rendered);
    expect(placed).toEqual({ ok: true, copies: [copy], notes: [] });
    expect(git.calls).toEqual([]);
    expect(listed()).toEqual([`mt-implementer-tdd-${rendered.hash.slice(0, 8)}`]);
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(skillMd('tdd').replace('name: tdd', `name: mt-implementer-tdd-${rendered.hash.slice(0, 8)}`));
    expect(readFileSync(join(copy, 'run.sh'), 'utf8')).toBe('npm test\n');
    expect(readFileSync(join(copy, '.mt-owner'), 'utf8')).toBe(`${home}\n`);
    expect(statSync(join(copy, 'run.sh')).mode & 0o777).toBe(0o600);
    expect(statSync(join(cwd, '.trae')).mode & 0o777).toBe(0o700);
    expect(inUse.holdsCopy(copy)).toBe(true);
  });

  it('places nothing, and makes no .trae, for a role with no own skills', () => {
    const r = traexRole(base, { own: {}, imported: ['lark-doc'] });
    expect(placeSkills(cwd, render(r), r, deps())).toEqual({ ok: true, copies: [], notes: [] });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it('adds a name: after the opening fence when the claim read a SKILL.md with none, and keeps CRLF line endings', () => {
    const r = traexRole(base, { own: { tdd: skillMd('tdd'), lint: '---\r\nname: lint\r\ndescription: d\r\n---\r\nRun it.\r\n' } });
    writeFileSync(join(base, 'roles', 'implementer', 'skills', 'tdd', 'SKILL.md'), '---\ndescription: d\n---\n');
    const rendered = render(r);
    expect(placeSkills(cwd, rendered, r, deps())).toMatchObject({ ok: true });
    const h8 = rendered.hash.slice(0, 8);
    expect(readFileSync(join(copyOf(rendered), 'SKILL.md'), 'utf8')).toBe(`---\nname: mt-implementer-tdd-${h8}\ndescription: d\n---\n`);
    expect(readFileSync(join(copyOf(rendered, 'lint'), 'SKILL.md'), 'utf8')).toBe(`---\r\nname: mt-implementer-lint-${h8}\r\ndescription: d\r\n---\r\nRun it.\r\n`);
  });

  it('fails, leaving nothing, for a SKILL.md edited since startup so that its renamed front matter does not parse to the copy', () => {
    const r = traexRole(base);
    writeFileSync(join(base, 'roles', 'implementer', 'skills', 'tdd', 'SKILL.md'), '---\nname: >\n  tdd\ndescription: d\n---\n');
    const rendered = render(r);
    expect(placeSkills(cwd, rendered, r, deps())).toEqual({
      ok: false,
      reason: `skill tdd's SKILL.md does not parse to its copy's name mt-implementer-tdd-${rendered.hash.slice(0, 8)} once renamed`,
      notes: [],
    });
    expect(listed()).toEqual([]);
  });

  it('uses a copy already there that holds the same files, and replaces one changed since, leaving no staging', () => {
    const r = traexRole(base);
    const rendered = render(r);
    const inUse = new PackagesInUse();
    placeSkills(cwd, rendered, r, deps(undefined, inUse));
    const copy = copyOf(rendered);
    const first = statSync(copy).ino;
    expect(placeSkills(cwd, rendered, r, deps(undefined, inUse))).toEqual({ ok: true, copies: [copy], notes: [] });
    expect(statSync(copy).ino).toBe(first);
    // Held twice: one release leaves it held.
    expect(inUse.releaseCopies([copy])).toEqual([]);
    writeFileSync(join(copy, 'SKILL.md'), 'edited by an agent');
    expect(placeSkills(cwd, rendered, r, deps(undefined, inUse))).toMatchObject({ ok: true });
    expect(statSync(copy).ino).not.toBe(first);
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toContain(`name: mt-implementer-tdd-${rendered.hash.slice(0, 8)}`);
    expect(listed()).toEqual([`mt-implementer-tdd-${rendered.hash.slice(0, 8)}`]);
  });

  it("fails on a folder of the copy's name that is not this gateway's: no marker, another home's, a link, or a marker that is a link", () => {
    const r = traexRole(base);
    const rendered = render(r);
    const copy = copyOf(rendered);
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, '.mt-owner'), `${home}\n`);
    const cases: Array<[string, () => void]> = [
      ['no marker', () => mkdirSync(copy, { recursive: true })],
      ["another home's", () => (mkdirSync(copy, { recursive: true }), writeFileSync(join(copy, '.mt-owner'), '/other/home\n'))],
      ['a link', () => (mkdirSync(skills(), { recursive: true }), symlinkSync(elsewhere, copy))],
      ['a linked marker', () => (mkdirSync(copy, { recursive: true }), symlinkSync(join(elsewhere, '.mt-owner'), join(copy, '.mt-owner')))],
    ];
    for (const [what, make] of cases) {
      rmSync(join(cwd, '.trae'), { recursive: true, force: true });
      make();
      const before = readdirSync(copy).sort();
      expect(placeSkills(cwd, rendered, r, deps()), what).toEqual({
        ok: false,
        reason: `${copy} is in the way: it is not one of this gateway's copies`,
        notes: [],
      });
      expect(readdirSync(copy).sort(), what).toEqual(before);
      expect(listed(), what).toEqual([`mt-implementer-tdd-${rendered.hash.slice(0, 8)}`]);
    }
    expect(readFileSync(join(elsewhere, '.mt-owner'), 'utf8')).toBe(`${home}\n`);
  });

  it('fails when .trae or .trae/skills is a link or a file, and writes nothing through it', () => {
    const r = traexRole(base);
    const rendered = render(r);
    const target = join(base, 'target');
    mkdirSync(target);
    const cases: Array<[string, () => void]> = [
      ['.trae', () => symlinkSync(target, join(cwd, '.trae'))],
      ['.trae', () => writeFileSync(join(cwd, '.trae'), 'x')],
      ['.trae/skills', () => (mkdirSync(join(cwd, '.trae')), symlinkSync(target, join(cwd, '.trae', 'skills')))],
      ['.trae/skills', () => (mkdirSync(join(cwd, '.trae')), writeFileSync(join(cwd, '.trae', 'skills'), 'x'))],
    ];
    for (const [where, make] of cases) {
      rmSync(join(cwd, '.trae'), { recursive: true, force: true });
      make();
      expect(placeSkills(cwd, rendered, r, deps())).toEqual({ ok: false, reason: `${join(cwd, where)} is in the way: it is not a directory`, notes: [] });
    }
    expect(readdirSync(target)).toEqual([]);
  });

  it('removes what it placed, and leaves no staging, when it fails part way', () => {
    const r = traexRole(base, { own: { alpha: skillMd('alpha'), beta: skillMd('beta') } });
    const rendered = render(r);
    const inUse = new PackagesInUse();
    mkdirSync(copyOf(rendered, 'beta'), { recursive: true });
    const placed = placeSkills(cwd, rendered, r, deps(undefined, inUse));
    expect(placed).toMatchObject({ ok: false, reason: `${copyOf(rendered, 'beta')} is in the way: it is not one of this gateway's copies` });
    expect(listed()).toEqual([`mt-implementer-beta-${rendered.hash.slice(0, 8)}`]);
    expect(inUse.holdsCopy(copyOf(rendered, 'alpha'))).toBe(false);
  });
});

describe('placeSkills, in a git repository, through a stand-in git', () => {
  beforeEach(() => mkdirSync(join(cwd, '.git')));

  it('adds the exclude lines first, then stages, checks, renames and checks each copy, and reuses one with two calls', () => {
    const r = traexRole(base);
    const rendered = render(r);
    const git = standIn();
    expect(placeSkills(cwd, rendered, r, deps(git.run))).toMatchObject({ ok: true });
    const name = `mt-implementer-tdd-${rendered.hash.slice(0, 8)}`;
    expect(git.calls).toEqual([
      'rev-parse --git-path info/exclude',
      expect.stringMatching(new RegExp(`^check-ignore -q \\.trae/skills/\\.mt-stage-${rendered.hash.slice(0, 8)}-[^/]+/SKILL\\.md$`)),
      `check-ignore -q .trae/skills/${name}/SKILL.md`,
    ]);
    expect(readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')).toBe(`${EXCLUDE_LINES.join('\n')}\n`);
    git.calls.length = 0;
    expect(placeSkills(cwd, rendered, r, deps(git.run))).toMatchObject({ ok: true });
    expect(git.calls).toEqual([
      'rev-parse --git-path info/exclude',
      `--literal-pathspecs ls-files -- .trae/skills/${name}`,
      `check-ignore -q .trae/skills/${name}/SKILL.md`,
    ]);
    expect(readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')).toBe(`${EXCLUDE_LINES.join('\n')}\n`);
  });

  it("appends the lines after a newline to an exclude file that ends without one, and restores one deleted when every copy is reused", () => {
    const r = traexRole(base);
    const rendered = render(r);
    mkdirSync(join(cwd, '.git', 'info'));
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), '*.log');
    placeSkills(cwd, rendered, r, deps(standIn().run));
    expect(readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')).toBe(`*.log\n${EXCLUDE_LINES.join('\n')}\n`);
    writeFileSync(join(cwd, '.git', 'info', 'exclude'), `*.log\n${EXCLUDE_LINES[1]}\n`);
    placeSkills(cwd, rendered, r, deps(standIn().run));
    expect(readFileSync(join(cwd, '.git', 'info', 'exclude'), 'utf8')).toBe(`*.log\n${EXCLUDE_LINES[1]}\n${EXCLUDE_LINES[0]}\n`);
  });

  it('fails, writing nothing, when the exclude file or its info/ is a link, or the exclude file is not a regular file', () => {
    const r = traexRole(base);
    const rendered = render(r);
    const target = join(base, 'target.txt');
    writeFileSync(target, 'mine\n');
    mkdirSync(join(cwd, '.git', 'info'));
    symlinkSync(target, join(cwd, '.git', 'info', 'exclude'));
    expect(placeSkills(cwd, rendered, r, deps(standIn().run))).toEqual({
      ok: false,
      reason: `${join(cwd, '.git', 'info', 'exclude')} is not a regular file, so the gateway does not write to it`,
      notes: [],
    });
    rmSync(join(cwd, '.git', 'info'), { recursive: true });
    mkdirSync(join(cwd, '.git', 'info', 'exclude'), { recursive: true });
    expect(placeSkills(cwd, rendered, r, deps(standIn().run))).toMatchObject({ ok: false, reason: expect.stringMatching(/exclude is not a regular file/) });
    rmSync(join(cwd, '.git', 'info'), { recursive: true });
    const elsewhere = join(base, 'elsewhere-info');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(cwd, '.git', 'info'));
    expect(placeSkills(cwd, rendered, r, deps(standIn().run))).toEqual({
      ok: false,
      reason: `${join(cwd, '.git', 'info')} is not a real directory, so the exclude file is not written through it`,
      notes: [],
    });
    expect(readFileSync(target, 'utf8')).toBe('mine\n');
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(lstatSync(join(cwd, '.trae'), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('fails when git is missing, refuses the repository, or there is no git at all, and places nothing', () => {
    const r = traexRole(base);
    const rendered = render(r);
    const missing = standIn(() => ({ failed: 'spawn git ENOENT' }));
    expect(placeSkills(cwd, rendered, r, deps(missing.run))).toEqual({ ok: false, reason: 'git rev-parse failed: spawn git ENOENT', notes: [] });
    const refused = standIn((args) => (args[0] === 'rev-parse' ? { code: 128, stdout: '', stderr: "fatal: detected dubious ownership in repository\n" } : undefined));
    expect(placeSkills(cwd, rendered, r, deps(refused.run))).toEqual({
      ok: false,
      reason: 'git rev-parse failed (exit 128): fatal: detected dubious ownership in repository',
      notes: [],
    });
    expect(placeSkills(cwd, rendered, r, deps())).toEqual({
      ok: false,
      reason: `${cwd} is in a git repository, and there is no git to keep the copies out of its commits`,
      notes: [],
    });
    expect(lstatSync(join(cwd, '.trae'), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('removes a staging folder and a copy git does not ignore', () => {
    const r = traexRole(base);
    const rendered = render(r);
    const staged = standIn((args) => (args[0] === 'check-ignore' && args[2]?.includes('.mt-stage-') === true ? { code: 1, stdout: '', stderr: '' } : undefined));
    expect(placeSkills(cwd, rendered, r, deps(staged.run))).toMatchObject({ ok: false, reason: expect.stringMatching(/\.mt-stage-[^ ]+ is not ignored by git, so it could be committed/) });
    expect(listed()).toEqual([]);
    const copy = standIn((args) => (args[0] === 'check-ignore' && args[2]?.startsWith('.trae/skills/mt-') === true ? { code: 1, stdout: '', stderr: '' } : undefined));
    expect(placeSkills(cwd, rendered, r, deps(copy.run))).toEqual({
      ok: false,
      reason: `${copyOf(rendered)} is not ignored by git, so it could be committed: a .gitignore rule outranks the exclude file`,
      notes: [],
    });
    expect(listed()).toEqual([]);
  });

  it('treats a reused copy failing its check as a new one that did: released, and removed only if no other run holds it', () => {
    const r = traexRole(base);
    const rendered = render(r);
    const inUse = new PackagesInUse();
    placeSkills(cwd, rendered, r, deps(standIn().run, inUse));
    const copy = copyOf(rendered);
    const unignored = standIn((args) => (args[0] === 'check-ignore' ? { code: 1, stdout: '', stderr: '' } : undefined));
    expect(placeSkills(cwd, rendered, r, deps(unignored.run, inUse))).toMatchObject({ ok: false });
    expect(lstatSync(copy).isDirectory()).toBe(true);
    expect(inUse.holdsCopy(copy)).toBe(true);
    inUse.releaseCopies([copy]);
    expect(placeSkills(cwd, rendered, r, deps(unignored.run, inUse))).toMatchObject({ ok: false });
    expect(listed()).toEqual([]);
  });

  it("fails on a copy-named folder of this gateway's that git tracks, and leaves it", () => {
    const r = traexRole(base);
    const rendered = render(r);
    placeSkills(cwd, rendered, r, deps(standIn().run));
    const copy = copyOf(rendered);
    const trackedGit = standIn((args) => (args.includes('ls-files') ? OK(`.trae/skills/${copy.split('/').at(-1)}/SKILL.md\n`) : undefined));
    expect(placeSkills(cwd, rendered, r, deps(trackedGit.run))).toEqual({ ok: false, reason: `${copy} is in the way: git tracks it`, notes: [] });
    expect(lstatSync(copy).isDirectory()).toBe(true);
  });
});

describe('removeCopies', () => {
  function placed(git?: PlaceGit): { r: Role; rendered: Rendered; copy: string } {
    const r = traexRole(base);
    const rendered = render(r);
    placeSkills(cwd, rendered, r, deps(git));
    return { r, rendered, copy: copyOf(rendered) };
  }

  it("removes this gateway's copy outside git with no git call, and keeps a folder that is not its own", () => {
    const { copy } = placed();
    const git = standIn();
    const foreign = join(skills(), 'mt-implementer-tdd-ffffffff');
    mkdirSync(foreign);
    expect(removeCopies(cwd, [copy, foreign, join(skills(), 'gone-01234567')], { home, git: git.run })).toEqual([
      `kept ${foreign}: it is not one of this gateway's copies`,
    ]);
    expect(git.calls).toEqual([]);
    expect(listed()).toEqual(['mt-implementer-tdd-ffffffff']);
  });

  it('asks git afresh: a directory made a repository since its copies were placed keeps one git tracks', () => {
    const { copy } = placed();
    mkdirSync(join(cwd, '.git'));
    const git = standIn((args) => (args.includes('ls-files') ? OK('tracked\n') : undefined));
    expect(removeCopies(cwd, [copy], { home, git: git.run })).toEqual([`kept ${copy}: git tracks it`]);
    expect(git.calls).toEqual([`--literal-pathspecs ls-files -- .trae/skills/${copy.split('/').at(-1)}`]);
  });

  it('removes one git does not track, and keeps one when ls-files fails or there is no git to ask', () => {
    mkdirSync(join(cwd, '.git'));
    const { copy } = placed(standIn().run);
    const failing = standIn((args) => (args.includes('ls-files') ? { code: 128, stdout: '', stderr: 'fatal: index file corrupt' } : undefined));
    expect(removeCopies(cwd, [copy], { home, git: failing.run })).toEqual([`kept ${copy}: git ls-files failed (exit 128): fatal: index file corrupt`]);
    expect(removeCopies(cwd, [copy], { home, git: undefined })).toEqual([
      `kept ${copy}: it is in a git repository, and there is no git to ask whether it is tracked`,
    ]);
    expect(removeCopies(cwd, [copy], { home, git: standIn().run })).toEqual([]);
    expect(listed()).toEqual([]);
  });

  it('goes through .trae/skills only when it is a real directory', () => {
    const { copy } = placed();
    const moved = join(base, 'moved');
    mkdirSync(moved);
    rmSync(join(cwd, '.trae'), { recursive: true });
    symlinkSync(moved, join(cwd, '.trae'));
    expect(removeCopies(cwd, [copy], { home, git: undefined })).toEqual([`kept ${copy}: ${skills()} is not a real directory`]);
  });
});
```

- [ ] **Step 8.2: Run it and see it fail.**

```bash
npx vitest run tests/place-skills.test.ts
```

Expected: `Tests  19 failed (19)`, each `TypeError: (0 , placeSkills) is not a function`.

- [ ] **Step 8.3: Place and remove.**

In `src/render/native.ts`, replace:

```ts
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { NAME_PATTERN } from '../names.js';
import type { Role } from '../roles.js';
import { bytesecRenderer } from './bytesec.js';
import { traexRenderer } from './traex.js';
```

with:

```ts
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { NAME_PATTERN } from '../names.js';
import { isOwnSkill, skillMdName, withSkillName, type Role } from '../roles.js';
import { bytesecRenderer } from './bytesec.js';
import type { PlaceGit } from './git.js';
import { copyName, traexRenderer } from './traex.js';
```

In `src/render/native.ts`, replace:

```ts
  hash: string;
```

with:

```ts
  hash: string;
  /** Its files, as the directory holds them: what a role's own skills are copied from (traex renderer spec §4). */
  files: readonly PackageFile[];
```

In `src/render/native.ts`, replace:

```ts
  return { dir, hash, ...renderer.launch(role, dir) };
}

/**
 * Write `files` in a new staging directory under `roleDir`, and return it; on
 * a failure part way, remove it and throw.
 */
function stage(roleDir: string, files: readonly PackageFile[]): string {
  const staging = mkdtempSync(join(roleDir, STAGING));
```

with:

```ts
  return { dir, hash, files, ...renderer.launch(role, dir) };
}

/**
 * Write `files` in a new staging directory under `parent`, named `prefix` and
 * a random tail, in their order, and return it; on a failure part way, remove
 * it and throw.
 */
function stage(parent: string, files: readonly PackageFile[], prefix = STAGING): string {
  const staging = mkdtempSync(join(parent, prefix));
```

In `src/render/native.ts`, replace:

```ts
    return this.#copies.has(path);
  }
}

/**
 * Remove a role's packages other than those in `keep` -- the one just rendered,
 * and those of runs still open -- and any staging left by a process that died
```

with:

```ts
    return this.#copies.has(path);
  }
}

// ---------------------------------------------------------------------------
// A role's own skills, in a run's working directory (traex renderer spec §4)

/** A copy's name, and a staging folder's: the only names the gateway may replace or remove, with its marker in them. */
const COPY_NAME = /^mt-.+-[0-9a-f]{8}$/;
const STAGE_NAME = /^\.mt-stage-[0-9a-f]{8}-.+$/;
/** The marker file, whose one line is the home of the gateway whose folder it is. */
const MARKER = '.mt-owner';
/** The local exclude file's lines: every copy and staging folder, in any subdirectory. */
export const EXCLUDE_LINES = [
  '**/.trae/skills/mt-*-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]/',
  '**/.trae/skills/.mt-stage-*/',
] as const;

/** What placing, removing and sweeping copies need, beside the paths. */
export interface CopyDeps {
  /** This gateway's home, as a real path: the one line of each of its folders' markers. */
  home: string;
  /** The git it runs; absent, nothing in a repository is placed, removed or swept. */
  git: PlaceGit | undefined;
  /** The copies in use, shared by the dispatcher's runs and the scheduler's fires. */
  inUse: PackagesInUse;
}

export type Placed = { ok: true; copies: string[]; notes: string[] } | { ok: false; reason: string; notes: string[] };

/**
 * Copy a rendered role's own skills into `cwd`'s `.trae/skills/`, each under
 * its copy's name, and hold each copy in the in-use set as it is placed. A role
 * with no own skills places nothing.
 *
 * Synchronous, its git included. In a git repository, the local exclude file
 * is given its lines first, in every placing; then each copy: one already of
 * its name must be this gateway's and untracked, and is used if it holds the
 * same files and git ignores it; else one is staged, marker first, checked
 * ignored, renamed into place, and checked again. A copy git does not ignore
 * fails the placing. On any failure, the copies placed or reused so far are
 * released, and removed if no other run or fire holds them: a run is never
 * half native.
 */
export function placeSkills(cwd: string, rendered: Rendered, role: Role, deps: CopyDeps): Placed {
  const own = role.skills.filter((s) => isOwnSkill(role, s));
  const notes: string[] = [];
  const placed: string[] = [];
  if (own.length === 0) return { ok: true, copies: [], notes };
  try {
    const repo = gitRootOf(cwd) !== undefined;
    if (repo) keepOutOfCommits(cwd, deps.git);
    const skillsDir = traeSkillsDir(cwd, true);
    if (skillsDir === undefined) throw new Error(`${join(cwd, '.trae', 'skills')} could not be made`);
    for (const skill of own) {
      const name = copyName(role, skill, rendered.hash);
      const path = join(skillsDir, name);
      const rel = `.trae/skills/${name}`;
      const files = copyFiles(rendered, skill.name, name, deps.home);
      const there = lstatSync(path, { throwIfNoEntry: false });
      if (there !== undefined) {
        if (!ownedFolder(path, deps.home)) throw new Error(`${path} is in the way: it is not one of this gateway's copies`);
        if (repo && tracked(deps.git, cwd, rel)) throw new Error(`${path} is in the way: git tracks it`);
        if (holds(path, files)) {
          deps.inUse.holdCopies([path]);
          placed.push(path);
          if (repo && !ignored(deps.git, cwd, `${rel}/SKILL.md`)) throw notIgnored(path);
          continue;
        }
      }
      // New, or changed since it was placed: staged afresh and swapped in, as a package is.
      const staging = stage(skillsDir, files, `.mt-stage-${rendered.hash.slice(0, 8)}-`);
      const aside = `${staging}-old`;
      try {
        if (repo && !ignored(deps.git, cwd, `.trae/skills/${basename(staging)}/SKILL.md`)) throw notIgnored(staging);
        if (there !== undefined) renameSync(path, aside);
        renameSync(staging, path);
      } finally {
        rmSync(staging, { recursive: true, force: true });
        rmSync(aside, { recursive: true, force: true });
      }
      deps.inUse.holdCopies([path]);
      placed.push(path);
      if (repo && !ignored(deps.git, cwd, `${rel}/SKILL.md`)) throw notIgnored(path);
    }
    return { ok: true, copies: placed, notes };
  } catch (err) {
    notes.push(...removeCopies(cwd, deps.inUse.releaseCopies(placed), deps));
    return { ok: false, reason: err instanceof Error ? err.message : String(err), notes };
  }
}

/**
 * Remove each of `paths`, copies or staging folders in `cwd`'s
 * `.trae/skills/`, that is this gateway's and that git does not track; keep
 * any other, with a note. Whether `cwd` is in a repository is asked afresh: an
 * agent may have run `git init` there since its copies were placed. Gives the
 * notes.
 */
export function removeCopies(cwd: string, paths: readonly string[], deps: Pick<CopyDeps, 'home' | 'git'>): string[] {
  if (paths.length === 0) return [];
  const notes: string[] = [];
  const repo = gitRootOf(cwd) !== undefined;
  const skillsDir = traeSkillsDir(cwd, false);
  for (const path of paths) {
    try {
      if (skillsDir === undefined || dirname(path) !== skillsDir) {
        notes.push(`kept ${path}: ${join(cwd, '.trae', 'skills')} is not a real directory`);
        continue;
      }
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
      if (!ownedFolder(path, deps.home)) {
        notes.push(`kept ${path}: it is not one of this gateway's copies`);
        continue;
      }
      if (repo) {
        if (deps.git === undefined) {
          notes.push(`kept ${path}: it is in a git repository, and there is no git to ask whether it is tracked`);
          continue;
        }
        if (tracked(deps.git, cwd, `.trae/skills/${basename(path)}`)) {
          notes.push(`kept ${path}: git tracks it`);
          continue;
        }
      }
      rmSync(path, { recursive: true, force: true });
    } catch (err) {
      notes.push(`kept ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return notes;
}

/** The directory where a `.git`, a directory or a file, is found: in `cwd` or the nearest parent; undefined outside git. */
export function gitRootOf(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * `cwd`'s `.trae/skills`, both it and `.trae` real directories; with `make`,
 * each made (0700) if missing, and a link or a file in the way thrown on;
 * without, undefined when either is missing or not a real directory.
 */
function traeSkillsDir(cwd: string, make: boolean): string | undefined {
  const trae = join(cwd, '.trae');
  for (const dir of [trae, join(trae, 'skills')]) {
    let stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined && make) {
      mkdirSync(dir, { mode: 0o700 });
      stat = lstatSync(dir);
    }
    if (stat?.isDirectory() !== true) {
      if (make) throw new Error(`${dir} is in the way: it is not a directory`);
      return undefined;
    }
  }
  return join(trae, 'skills');
}

/**
 * Whether `path` is this gateway's folder: named like a copy or a staging
 * folder, a real directory, holding a marker that is a regular file, opened
 * without following a link, whose one line is `home`. A link named like a copy
 * is never the gateway's. Whether git tracks it is asked apart.
 */
function ownedFolder(path: string, home: string): boolean {
  const name = basename(path);
  if (!COPY_NAME.test(name) && !STAGE_NAME.test(name)) return false;
  if (!realDir(path)) return false;
  const budget: Budget = { role: '', files: 0, bytes: MAX_PACKAGE_BYTES - 4096 };
  try {
    return readRegular(join(path, MARKER), budget)?.toString('utf8') === `${home}\n`;
  } catch {
    return false;
  }
}

/** A copy's files: the package's for the skill, its SKILL.md renamed to the copy, and the marker first. */
function copyFiles(rendered: Rendered, skill: string, name: string, home: string): PackageFile[] {
  const prefix = `skills/${skill}/`;
  const files = rendered.files.filter((f) => f.path.startsWith(prefix)).map((f) => ({ path: f.path.slice(prefix.length), bytes: f.bytes }));
  const md = files.find((f) => f.path === 'SKILL.md');
  // Parsed again: the startup checks ran on the file as it was then, and the claim read it afresh.
  const text = md === undefined ? undefined : withSkillName(md.bytes.toString('utf8'), name);
  if (md === undefined || text === undefined || skillMdName(text) !== name) {
    throw new Error(`skill ${skill}'s SKILL.md does not parse to its copy's name ${name} once renamed`);
  }
  md.bytes = Buffer.from(text, 'utf8');
  return [{ path: MARKER, bytes: Buffer.from(`${home}\n`, 'utf8') }, ...files];
}

/**
 * Give the repository's local exclude file the lines for copies and staging
 * folders, unless it holds them. Never through a link: an agent may point the
 * file, or its `info/`, at any file of the user's, so `info/` must be a real
 * directory, made only if missing, and the file missing or a regular one,
 * read and appended to without following a link. Anything else fails the
 * placing.
 */
function keepOutOfCommits(cwd: string, git: PlaceGit | undefined): void {
  const found = runGit(git, ['rev-parse', '--git-path', 'info/exclude'], cwd);
  if (found.code !== 0) throw gitRefused('rev-parse', found);
  // Relative in a subdirectory; in a linked worktree, the main repository's shared file.
  const path = resolve(cwd, found.stdout.trim());
  const info = dirname(path);
  if (lstatSync(info, { throwIfNoEntry: false }) === undefined) mkdirSync(info, { mode: 0o755 });
  if (!realDir(info)) throw new Error(`${info} is not a real directory, so the exclude file is not written through it`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) throw new Error(`${path} is not a regular file, so the gateway does not write to it`);
  const bytes = stat === undefined ? Buffer.alloc(0) : readRegular(path, { role: '', files: 0, bytes: 0 });
  if (bytes === undefined) throw new Error(`${path} is not a regular file, so the gateway does not write to it`);
  const text = bytes.toString('utf8');
  const have = new Set(text.split(/\r?\n/));
  const missing = EXCLUDE_LINES.filter((line) => !have.has(line));
  if (missing.length === 0) return;
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
  try {
    writeSync(fd, `${text === '' || text.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`);
  } finally {
    closeSync(fd);
  }
}

/** Whether git ignores `rel`, relative to `cwd`: exit 0 yes, 1 no, anything else a failure. */
function ignored(git: PlaceGit | undefined, cwd: string, rel: string): boolean {
  const r = runGit(git, ['check-ignore', '-q', rel], cwd);
  if (r.code === 0 || r.code === 1) return r.code === 0;
  throw gitRefused('check-ignore', r);
}

/** Whether git tracks any file under `rel`: only an exit 0 with nothing printed is no. */
function tracked(git: PlaceGit | undefined, cwd: string, rel: string): boolean {
  const r = runGit(git, ['--literal-pathspecs', 'ls-files', '--', rel], cwd);
  if (r.code !== 0) throw gitRefused('ls-files', r);
  return r.stdout !== '';
}

function runGit(git: PlaceGit | undefined, args: readonly string[], cwd: string): { code: number; stdout: string; stderr: string } {
  if (git === undefined) throw new Error(`${cwd} is in a git repository, and there is no git to keep the copies out of its commits`);
  const r = git(args, cwd);
  if ('failed' in r) throw new Error(`git ${args.find((a) => !a.startsWith('-')) ?? ''} failed: ${r.failed}`);
  return r;
}

function gitRefused(command: string, r: { code: number; stderr: string }): Error {
  const said = r.stderr.replace(/\s+/g, ' ').trim().slice(0, 300);
  return new Error(`git ${command} failed (exit ${r.code})${said === '' ? '' : `: ${said}`}`);
}

function notIgnored(path: string): Error {
  return new Error(`${path} is not ignored by git, so it could be committed: a .gitignore rule outranks the exclude file`);
}

/**
 * Remove a role's packages other than those in `keep` -- the one just rendered,
 * and those of runs still open -- and any staging left by a process that died
```

- [ ] **Step 8.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/place-skills.test.ts tests/render-native.test.ts tests/render-traex.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  3 passed (3)`, `Tests  58 passed (58)`; the typecheck is clean; unit `Tests  3946 passed (3946)`, nineteen new.

- [ ] **Step 8.5: Commit.**

```bash
git add tests/place-skills.test.ts src/render/native.ts
git commit -m "Copy a rendered role's own skills into a working directory, marked as the gateway's and kept out of git, and remove only those it owns and git does not track"
```

- [ ] **Step 8.6: Check a copy already there is reused, not staged afresh.** With `if (holds(path, files)) {` in `src/render/native.ts` replaced by `if (false) {`, so every placing stages a copy, `npx vitest run tests/place-skills.test.ts` gives `Tests  3 failed | 16 passed (19)`: the reused copy staged afresh (its directory's inode differs), the stand-in's second placing making four calls, not three, and the reused copy failing its check no longer removed. Undo it with `git checkout src/render/native.ts`.

### Task 9: The real git, and shadowing

**Files:**

- Create: `tests/place-real-git.test.ts`
- Modify: `src/render/native.ts`

§4 and §8. Task 8's placing against the real git, through `placeGitRunner` with the tests' isolated environment: the exclude lines added once at the root, in a subdirectory and in a linked worktree, `git status` showing no copy; deleted lines restored when every copy is reused; a `.gitignore` negation failing the placing; a repository's `core.fsmonitor` never run; a tracked copy-named folder of the gateway's failing the placing and kept at removal, and a tracked `mt-kanban` left alone. Those tests pass on Task 8's tree. And `shadowNotes(cwd, role)`, new: a folder, or a `SKILL.md` front matter name, equal to an imported skill's, in `cwd`'s `.trae/skills/` and the git root's.

- [ ] **Step 9.1: Write the failing test.**

Create `tests/place-real-git.test.ts`:

```ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeGitRunner } from '../src/render/git.js';
import { EXCLUDE_LINES, PackagesInUse, placeSkills, removeCopies, renderNative, shadowNotes, type CopyDeps, type Rendered } from '../src/render/native.js';
import { traexRenderer } from '../src/render/traex.js';
import type { Role } from '../src/roles.js';
import { git, gitEnv } from './helpers/git.js';
import { skillMd, traexRole } from './helpers/traex.js';

/**
 * Placing a role's own skills against the real git (traex renderer spec §4,
 * §8): the exclude lines, at the root, in a subdirectory and in a linked
 * worktree, `git status` showing no copy; a `.gitignore` negation failing the
 * placing; a repository's fsmonitor never run; tracked folders left alone;
 * and the shadowing note.
 */

let base: string;
let repo: string;
let home: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-place-git-')));
  repo = join(base, 'repo');
  home = join(base, 'mt');
  mkdirSync(repo);
  mkdirSync(home);
  sh(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  sh(repo, 'add', 'README.md');
  sh(repo, 'commit', '-q', '-m', 'first');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const env = () => gitEnv(join(base, 'user'), { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
const sh = (cwd: string, ...args: string[]): string => git(cwd, env(), ...args);
const deps = (inUse = new PackagesInUse()): CopyDeps => ({ home, git: placeGitRunner(gitEnv(join(base, 'user'))), inUse });
const render = (r: Role): Rendered => renderNative(join(home, 'rendered'), r, traexRenderer, readFileSync(r.roleMdPath ?? ''));
const exclude = () => readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
/** What `git status` shows, untracked files listed one by one. */
const status = (cwd: string) => sh(cwd, 'status', '--porcelain', '--untracked-files=all');
const ours = () => EXCLUDE_LINES.map((l) => `${l}\n`).join('');

describe('placeSkills against the real git', () => {
  it('adds the exclude lines once, at the root, and git status shows no copy', () => {
    const r = traexRole(base);
    const rendered = render(r);
    expect(placeSkills(repo, rendered, r, deps())).toMatchObject({ ok: true });
    expect(placeSkills(repo, rendered, r, deps())).toMatchObject({ ok: true });
    expect(exclude().split('\n').filter((l) => EXCLUDE_LINES.includes(l as never))).toEqual([...EXCLUDE_LINES]);
    expect(exclude().endsWith(ours())).toBe(true);
    expect(readdirSync(join(repo, '.trae', 'skills'))).toEqual([`mt-implementer-tdd-${rendered.hash.slice(0, 8)}`]);
    expect(status(repo)).toBe('');
  });

  it("in a subdirectory, uses the repository's exclude file, which matches copies there", () => {
    const sub = join(repo, 'packages', 'web');
    mkdirSync(sub, { recursive: true });
    const r = traexRole(base);
    expect(placeSkills(sub, render(r), r, deps())).toMatchObject({ ok: true });
    expect(exclude().endsWith(ours())).toBe(true);
    expect(existsSync(join(sub, '.trae', 'skills'))).toBe(true);
    expect(status(repo)).toBe('');
  });

  it("in a linked worktree, uses the main repository's shared exclude file, one line serving every worktree", () => {
    const linked = join(base, 'linked');
    sh(repo, 'worktree', 'add', '-q', '-b', 'side', linked);
    const r = traexRole(base);
    expect(placeSkills(linked, render(r), r, deps())).toMatchObject({ ok: true });
    expect(exclude().endsWith(ours())).toBe(true);
    expect(status(linked)).toBe('');
  });

  it('restores deleted exclude lines when every copy is reused', () => {
    const r = traexRole(base);
    const rendered = render(r);
    placeSkills(repo, rendered, r, deps());
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '# kept\n');
    expect(placeSkills(repo, rendered, r, deps())).toMatchObject({ ok: true });
    expect(exclude()).toBe(`# kept\n${ours()}`);
    expect(status(repo)).toBe('');
  });

  it('fails when a .gitignore negation outranks the exclude file, and leaves nothing, the .gitignore untouched', () => {
    writeFileSync(join(repo, '.gitignore'), '!.trae/skills/*/\n');
    sh(repo, 'add', '.gitignore');
    sh(repo, 'commit', '-q', '-m', 'negate');
    const r = traexRole(base);
    const placed = placeSkills(repo, render(r), r, deps());
    expect(placed).toMatchObject({ ok: false, reason: expect.stringMatching(/\.mt-stage-[^ ]+ is not ignored by git, so it could be committed: a \.gitignore rule outranks the exclude file$/) });
    expect(readdirSync(join(repo, '.trae', 'skills'))).toEqual([]);
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('!.trae/skills/*/\n');
    expect(status(repo)).toBe('');
  });

  it("never runs a repository's core.fsmonitor, which git itself would", () => {
    const ran = join(base, 'ran');
    const script = join(base, 'monitor.sh');
    writeFileSync(script, `#!/bin/sh\ntouch ${ran}\nexit 1\n`, { mode: 0o755 });
    sh(repo, 'config', 'core.fsmonitor', script);
    const r = traexRole(base);
    const rendered = render(r);
    const inUse = new PackagesInUse();
    expect(placeSkills(repo, rendered, r, deps(inUse))).toMatchObject({ ok: true });
    expect(placeSkills(repo, rendered, r, deps(inUse))).toMatchObject({ ok: true });
    const copy = join(repo, '.trae', 'skills', `mt-implementer-tdd-${rendered.hash.slice(0, 8)}`);
    expect(removeCopies(repo, inUse.releaseCopies([copy, copy]), deps())).toEqual([]);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(ran)).toBe(false);
    status(repo);
    expect(existsSync(ran)).toBe(true);
  });

  it("fails on a tracked folder of this gateway's, keeps it at removal, and leaves a tracked mt-kanban alone", () => {
    const r = traexRole(base);
    const rendered = render(r);
    const name = `mt-implementer-tdd-${rendered.hash.slice(0, 8)}`;
    for (const folder of [name, 'mt-kanban']) {
      mkdirSync(join(repo, '.trae', 'skills', folder), { recursive: true });
      writeFileSync(join(repo, '.trae', 'skills', folder, '.mt-owner'), `${home}\n`);
      writeFileSync(join(repo, '.trae', 'skills', folder, 'SKILL.md'), skillMd(folder));
    }
    sh(repo, 'add', '-f', '.trae');
    sh(repo, 'commit', '-q', '-m', 'tracked skills');
    const copy = join(repo, '.trae', 'skills', name);
    expect(placeSkills(repo, rendered, r, deps())).toEqual({ ok: false, reason: `${copy} is in the way: git tracks it`, notes: [] });
    expect(removeCopies(repo, [copy, join(repo, '.trae', 'skills', 'mt-kanban')], deps())).toEqual([
      `kept ${copy}: git tracks it`,
      `kept ${join(repo, '.trae', 'skills', 'mt-kanban')}: it is not one of this gateway's copies`,
    ]);
    expect(readdirSync(join(repo, '.trae', 'skills')).sort()).toEqual([name, 'mt-kanban']);
    expect(status(repo)).toBe('');
  });
});

describe('shadowNotes', () => {
  it("notes a project skill named like an imported one, by folder or by front matter, in the working directory's .trae/skills and the git root's", () => {
    const r = traexRole(base, { imported: ['lark-doc', 'lark-im'] });
    const sub = join(repo, 'web');
    mkdirSync(join(repo, '.trae', 'skills', 'lark-doc'), { recursive: true });
    mkdirSync(join(sub, '.trae', 'skills', 'chat'), { recursive: true });
    writeFileSync(join(sub, '.trae', 'skills', 'chat', 'SKILL.md'), skillMd('lark-im'));
    mkdirSync(join(sub, '.trae', 'skills', 'other'));
    expect(shadowNotes(sub, r)).toEqual([
      `the project's skill ${join(sub, '.trae', 'skills', 'chat')} shadows role implementer's imported skill lark-im, so the run gets the project's`,
      `the project's skill ${join(repo, '.trae', 'skills', 'lark-doc')} shadows role implementer's imported skill lark-doc, so the run gets the project's`,
    ]);
  });

  it('looks only in the working directory outside git, and notes nothing for a role that imports nothing', () => {
    const plain = join(base, 'plain');
    mkdirSync(join(plain, '.trae', 'skills', 'lark-doc'), { recursive: true });
    expect(shadowNotes(plain, traexRole(base, { imported: ['lark-doc'] }))).toEqual([
      `the project's skill ${join(plain, '.trae', 'skills', 'lark-doc')} shadows role implementer's imported skill lark-doc, so the run gets the project's`,
    ]);
    expect(shadowNotes(plain, traexRole(base, { name: 'reviewer' }))).toEqual([]);
  });
});
```

- [ ] **Step 9.2: Run it and see it fail.**

```bash
npx vitest run tests/place-real-git.test.ts
```

Expected: `Tests  2 failed | 7 passed (9)`: the two `shadowNotes` tests, `TypeError: (0 , shadowNotes) is not a function`. The seven against the real git pass already: they check Task 8's placing.

- [ ] **Step 9.3: Say what shadows.**

In `src/render/native.ts`, replace:

```ts
  return notes;
}

/** The directory where a `.git`, a directory or a file, is found: in `cwd` or the nearest parent; undefined outside git. */
export function gitRootOf(cwd: string): string | undefined {
```

with:

```ts
  return notes;
}

/**
 * A note for each of a role's imported skills a project skill shadows: a
 * folder, or a SKILL.md front matter `name:`, equal to an imported skill's
 * name, in `cwd`'s `.trae/skills/` or the git root's. TRAE CLI gives the run
 * the project's, so it is said; it is not a failure.
 */
export function shadowNotes(cwd: string, role: Role): string[] {
  const imported = new Set(role.skills.filter((s) => !isOwnSkill(role, s)).map((s) => s.name));
  if (imported.size === 0) return [];
  const notes: string[] = [];
  try {
    const root = gitRootOf(cwd);
    for (const dir of new Set([cwd, ...(root === undefined ? [] : [root])])) {
      const skillsDir = traeSkillsDir(dir, false);
      if (skillsDir === undefined) continue;
      for (const entry of entries(skillsDir)) {
        const path = join(skillsDir, entry);
        const named = imported.has(entry) ? entry : frontMatterNameAt(path);
        if (named !== undefined && imported.has(named)) {
          notes.push(`the project's skill ${path} shadows role ${role.name}'s imported skill ${named}, so the run gets the project's`);
        }
      }
    }
  } catch {
    // A directory that cannot be read shadows nothing traex could read either.
  }
  return notes;
}

/** The front matter name of the SKILL.md in a real directory, read at most 64 KiB; undefined for any other. */
function frontMatterNameAt(dir: string): string | undefined {
  if (!realDir(dir)) return undefined;
  try {
    const bytes = readRegular(join(dir, 'SKILL.md'), { role: '', files: 0, bytes: MAX_PACKAGE_BYTES - 64 * 1024 });
    return bytes === undefined ? undefined : skillMdName(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** The directory where a `.git`, a directory or a file, is found: in `cwd` or the nearest parent; undefined outside git. */
export function gitRootOf(cwd: string): string | undefined {
```

- [ ] **Step 9.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/place-real-git.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Tests  9 passed (9)`; the typecheck is clean; unit `Tests  3955 passed (3955)`, nine new.

- [ ] **Step 9.5: Commit.**

```bash
git add tests/place-real-git.test.ts src/render/native.ts
git commit -m "Check placing against the real git, and note an imported skill a project skill shadows"
```

- [ ] **Step 9.6: Check the overrides reach every call.** With `execFileSync('git', [...OVERRIDES, '-C', cwd, ...args], {` in `src/render/git.ts` replaced by `execFileSync('git', ['-C', cwd, ...args], {`, so git runs with the repository's own configuration, `npx vitest run tests/place-real-git.test.ts tests/place-git.test.ts` gives `Test Files  2 failed (2)`, `Tests  2 failed | 11 passed (13)`: `core.hooksPath` unset (`expected { code: 1, stdout: '', stderr: '' } to deeply equal { code: +0, …(2) }`), and the fsmonitor script run, `expected true to be false`. Undo it with `git checkout src/render/git.ts`.

### Task 10: The startup sweep

**Files:**

- Create: `tests/sweep-copies.test.ts`
- Modify: `src/render/native.ts`

§4. `sweepCopies(dirs, deps)`: in each directory's `.trae/skills/`, both real directories, every folder of the gateway's that nothing holds, copies and staging folders alike, whatever it names, removed through `removeCopies`; a repository with no runner skipped, with a note; empty directories left.

- [ ] **Step 10.1: Write the failing test.**

Create `tests/sweep-copies.test.ts`:

```ts
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeGitRunner, type PlaceGit } from '../src/render/git.js';
import { PackagesInUse, sweepCopies } from '../src/render/native.js';
import { git, gitEnv } from './helpers/git.js';

/**
 * The startup sweep of the copies runs left in working directories (traex
 * renderer spec §4): every folder of this gateway's no run or fire holds,
 * whatever it names; nothing of anyone else's; a repository only with a git
 * to ask.
 */

let base: string;
let home: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-sweep-')));
  home = join(base, 'mt');
  mkdirSync(home);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** A folder in `cwd`'s .trae/skills, with a marker naming `owner` unless it is null. */
function folder(cwd: string, name: string, owner: string | null = home): string {
  const path = join(cwd, '.trae', 'skills', name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n`);
  if (owner !== null) writeFileSync(join(path, '.mt-owner'), `${owner}\n`);
  return path;
}

const listed = (cwd: string) => readdirSync(join(cwd, '.trae', 'skills')).sort();

function recording(answer?: PlaceGit) {
  const calls: string[] = [];
  const run: PlaceGit = (args, at) => {
    calls.push(`${at}: ${args.join(' ')}`);
    return answer?.(args, at) ?? { code: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

describe('sweepCopies', () => {
  it("removes every folder of this gateway's that nothing holds, copies, staging and a removed role's alike, outside git with no git call", () => {
    const a = join(base, 'a');
    const b = join(base, 'b');
    const held = folder(a, 'mt-implementer-tdd-01234567');
    folder(a, 'mt-gone-role-skill-89abcdef');
    folder(a, '.mt-stage-01234567-x1y2z3');
    folder(a, '.mt-stage-01234567-x1y2z3-old');
    folder(b, 'mt-reviewer-lint-fedcba98');
    const inUse = new PackagesInUse();
    inUse.holdCopies([held]);
    const g = recording();
    expect(sweepCopies([a, b, join(base, 'missing')], { home, git: g.run, inUse })).toEqual([]);
    expect(g.calls).toEqual([]);
    expect(listed(a)).toEqual(['mt-implementer-tdd-01234567']);
    // Empty folders are left: git tracks no empty directory.
    expect(listed(b)).toEqual([]);
  });

  it("leaves a folder not named like one, another home's, one with no marker, and a link", () => {
    const a = join(base, 'a');
    folder(a, 'mt-kanban');
    folder(a, 'mt-implementer-tdd-01234567', '/other/home');
    folder(a, 'mt-implementer-lint-01234567', null);
    const target = folder(join(base, 'elsewhere'), 'mt-x-y-01234567');
    symlinkSync(target, join(a, '.trae', 'skills', 'mt-implementer-docs-01234567'));
    expect(sweepCopies([a], { home, git: undefined, inUse: new PackagesInUse() })).toEqual([]);
    expect(listed(a)).toEqual(['mt-implementer-docs-01234567', 'mt-implementer-lint-01234567', 'mt-implementer-tdd-01234567', 'mt-kanban']);
    expect(readFileSync(join(target, '.mt-owner'), 'utf8')).toBe(`${home}\n`);
  });

  it('goes through .trae and .trae/skills only when they are real directories', () => {
    const a = join(base, 'a');
    const real = folder(join(base, 'elsewhere'), 'mt-x-y-01234567');
    mkdirSync(a);
    symlinkSync(join(base, 'elsewhere', '.trae'), join(a, '.trae'));
    expect(sweepCopies([a], { home, git: undefined, inUse: new PackagesInUse() })).toEqual([]);
    expect(readdirSync(real)).toContain('.mt-owner');
  });

  it('skips a repository with no git to ask, and keeps a folder whose ls-files fails', () => {
    const a = join(base, 'a');
    mkdirSync(join(a, '.git'), { recursive: true });
    const copy = folder(a, 'mt-implementer-tdd-01234567');
    expect(sweepCopies([a], { home, git: undefined, inUse: new PackagesInUse() })).toEqual([
      `left 1 of this gateway's folders in ${join(a, '.trae', 'skills')}: it is in a git repository, and there is no git to ask whether they are tracked`,
    ]);
    const failing = recording(() => ({ failed: 'git did not answer in 10000 ms, and was stopped' }));
    expect(sweepCopies([a], { home, git: failing.run, inUse: new PackagesInUse() })).toEqual([
      `kept ${copy}: git ls-files failed: git did not answer in 10000 ms, and was stopped`,
    ]);
    expect(failing.calls).toEqual([`${a}: --literal-pathspecs ls-files -- .trae/skills/mt-implementer-tdd-01234567`]);
    expect(listed(a)).toEqual(['mt-implementer-tdd-01234567']);
  });

  it('keeps one the real git tracks, and removes one it does not', () => {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    const env = gitEnv(join(base, 'user'), { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' });
    git(repo, env, 'init', '-q');
    const tracked = folder(repo, 'mt-implementer-tdd-01234567');
    git(repo, env, 'add', '.trae');
    git(repo, env, 'commit', '-q', '-m', 'a tracked copy');
    folder(repo, 'mt-implementer-lint-01234567');
    expect(sweepCopies([repo], { home, git: placeGitRunner(gitEnv(join(base, 'user'))), inUse: new PackagesInUse() })).toEqual([
      `kept ${tracked}: git tracks it`,
    ]);
    expect(listed(repo)).toEqual(['mt-implementer-tdd-01234567']);
  });
});
```

- [ ] **Step 10.2: Run it and see it fail.**

```bash
npx vitest run tests/sweep-copies.test.ts
```

Expected: `Tests  5 failed (5)`, each `TypeError: (0 , sweepCopies) is not a function`.

- [ ] **Step 10.3: Sweep.**

In `src/render/native.ts`, replace:

```ts
  return notes;
}

/**
 * A note for each of a role's imported skills a project skill shadows: a
```

with:

```ts
  return notes;
}

/**
 * At startup, after the sweep of old packages: remove every folder of this
 * gateway's in each of `dirs`' `.trae/skills/` that no open run or fire
 * holds, copies and staging folders alike, whatever role or skill its name
 * names, so those of a role since removed go too. In a repository, only with
 * a git to ask whether each is tracked. Empty `.trae/skills/` and `.trae/`
 * directories are left. Gives the notes.
 */
export function sweepCopies(dirs: Iterable<string>, deps: CopyDeps): string[] {
  const notes: string[] = [];
  for (const cwd of new Set(dirs)) {
    try {
      const skillsDir = traeSkillsDir(cwd, false);
      if (skillsDir === undefined) continue;
      const left = entries(skillsDir)
        .map((entry) => join(skillsDir, entry))
        .filter((path) => !deps.inUse.holdsCopy(path) && ownedFolder(path, deps.home));
      if (left.length === 0) continue;
      if (deps.git === undefined && gitRootOf(cwd) !== undefined) {
        notes.push(`left ${left.length} of this gateway's folders in ${skillsDir}: it is in a git repository, and there is no git to ask whether they are tracked`);
        continue;
      }
      notes.push(...removeCopies(cwd, left, deps));
    } catch (err) {
      notes.push(`sweeping ${join(cwd, '.trae', 'skills')} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return notes;
}

/**
 * A note for each of a role's imported skills a project skill shadows: a
```

- [ ] **Step 10.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/sweep-copies.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Tests  5 passed (5)`; the typecheck is clean; unit `Tests  3960 passed (3960)`, five new.

- [ ] **Step 10.5: Commit.**

```bash
git add tests/sweep-copies.test.ts src/render/native.ts
git commit -m "Remove at startup the copies of roles' skills that runs left in working directories"
```

---

## Phase 5: wiring

Tasks 11 and 12. The dispatcher's runs and the scheduler's fires place a rendered traex role's own skills, give its session its fields, release and remove the copies when they are over, and sweep them at startup; `src/index.ts` builds the git runner and the home once and gives them both. Phase 5 ends green.

---

### Task 11: The dispatcher

**Files:**

- Create: `tests/kanban-dispatch-traex.test.ts`
- Modify: `tests/helpers/dispatch.ts`, `src/kanban/dispatcher.ts`, `src/index.ts`

§4 to §6. The dispatcher's deps `cwdOf`, `workspaceDirs`, `home` and `placeGit`. `#render(claimed, handle)`, after the package and its sweep, `#place`: for a renderer with `workspaceSkills`, the shadowing notes for a run with a working directory, then, for a role with own skills, `placeSkills`, its copies recorded on the handle; a failure, no working directory or no home, noted, returns undefined, so the run is recorded `native: false` and its brief carries the role. `#run`'s `finally` releases the copies and removes the free ones, on every path out of a run. `OpenRun.session` and `sessionFor`. The boot sweeps the copies after the packages, in the configured workspaces and the recorded task directories. `src/index.ts` builds `realHome(home)` and `placeGitRunner(buildEnv(process.env))` once, gives the dispatcher its four deps, and the registry `sessionFor`. The harness gives every dispatcher `cwdOf` and `workspaceDirs`, and takes `home`, `placeGit` and `supervisedRoles`.

- [ ] **Step 11.1: Write the failing test.**

In `tests/helpers/dispatch.ts`, replace:

```ts
import type { Workdirs } from '../../src/kanban/worktree.js';
```

with:

```ts
import type { Workdirs } from '../../src/kanban/worktree.js';
import type { PlaceGit } from '../../src/render/git.js';
```

In `tests/helpers/dispatch.ts`, replace:

```ts
  dirs?: Readonly<Record<string, string>>;
```

with:

```ts
  dirs?: Readonly<Record<string, string>>;
  /** The gateway's home, marking the copies of a role's own skills; absent, none is placed. */
  home?: string;
  /** The git placing runs; absent, no copy is placed in a repository. */
  placeGit?: PlaceGit;
  /** Whether a role whose agent asks before acting may be given work, as the gateway's board allows; absent, not. */
  supervisedRoles?: boolean;
```

In `tests/helpers/dispatch.ts`, replace:

```ts
    ...(opts.isolated === undefined ? {} : { isolated: opts.isolated }),
```

with:

```ts
    ...(opts.isolated === undefined ? {} : { isolated: opts.isolated }),
    ...(opts.supervisedRoles === undefined ? {} : { supervisedRoles: opts.supervisedRoles }),
```

In `tests/helpers/dispatch.ts`, replace:

```ts
    argsFor: (sessionId) => dispatcher?.argsFor(sessionId),
```

with:

```ts
    argsFor: (sessionId) => dispatcher?.argsFor(sessionId),
    sessionFor: (sessionId) => dispatcher?.sessionFor(sessionId),
```

In `tests/helpers/dispatch.ts`, replace:

```ts
    ...(opts.workdirs === undefined ? {} : { workdirs: opts.workdirs }),
```

with:

```ts
    ...(opts.workdirs === undefined ? {} : { workdirs: opts.workdirs }),
    // The session's directory, as the registry's workspaces give it.
    cwdOf: (id) => workspaces.get(id) ?? worktreeOf(t.db, id)?.rootPath,
    workspaceDirs: workspaces,
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.placeGit === undefined ? {} : { placeGit: opts.placeGit }),
```

Create `tests/kanban-dispatch-traex.test.ts`:

```ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRun, runsOf } from '../src/db/kanban-read.js';
import { registerWorktree } from '../src/db/workspaces.js';
import { PackagesInUse } from '../src/render/native.js';
import type { Role } from '../src/roles.js';
import { completes, dispatchHarness, holds, role, until, type DispatchHarness, type HarnessOptions } from './helpers/dispatch.js';
import { skillMd, traexRole } from './helpers/traex.js';

/**
 * A traex role's board runs (traex renderer spec §4 to §6): its session's
 * system prompt and skills, its own skills copied into the run's working
 * directory while it runs, and the prompt with its role whenever they cannot be.
 */

const open: DispatchHarness[] = [];
let base: string;
let web: string;
let mt: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-dispatch-traex-')));
  web = join(base, 'web');
  mt = join(base, 'mt');
  mkdirSync(web);
  mkdirSync(mt);
});
afterEach(() => {
  while (open.length > 0) open.pop()?.close();
  rmSync(base, { recursive: true, force: true });
});

/** A board whose roles are rendered under the home, marked as its, `web` a real directory; with `withHome` false, no home. */
function harness(roles: readonly Role[], extra: HarnessOptions = {}, withHome = true): DispatchHarness {
  const h = dispatchHarness({
    roles,
    renderRoot: join(mt, 'rendered'),
    dirs: { web },
    // A traex agent asks before acting, as the gateway's board allows.
    supervisedRoles: true,
    ...(withHome ? { home: mt } : {}),
    ...extra,
  });
  open.push(h);
  return h;
}

/** The copies' in-use set, saying each release. */
class Watched extends PackagesInUse {
  readonly released: string[][] = [];
  override releaseCopies(paths: readonly string[]): string[] {
    this.released.push([...paths]);
    return super.releaseCopies(paths);
  }
}

const skillsIn = (dir: string) => (existsSync(join(dir, '.trae', 'skills')) ? readdirSync(join(dir, '.trae', 'skills')).sort() : []);
const promptOf = (h: DispatchHarness, i = 0) => h.driver('implementer').runtimes[i]?.prompts[0]?.text ?? '';

describe('Dispatcher: a traex role', () => {
  it("starts with its session's fields and a prompt without its role, its copy in the working directory until the run is over", async () => {
    const h = harness([traexRole(base, { imported: ['lark-doc'] })]);
    const task = h.create({ title: 'Write the parser', workspace: 'web' });
    const held = holds(h.driver('implementer'));
    h.dispatcher.pass();
    await until(() => held.started, 'the run to start');

    const [run] = runsOf(h.t.db, task.taskId);
    const hash = (getRun(h.t.db, run?.runId ?? '')?.agentConfig as { packageHash?: string } | null)?.packageHash ?? '';
    const copy = `mt-implementer-tdd-${hash.slice(0, 8)}`;
    const start = h.driver('implementer').starts[0];
    expect(start?.session).toEqual({ systemPrompt: 'You change code in this repository.\n', skills: [copy, 'lark-doc'] });
    expect(start?.args).toBeUndefined();
    expect(start?.cwd).toBe(web);
    expect(getRun(h.t.db, run?.runId ?? '')?.agentConfig).toMatchObject({ native: true, packageHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(promptOf(h)).not.toContain('# Your role');
    expect(promptOf(h)).not.toContain('# Skills');
    expect(skillsIn(web)).toEqual([copy]);
    expect(readFileSync(join(web, '.trae', 'skills', copy, 'SKILL.md'), 'utf8')).toContain(`name: ${copy}\n`);
    expect(h.notes).toContain(`kanban: run ${run?.runId} runs role implementer as a native traex agent`);

    held.end('completed', async () => {
      await h.service.complete(task.taskId, { kind: 'run', runId: run?.runId ?? '' }, { summary: 'done' });
    });
    await h.dispatcher.idle();
    expect(skillsIn(web)).toEqual([]);
  });

  it('falls back to the prompt, noted, with native: false and nothing placed, when its copies cannot be placed', async () => {
    writeFileSync(join(web, '.trae'), 'in the way');
    const h = harness([traexRole(base)]);
    const task = h.create({ workspace: 'web' });
    completes(h, h.driver('implementer'));
    h.dispatcher.pass();
    await h.dispatcher.idle();
    const [run] = runsOf(h.t.db, task.taskId);
    expect(run?.outcome).toBe('completed');
    expect(run?.agentConfig).toMatchObject({ native: false });
    expect(h.driver('implementer').starts[0]?.session).toBeUndefined();
    expect(promptOf(h)).toContain('# Your role\n\nYou change code in this repository.');
    expect(h.notes).toContain(
      `kanban: run ${run?.runId}: copying role implementer's own skills into its working directory failed, so its role.md and skills go in the prompt: ` +
        `${join(web, '.trae')} is in the way: it is not a directory`,
    );
    expect(readFileSync(join(web, '.trae'), 'utf8')).toBe('in the way');
    expect(readdirSync(join(mt, 'rendered', 'implementer'))).toHaveLength(1);
  });

  it('falls back to the prompt with no home to mark copies with, and renders a role with no own skills all the same', async () => {
    const h = harness([traexRole(base), traexRole(base, { name: 'reviewer', own: {} })], {}, false);
    const a = h.create({ workspace: 'web' });
    const b = h.create({ workspace: 'web', assignee: 'reviewer' });
    completes(h, h.driver('implementer'));
    completes(h, h.driver('reviewer'));
    h.dispatcher.pass();
    await h.dispatcher.idle();
    expect(runsOf(h.t.db, a.taskId)[0]?.agentConfig).toMatchObject({ native: false });
    expect(h.notes.some((n) => n.endsWith("so its role.md and skills go in the prompt: this gateway places no copies"))).toBe(true);
    expect(runsOf(h.t.db, b.taskId)[0]?.agentConfig).toMatchObject({ native: true });
    expect(h.driver('reviewer').starts[0]?.session).toEqual({ systemPrompt: 'You change code in this repository.\n', skills: [] });
    expect(skillsIn(web)).toEqual([]);
  });

  it('leaves no copy when the run fails between placing and its session', async () => {
    const h = harness([traexRole(base)]);
    const task = h.create({ workspace: 'web' });
    h.registry.create = () => {
      throw new Error('no session today');
    };
    h.dispatcher.pass();
    await h.dispatcher.idle();
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'failed', error: 'the run could not start: no session today' });
    expect(skillsIn(web)).toEqual([]);
  });

  it('keeps a copy another open run holds at a close, and removes it at the last', async () => {
    const packages = new Watched();
    // Two workspaces of one directory, as a workspace runs one task at a time.
    const h = harness([traexRole(base)], { settings: { maxRunning: 4 }, packages, dirs: { web, api: web } });
    const a = h.create({ title: 'a', workspace: 'web' });
    const b = h.create({ title: 'b', workspace: 'api' });
    const first = holds(h.driver('implementer'));
    const second = holds(h.driver('implementer'));
    h.dispatcher.pass();
    await until(() => first.started && second.started, 'both runs to start');
    expect(skillsIn(web)).toHaveLength(1);
    const runA = runsOf(h.t.db, a.taskId)[0]?.runId ?? '';
    const runB = runsOf(h.t.db, b.taskId)[0]?.runId ?? '';
    first.end('completed', async () => {
      await h.service.complete(a.taskId, { kind: 'run', runId: runA }, { summary: 'a' });
    });
    await until(() => packages.released.length === 1, 'the first run to release its copy');
    expect(skillsIn(web)).toHaveLength(1);
    second.end('completed', async () => {
      await h.service.complete(b.taskId, { kind: 'run', runId: runB }, { summary: 'b' });
    });
    await h.dispatcher.idle();
    expect(skillsIn(web)).toEqual([]);
  });

  it("notes an imported skill a project skill shadows, and places no bytesec role's own skills", async () => {
    mkdirSync(join(web, '.trae', 'skills', 'lark-doc'), { recursive: true });
    const dir = join(base, 'roles', 'writer');
    mkdirSync(join(dir, 'skills', 'style'), { recursive: true });
    writeFileSync(join(dir, 'role.md'), 'You write.\n');
    writeFileSync(join(dir, 'skills', 'style', 'SKILL.md'), skillMd('style'));
    const writer = role('writer', {
      dir,
      roleMdPath: join(dir, 'role.md'),
      skills: [{ name: 'style', description: 'd', dir: join(dir, 'skills', 'style'), path: join(dir, 'skills', 'style', 'SKILL.md') }],
    });
    const h = harness([traexRole(base, { own: {}, imported: ['lark-doc'] }), writer]);
    const t = h.create({ workspace: 'web' });
    h.create({ workspace: 'web', assignee: 'writer' });
    completes(h, h.driver('implementer'));
    completes(h, h.driver('writer'));
    h.dispatcher.pass();
    await h.dispatcher.idle();
    const runId = runsOf(h.t.db, t.taskId)[0]?.runId;
    expect(h.notes).toContain(
      `kanban: run ${runId}: the project's skill ${join(web, '.trae', 'skills', 'lark-doc')} shadows role implementer's imported skill lark-doc, so the run gets the project's`,
    );
    expect(skillsIn(web)).toEqual(['lark-doc']);
  });
});

describe('Dispatcher: the startup sweep of copies', () => {
  function leftover(dir: string, name: string): string {
    const path = join(dir, '.trae', 'skills', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, '.mt-owner'), `${mt}\n`);
    return path;
  }

  it("removes this gateway's copies left in configured workspaces and recorded task directories, and keeps one a fire holds", async () => {
    const own = join(base, 'own', 'k_one');
    mkdirSync(own, { recursive: true });
    const packages = new PackagesInUse();
    const h = harness([traexRole(base)], { packages });
    registerWorktree(h.t.db, { id: 'wt:k_one', kind: 'plain-dir', rootPath: own, repoRoot: web, branch: null }, 1);
    leftover(web, 'mt-gone-skill-01234567');
    leftover(web, '.mt-stage-01234567-abc');
    const held = leftover(web, 'mt-implementer-tdd-89abcdef');
    leftover(own, 'mt-implementer-tdd-01234567');
    packages.holdCopies([held]);
    await h.dispatcher.boot();
    expect(skillsIn(web)).toEqual(['mt-implementer-tdd-89abcdef']);
    expect(skillsIn(own)).toEqual([]);
  });

  it('sweeps nothing with no home', async () => {
    const h = harness([traexRole(base)], {}, false);
    leftover(web, 'mt-gone-skill-01234567');
    await h.dispatcher.boot();
    expect(skillsIn(web)).toEqual(['mt-gone-skill-01234567']);
  });
});
```

- [ ] **Step 11.2: Run it and see it fail.**

```bash
npx vitest run tests/kanban-dispatch-traex.test.ts
```

Expected: `Tests  6 failed | 2 passed (8)`. The harness's registry asks the dispatcher for `sessionFor`, which it does not have yet, so each traex run's start throws and nothing is placed: `Error: gave up waiting for the run to start`, `expected 'failed' to be 'completed'`, `expected { driver: 'acp', …(6) } to match object { native: false }`, `Error: gave up waiting for both runs to start`, the shadowing note missing, and the boot sweeping nothing, `expected [ '.mt-stage-01234567-abc', …(2) ] to deeply equal [ 'mt-implementer-tdd-89abcdef' ]`. The run failing before its session, and the sweep with no home, pass already.

- [ ] **Step 11.3: Place, hold and release a run's copies.**

In `src/index.ts`, replace:

```ts
import { mkdir } from 'node:fs/promises';
```

with:

```ts
import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
```

In `src/index.ts`, replace:

```ts
import { SinkChannel } from './kanban/sink.js';
```

with:

```ts
import { SinkChannel } from './kanban/sink.js';
import { placeGitRunner } from './render/git.js';
```

In `src/index.ts`, replace:

```ts
  return { config, team, gatewayEnv: loaded.file, workflows: startupWorkflows(config, team) };
}

/**
 * The workflow check's lines (workflows spec §4): notes, as a broken workflow does not
```

with:

```ts
  return { config, team, gatewayEnv: loaded.file, workflows: startupWorkflows(config, team) };
}

/** The home as a real path, the one line of each copy's marker; undefined when it cannot be resolved, and then no copy is placed. */
function realHome(home: string): string | undefined {
  try {
    return realpathSync(home);
  } catch {
    return undefined;
  }
}

/**
 * The workflow check's lines (workflows spec §4): notes, as a broken workflow does not
```

In `src/index.ts`, replace:

```ts
    argsFor: (sessionId) => dispatcher?.argsFor(sessionId) ?? scheduler?.argsFor(sessionId),
```

with:

```ts
    argsFor: (sessionId) => dispatcher?.argsFor(sessionId) ?? scheduler?.argsFor(sessionId),
    // A rendered traex run's system prompt and skills (traex renderer spec §5).
    sessionFor: (sessionId) => dispatcher?.sessionFor(sessionId),
```

In `src/index.ts`, replace:

```ts
  const packages = new PackagesInUse();
```

with:

```ts
  const packages = new PackagesInUse();
  // What marks, and finds, the copies of a role's own skills in a working directory (traex renderer spec §4):
  // the home as a real path, and a git run in the environment agents get, never the gateway's own.
  const ownerHome = realHome(home);
  const placeGit = placeGitRunner(buildEnv(process.env));
```

In `src/index.ts`, replace:

```ts
        env: buildEnv(process.env),
      }),
    });
```

with:

```ts
        env: buildEnv(process.env),
      }),
      // Where a rendered traex role's own skills are copied: the session's own directory (traex renderer spec §4).
      cwdOf: (id) => team.workspaces.get(id) ?? worktreeOf(db, id)?.rootPath,
      workspaceDirs: team.workspaces,
      ...(ownerHome === undefined ? {} : { home: ownerHome }),
      placeGit,
    });
```

In `src/kanban/dispatcher.ts`, replace:

```ts
import { isWorktreeId } from '../db/workspaces.js';
import { BYTESEC_DEFAULT_STEPS } from '../render/bytesec.js';
import { nativeFor, PackagesInUse, renderNative, stepsDropped, sweepRole, sweepRoles, type Rendered } from '../render/native.js';
import { roleLimit, type Role } from '../roles.js';
```

with:

```ts
import { isWorktreeId, taskDirectories } from '../db/workspaces.js';
import { BYTESEC_DEFAULT_STEPS } from '../render/bytesec.js';
import type { PlaceGit } from '../render/git.js';
import {
  nativeFor,
  PackagesInUse,
  placeSkills,
  removeCopies,
  renderNative,
  shadowNotes,
  stepsDropped,
  sweepCopies,
  sweepRole,
  sweepRoles,
  type Rendered,
} from '../render/native.js';
import type { LaunchSession, Renderer } from '../render/types.js';
import { isOwnSkill, roleLimit, type Role } from '../roles.js';
```

In `src/kanban/dispatcher.ts`, replace:

```ts
  workdirs?: Workdirs;
```

with:

```ts
  workdirs?: Workdirs;
  /**
   * A run's working directory, by the workspace id it records: a named
   * workspace's real path, else its task's own directory's, the path its
   * session is given. Where a rendered role's own skills are copied (traex
   * renderer spec §4); absent, they are not, and such a role goes in the prompt.
   */
  cwdOf?: (workspaceId: string) => string | undefined;
  /** The configured workspaces, name to real path: with the tasks' own directories, where the startup sweep looks for copies. */
  workspaceDirs?: ReadonlyMap<string, string>;
  /** This gateway's home, as a real path: the one line of each copy's marker. Absent, no copy is placed. */
  home?: string;
  /** The git that placing, removal and the startup sweep run. Absent, no copy is placed in a repository. */
  placeGit?: PlaceGit;
```

In `src/kanban/dispatcher.ts`, replace:

```ts
  sessionId?: string;
```

with:

```ts
  sessionId?: string;
  /** The copies of its role's own skills placed for it, held until the run is over (traex renderer spec §4). */
  copies?: { cwd: string; paths: readonly string[] };
```

In `src/kanban/dispatcher.ts`, replace:

```ts
  args: readonly string[];
```

with:

```ts
  args: readonly string[];
  /** Its session's fields: a rendered traex run's system prompt and skills, else none. */
  session: LaunchSession | undefined;
```

In `src/kanban/dispatcher.ts`, replace:

```ts
    this.#sweepRenders();
```

with:

```ts
    this.#sweepRenders();
    this.#sweepCopies();
```

In `src/kanban/dispatcher.ts`, replace:

```ts
      this.#note(`kanban: sweeping the rendered packages after a restart failed: ${message(err)}`);
    }
  }

  /**
   * A session still bound on the kanban channel at a run that is closed, or at
   * none: its archive failed when the run closed, or the process died in
```

with:

```ts
      this.#note(`kanban: sweeping the rendered packages after a restart failed: ${message(err)}`);
    }
  }

  /**
   * After a restart nothing is open, so no copy of a role's skill is a run's:
   * every folder of this gateway's in a configured workspace's or a recorded
   * task directory's `.trae/skills/` that no cron fire holds is removed (traex
   * renderer spec §4).
   */
  #sweepCopies(): void {
    const home = this.#deps.home;
    if (home === undefined) return;
    try {
      const dirs = [...(this.#deps.workspaceDirs?.values() ?? []), ...taskDirectories(this.#deps.db).map((d) => d.rootPath)];
      for (const line of sweepCopies(dirs, { home, git: this.#deps.placeGit, inUse: this.#packages })) this.#note(`kanban: ${line}`);
    } catch (err) {
      this.#note(`kanban: sweeping the copies of roles' skills after a restart failed: ${message(err)}`);
    }
  }

  /**
   * A session still bound on the kanban channel at a run that is closed, or at
   * none: its archive failed when the run closed, or the process died in
```

In `src/kanban/dispatcher.ts`, replace:

```ts
    return args === undefined || args.length === 0 ? undefined : args;
  }

  /** An open run's actor is never retired to make room (spec §2.4 item 3). */
  pinned(sessionId: string): boolean {
```

with:

```ts
    return args === undefined || args.length === 0 ? undefined : args;
  }

  /** An open rendered traex run's session fields, for the registry to give its agent (traex renderer spec §5). */
  sessionFor(sessionId: string): LaunchSession | undefined {
    return this.#open.get(sessionId)?.session;
  }

  /** An open run's actor is never retired to make room (spec §2.4 item 3). */
  pinned(sessionId: string): boolean {
```

In `src/kanban/dispatcher.ts`, replace:

```ts
      await handle.closing?.catch(() => undefined);
```

with:

```ts
      await handle.closing?.catch(() => undefined);
      // Whatever ended the run, a failure before its session included.
      if (handle.copies !== undefined) this.#dropCopies(handle.copies);
```

In `src/kanban/dispatcher.ts`, replace:

```ts
    const rendered = this.#render(claimed);
```

with:

```ts
    const rendered = this.#render(claimed, handle);
```

In `src/kanban/dispatcher.ts`, replace:

```ts
      args: rendered?.args ?? [],
```

with:

```ts
      args: rendered?.args ?? [],
      session: rendered?.session,
```

In `src/kanban/dispatcher.ts`, replace:

```ts
   * removed, so a role keeps its newest package and those still running.
   */
  #render(claimed: Claimed): Rendered | undefined {
```

with:

```ts
   * removed, so a role keeps its newest package and those still running; and,
   * for a renderer that needs them, the role's own skills are copied into the
   * run's working directory, or it is not rendered.
   */
  #render(claimed: Claimed, handle: RunHandle): Rendered | undefined {
```

In `src/kanban/dispatcher.ts`, replace:

```ts
      this.#note(`kanban: sweeping the old packages of role ${role.name} failed: ${message(err)}`);
    }
    this.#note(`kanban: run ${runId} runs role ${role.name} as a native ${native.renderer.id} agent`);
    return rendered;
  }

  /**
```

with:

```ts
      this.#note(`kanban: sweeping the old packages of role ${role.name} failed: ${message(err)}`);
    }
    if (!this.#place(claimed, role, native.renderer, rendered, handle)) return undefined;
    this.#note(`kanban: run ${runId} runs role ${role.name} as a native ${native.renderer.id} agent`);
    return rendered;
  }

  /**
   * For a renderer whose agent finds skills in the working directory (traex
   * renderer spec §4): note each imported skill a project skill shadows, then
   * copy the role's own skills there, recorded and held on the run's handle
   * before anything else can run. False, noted, when they cannot be: the run
   * then goes with its role in the prompt, never half native.
   */
  #place(claimed: Claimed, role: Role, renderer: Renderer, rendered: Rendered, handle: RunHandle): boolean {
    if (renderer.workspaceSkills !== true) return true;
    const runId = claimed.run.runId;
    const workspace = claimed.run.workspace;
    const cwd = workspace === null ? undefined : this.#deps.cwdOf?.(workspace);
    if (cwd !== undefined) for (const line of shadowNotes(cwd, role)) this.#note(`kanban: run ${runId}: ${line}`);
    if (!role.skills.some((s) => isOwnSkill(role, s))) return true;
    const home = this.#deps.home;
    let reason = cwd === undefined ? 'the run has no working directory to copy them into' : 'this gateway places no copies';
    if (cwd !== undefined && home !== undefined) {
      const placed = placeSkills(cwd, rendered, role, { home, git: this.#deps.placeGit, inUse: this.#packages });
      for (const line of placed.notes) this.#note(`kanban: run ${runId}: ${line}`);
      if (placed.ok) {
        handle.copies = { cwd, paths: placed.copies };
        return true;
      }
      reason = placed.reason;
    }
    this.#note(
      `kanban: run ${runId}: copying role ${role.name}'s own skills into its working directory failed, ` +
        `so its role.md and skills go in the prompt: ${reason}`,
    );
    return false;
  }

  /** Release a run's copies, and remove those no other run or fire holds. */
  #dropCopies(copies: { cwd: string; paths: readonly string[] }): void {
    const home = this.#deps.home;
    if (home === undefined) return;
    try {
      const free = this.#packages.releaseCopies(copies.paths);
      for (const line of removeCopies(copies.cwd, free, { home, git: this.#deps.placeGit })) this.#note(`kanban: ${line}`);
    } catch (err) {
      this.#note(`kanban: removing the copies of a role's skills failed: ${message(err)}`);
    }
  }

  /**
```

- [ ] **Step 11.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/kanban-dispatch-traex.test.ts tests/kanban-dispatch-native.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: `Test Files  2 passed (2)`, `Tests  17 passed (17)`; the typecheck is clean; unit `Tests  3968 passed (3968)`, eight new; e2e `Tests  251 passed (251)`.

- [ ] **Step 11.5: Commit.**

```bash
git add tests/kanban-dispatch-traex.test.ts tests/helpers/dispatch.ts src/kanban/dispatcher.ts src/index.ts
git commit -m "Place a TRAE CLI run's own skills while it runs, give its session its fields, and send its role in the prompt when they cannot be placed"
```

- [ ] **Step 11.6: Check a run's copies go when it is over.** With `if (handle.copies !== undefined) this.#dropCopies(handle.copies);` in `src/kanban/dispatcher.ts` replaced by `void this.#dropCopies;`, so a run's copies are never released, `npx vitest run tests/kanban-dispatch-traex.test.ts` gives `Tests  3 failed | 5 passed (8)`: the copy left after the run, `expected [ 'mt-implementer-tdd-…' ] to deeply equal []`, the same after a failed start, and `Error: gave up waiting for the first run to release its copy`. Undo it with `git checkout src/kanban/dispatcher.ts`.

### Task 12: The scheduler

**Files:**

- Create: `tests/cron-fire-traex.test.ts`
- Modify: `tests/helpers/cron.ts`, `src/cron/scheduler.ts`, `src/index.ts`

§4 to §6, as for the dispatcher. The scheduler's deps `home` and `placeGit`; `Entry.copies` and `Entry.session`; `#render`'s `#place`, the fire's working directory its job's workspace's, a failure releasing `entry.packageDir` and clearing it before it returns undefined; `leave()` releasing the copies; `sessionFor`; the boot's sweep of copies beside `sweepRendersAtBoot`'s, so in cron-only mode too. `src/index.ts` gives it `home` and `placeGit`, and the registry's `sessionFor` asks it after the dispatcher. The test's traex role is marked unsupervised in memory (Task 12's reading above). The fallback test holds the package the fire will render beforehand, as another run would, and checks that hold still stands after the fire leaves: `release` on a count already at zero is silent, so only that shows a second release.

- [ ] **Step 12.1: Write the failing test.**

Create `tests/cron-fire-traex.test.ts`:

```ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PackagesInUse, renderNative } from '../src/render/native.js';
import { traexRenderer } from '../src/render/traex.js';
import type { Role } from '../src/roles.js';
import { answers, cronHarness, holdsTurn, type CronHarness, type CronHarnessOptions } from './helpers/cron.js';
import { traexRole } from './helpers/traex.js';

/**
 * A traex role's cron fires (traex renderer spec §4 to §6): the session's
 * fields, its own skills copied into the job's workspace while it runs and
 * removed when it leaves, the prompt with its role when they cannot be, and
 * the startup sweep in cron-only mode.
 */

const HOUR = 3_600_000;
const open: CronHarness[] = [];
let base: string;
let ws: string;
let mt: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-cron-traex-')));
  ws = join(base, 'ws');
  mt = join(base, 'mt');
  mkdirSync(ws);
  mkdirSync(mt);
});
afterEach(() => {
  while (open.length > 0) open.pop()?.close();
  rmSync(base, { recursive: true, force: true });
});

function harness(r: Role, deps: CronHarnessOptions['deps'] = {}): CronHarness {
  const h = cronHarness({ roles: [r], workspaces: new Map([['default', ws]]), deps: { renderRoot: join(mt, 'rendered'), home: mt, ...deps } });
  open.push(h);
  return h;
}

/**
 * The role worker on traex, marked unsupervised in memory: the cron service
 * takes only an unsupervised role, and an acp role is never one when loaded,
 * so the scheduler's own handling is tested here as the spec gives it.
 */
function worker(): Role {
  const r = traexRole(base, { name: 'worker', imported: ['lark-doc'] });
  return { ...r, agent: { ...r.agent, unsupervised: true } };
}
const skillsIn = () => (existsSync(join(ws, '.trae', 'skills')) ? readdirSync(join(ws, '.trae', 'skills')).sort() : []);
const promptOf = (h: CronHarness) => h.driver.runtimes[0]?.prompts[0]?.text ?? '';

describe('a traex fire', () => {
  it("starts with its session's fields and a prompt without its role, its copy in the workspace until the fire leaves", async () => {
    const packages = new PackagesInUse();
    const h = harness(worker(), { packages });
    h.add();
    const held = holdsTurn(h.driver);
    h.clock.advance(HOUR);
    await h.tick();
    const start = h.driver.starts[0];
    const [copy] = skillsIn();
    expect(copy).toMatch(/^mt-worker-tdd-[0-9a-f]{8}$/);
    expect(start?.session).toEqual({ systemPrompt: 'You change code in this repository.\n', skills: [copy, 'lark-doc'] });
    expect(start?.args).toBeUndefined();
    expect(promptOf(h)).not.toContain('# Your role');
    expect(packages.holdsCopy(join(ws, '.trae', 'skills', copy ?? ''))).toBe(true);
    held.end('completed');
    await h.scheduler.idle();
    expect(skillsIn()).toEqual([]);
    expect(packages.holdsCopy(join(ws, '.trae', 'skills', copy ?? ''))).toBe(false);
  });

  it('goes with its role in the prompt when its copies cannot be placed, noted, its package released once and nothing placed', async () => {
    writeFileSync(join(ws, '.trae'), 'in the way');
    const r = worker();
    // The package the fire will render, held by someone else too: a second release would take that hold away.
    const expected = renderNative(join(mt, 'rendered'), r, traexRenderer, readFileSync(r.roleMdPath ?? '')).dir;
    const packages = new PackagesInUse();
    packages.hold(expected);
    const h = harness(r, { packages });
    h.add();
    answers(h.driver, 'Done.');
    h.clock.advance(HOUR);
    await h.tick();
    await h.scheduler.idle();
    expect(h.driver.starts[0]?.session).toBeUndefined();
    expect(promptOf(h).startsWith('# Your role\n\nYou change code in this repository.')).toBe(true);
    expect(h.notes).toContain(
      `cron: fire 1: copying role worker's own skills into its working directory failed, so its role.md and skills go in the prompt: ${join(ws, '.trae')} is in the way: it is not a directory`,
    );
    expect(readdirSync(join(mt, 'rendered', 'worker'))).toEqual([expected.split('/').at(-1)]);
    // Released once by the fallback, and not again when the fire left: the other hold stands.
    expect(packages.keeping('none').has(expected)).toBe(true);
    packages.release(expected);
    expect(packages.keeping('none').has(expected)).toBe(false);
  });
});

describe('the startup sweep of copies, in cron-only mode', () => {
  function leftover(name: string): void {
    mkdirSync(join(ws, '.trae', 'skills', name), { recursive: true });
    writeFileSync(join(ws, '.trae', 'skills', name, '.mt-owner'), `${mt}\n`);
  }

  it("removes this gateway's copies left in the workspaces when it sweeps the rendered packages, and not otherwise", async () => {
    leftover('mt-worker-tdd-01234567');
    await harness(worker(), { sweepRendersAtBoot: false }).scheduler.boot();
    expect(skillsIn()).toEqual(['mt-worker-tdd-01234567']);
    await harness(worker(), { sweepRendersAtBoot: true }).scheduler.boot();
    expect(skillsIn()).toEqual([]);
  });
});
```

In `tests/helpers/cron.ts`, replace:

```ts
  deps?: Pick<CronSchedulerDeps, 'runner' | 'renderRoot' | 'packages' | 'worker' | 'env' | 'sweepRendersAtBoot' | 'tokens' | 'scriptHome'>;
```

with:

```ts
  deps?: Pick<
    CronSchedulerDeps,
    'runner' | 'renderRoot' | 'packages' | 'worker' | 'env' | 'sweepRendersAtBoot' | 'tokens' | 'scriptHome' | 'home' | 'placeGit'
  >;
```

In `tests/helpers/cron.ts`, replace:

```ts
    argsFor: (sessionId) => scheduler?.argsFor(sessionId),
```

with:

```ts
    argsFor: (sessionId) => scheduler?.argsFor(sessionId),
    sessionFor: (sessionId) => scheduler?.sessionFor(sessionId),
```

- [ ] **Step 12.2: Run it and see it fail.**

```bash
npx vitest run tests/cron-fire-traex.test.ts
```

Expected: `Tests  3 failed (3)`: no copy placed, `TypeError: .toMatch() expects to receive a string, but got undefined`; the fallback's note missing, `expected false to be true`; and the boot sweeping nothing, `expected [ 'mt-worker-tdd-01234567' ] to deeply equal []`.

- [ ] **Step 12.3: Do the same for a fire.**

In `src/cron/scheduler.ts`, replace:

```ts
import type { WorkerAccess } from '../kanban/dispatcher.js';
import { gateEnv, spawnGate, type GateExit, type GateRunner } from '../kanban/gates.js';
import { roleSections } from '../kanban/prompt.js';
import { turnText } from '../kanban/session-log.js';
import { nativeFor, PackagesInUse, renderNative, stepsDropped, sweepRole, sweepRoles, type Rendered } from '../render/native.js';
import type { Role } from '../roles.js';
```

with:

```ts
import { taskDirectories } from '../db/workspaces.js';
import type { WorkerAccess } from '../kanban/dispatcher.js';
import { gateEnv, spawnGate, type GateExit, type GateRunner } from '../kanban/gates.js';
import { roleSections } from '../kanban/prompt.js';
import { turnText } from '../kanban/session-log.js';
import type { PlaceGit } from '../render/git.js';
import {
  nativeFor,
  PackagesInUse,
  placeSkills,
  removeCopies,
  renderNative,
  shadowNotes,
  stepsDropped,
  sweepCopies,
  sweepRole,
  sweepRoles,
  type Rendered,
} from '../render/native.js';
import type { LaunchSession, Renderer } from '../render/types.js';
import { isOwnSkill, type Role } from '../roles.js';
```

In `src/cron/scheduler.ts`, replace:

```ts
  /** Sweep the rendered packages at boot, as the dispatcher's boot does when the board is on (§13). */
  sweepRendersAtBoot?: boolean;
  /** The socket and the shim a fire's agent finds the gateway's mt through (§7.2); a script, the shim alone (§5.1). */
  worker?: WorkerAccess;
  /** The gateway's home, config file and database, which a fire's script is given (§5.1); absent, none are. */
  scriptHome?: ScriptHome;
  /** Mints a fire's token, `MT_CRON_TOKEN`, held while it runs (§7.2); absent, a fire gets none. */
  tokens?: CronTokens;
```

with:

```ts
  /** Sweep the rendered packages, and the copies of roles' skills, at boot, as the dispatcher's boot does when the board is on (§13). */
  sweepRendersAtBoot?: boolean;
  /** The socket and the shim a fire's agent finds the gateway's mt through (§7.2); a script, the shim alone (§5.1). */
  worker?: WorkerAccess;
  /** The gateway's home, config file and database, which a fire's script is given (§5.1); absent, none are. */
  scriptHome?: ScriptHome;
  /** Mints a fire's token, `MT_CRON_TOKEN`, held while it runs (§7.2); absent, a fire gets none. */
  tokens?: CronTokens;
  /** This gateway's home, as a real path: the one line of each copy's marker (traex renderer spec §4). Absent, no copy is placed. */
  home?: string;
  /** The git that placing, removal and the startup sweep run. Absent, no copy is placed in a repository. */
  placeGit?: PlaceGit;
```

In `src/cron/scheduler.ts`, replace:

```ts
  args: readonly string[];
```

with:

```ts
  args: readonly string[];
  /** Its session's fields: a rendered traex fire's system prompt and skills. */
  session?: LaunchSession;
  /** The copies of its role's own skills placed for it, held until it leaves the set (traex renderer spec §4). */
  copies?: { cwd: string; paths: readonly string[] };
```

In `src/cron/scheduler.ts`, replace:

```ts
    return args === undefined || args.length === 0 ? undefined : args;
  }

  /** A running fire's actor is never retired to make room (§5.2). */
  pinned(sessionId: string): boolean {
```

with:

```ts
    return args === undefined || args.length === 0 ? undefined : args;
  }

  /** A fire's session fields: a rendered traex fire's system prompt and skills (traex renderer spec §5). */
  sessionFor(sessionId: string): LaunchSession | undefined {
    return this.#bySession(sessionId)?.session;
  }

  /** A running fire's actor is never retired to make room (§5.2). */
  pinned(sessionId: string): boolean {
```

In `src/cron/scheduler.ts`, replace:

```ts
        this.#note(`cron: sweeping the rendered packages after a restart failed: ${message(err)}`);
      }
    }
  }

  /** Once connected (§4.4): the first tick, then one every TICK_MS. */
```

with:

```ts
        this.#note(`cron: sweeping the rendered packages after a restart failed: ${message(err)}`);
      }
    }
    // And the copies of roles' skills runs and fires left in working directories (traex renderer spec §4).
    const home = this.#deps.home;
    if (this.#deps.sweepRendersAtBoot === true && home !== undefined) {
      try {
        const dirs = [...this.#deps.workspaceDirs.values(), ...taskDirectories(this.#deps.db).map((d) => d.rootPath)];
        for (const line of sweepCopies(dirs, { home, git: this.#deps.placeGit, inUse: this.#packages })) this.#note(`cron: ${line}`);
      } catch (err) {
        this.#note(`cron: sweeping the copies of roles' skills after a restart failed: ${message(err)}`);
      }
    }
  }

  /** Once connected (§4.4): the first tick, then one every TICK_MS. */
```

In `src/cron/scheduler.ts`, replace:

```ts
        if (entry.packageDir !== undefined) this.#packages.release(entry.packageDir);
```

with:

```ts
        if (entry.packageDir !== undefined) this.#packages.release(entry.packageDir);
        if (entry.copies !== undefined) this.#dropCopies(entry.copies);
```

In `src/cron/scheduler.ts`, replace:

```ts
    const rendered = this.#render(entry, role, bytes);
```

with:

```ts
    const rendered = this.#render(entry, role, bytes, job);
    if (rendered?.session !== undefined) entry.session = rendered.session;
```

In `src/cron/scheduler.ts`, replace:

```ts
  #render(entry: Entry, role: Role, bytes: Buffer | undefined): Rendered | undefined {
```

with:

```ts
  #render(entry: Entry, role: Role, bytes: Buffer | undefined, job: JobRow): Rendered | undefined {
```

In `src/cron/scheduler.ts`, replace:

```ts
      this.#note(`cron: sweeping the old packages of role ${role.name} failed: ${message(err)}`);
    }
    return rendered;
  }

  /** The socket, and a PATH that finds the gateway's mt first (§7.2), as a run's. */
```

with:

```ts
      this.#note(`cron: sweeping the old packages of role ${role.name} failed: ${message(err)}`);
    }
    if (!this.#place(entry, role, native.renderer, rendered, job)) {
      // Released here, and cleared, so leave() does not release it a second time (traex renderer spec §6).
      this.#packages.release(rendered.dir);
      delete entry.packageDir;
      return undefined;
    }
    return rendered;
  }

  /**
   * For a renderer whose agent finds skills in the working directory (traex
   * renderer spec §4): note each imported skill a project skill shadows, then
   * copy the role's own skills into the job's workspace, recorded and held on
   * the fire's entry. False, noted, when they cannot be: the fire then goes
   * with its role in the prompt.
   */
  #place(entry: Entry, role: Role, renderer: Renderer, rendered: Rendered, job: JobRow): boolean {
    if (renderer.workspaceSkills !== true) return true;
    const cwd = this.#deps.workspaceDirs.get(job.workspace);
    if (cwd !== undefined) for (const line of shadowNotes(cwd, role)) this.#note(`cron: fire ${entry.fireId}: ${line}`);
    if (!role.skills.some((s) => isOwnSkill(role, s))) return true;
    const home = this.#deps.home;
    let reason = cwd === undefined ? `workspace ${job.workspace} has no directory` : 'this gateway places no copies';
    if (cwd !== undefined && home !== undefined) {
      const placed = placeSkills(cwd, rendered, role, { home, git: this.#deps.placeGit, inUse: this.#packages });
      for (const line of placed.notes) this.#note(`cron: fire ${entry.fireId}: ${line}`);
      if (placed.ok) {
        entry.copies = { cwd, paths: placed.copies };
        return true;
      }
      reason = placed.reason;
    }
    this.#note(
      `cron: fire ${entry.fireId}: copying role ${role.name}'s own skills into its working directory failed, ` +
        `so its role.md and skills go in the prompt: ${reason}`,
    );
    return false;
  }

  /** Release a fire's copies, and remove those no run or other fire holds. */
  #dropCopies(copies: { cwd: string; paths: readonly string[] }): void {
    const home = this.#deps.home;
    if (home === undefined) return;
    try {
      const free = this.#packages.releaseCopies(copies.paths);
      for (const line of removeCopies(copies.cwd, free, { home, git: this.#deps.placeGit })) this.#note(`cron: ${line}`);
    } catch (err) {
      this.#note(`cron: removing the copies of a role's skills failed: ${message(err)}`);
    }
  }

  /** The socket, and a PATH that finds the gateway's mt first (§7.2), as a run's. */
```

In `src/index.ts`, replace:

```ts
    // A rendered traex run's system prompt and skills (traex renderer spec §5).
    sessionFor: (sessionId) => dispatcher?.sessionFor(sessionId),
```

with:

```ts
    // A rendered traex run's, else fire's, system prompt and skills (traex renderer spec §5).
    sessionFor: (sessionId) => dispatcher?.sessionFor(sessionId) ?? scheduler?.sessionFor(sessionId),
```

In `src/index.ts`, replace:

```ts
      // With the board off, its dispatcher's boot does not sweep the rendered packages.
      sweepRendersAtBoot: !config.kanban.enabled,
```

with:

```ts
      // With the board off, its dispatcher's boot does not sweep the rendered packages, or the copies of roles' skills.
      sweepRendersAtBoot: !config.kanban.enabled,
      ...(ownerHome === undefined ? {} : { home: ownerHome }),
      placeGit,
```

- [ ] **Step 12.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/cron-fire-traex.test.ts tests/cron-fire.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
```

Expected: `Test Files  2 passed (2)`, `Tests  20 passed (20)`; the typecheck is clean; unit `Tests  3971 passed (3971)`, three new; e2e `Tests  251 passed (251)`.

- [ ] **Step 12.5: Commit.**

```bash
git add tests/cron-fire-traex.test.ts tests/helpers/cron.ts src/cron/scheduler.ts src/index.ts
git commit -m "Place a TRAE CLI fire's own skills while it runs and give its session its fields, as for a board run, and sweep the copies at startup in cron-only mode"
```

- [ ] **Step 12.6: Check the fallback releases the package once.** With `delete entry.packageDir;` in `src/cron/scheduler.ts` replaced by `void 0;`, so `leave()` releases the package a second time, `npx vitest run tests/cron-fire-traex.test.ts` gives `Tests  1 failed | 2 passed (3)`: the fallback test, `expected false to be true`, the other hold taken away by the second release. Undo it with `git checkout src/cron/scheduler.ts`.

---

## Phase 6: the docs and the checks

Tasks 13 and 14. §9's docs, held to the code by a test, then the full checks and the controller's real check. Phase 6 ends green, and the branch merges.

---

### Task 13: The docs

**Files:**

- Create: `tests/docs-traex.test.ts`
- Modify: `docs/configuration.md`, `README.md`, `docs/kanban-guide.md`

§9. `docs/configuration.md`'s Roles section gains **TRAE CLI roles**: rendering, on by default, `native: false`, the folders an imported skill must be in, the copies, the exclude lines and what they mean for a repository, shadowing, and `agent.maxSteps`; its `agent` bullet and the `agent.native` row are worded for both renderers. The README's renderers gain TRAE CLI's paragraph. The guide's "The board's skill" says a traex run's own skills appear in its working directory while it runs.

- [ ] **Step 13.1: Write the failing test.**

Create `tests/docs-traex.test.ts`:

```ts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXCLUDE_LINES } from '../src/render/native.js';

/**
 * The docs of the TRAE CLI renderer (traex renderer spec §9): the Roles section
 * and the `agent.native` row of docs/configuration.md, the README's renderers,
 * and the guide's word on a run's copies. The exclude lines are the code's own.
 */

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** A section's lines, from its heading up to the next heading of its level or above, outside a code block. */
function section(doc: string, heading: string): string {
  const lines = read(doc).split('\n');
  const at = lines.indexOf(heading);
  if (at === -1) throw new Error(`${doc} has no ${heading}`);
  const level = heading.indexOf(' ');
  let fenced = false;
  for (let i = at + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    else if (!fenced && /^#+ /.test(line) && line.indexOf(' ') <= level) return lines.slice(at, i).join('\n');
  }
  return lines.slice(at).join('\n');
}

describe('docs/configuration.md', () => {
  it('says how a traex role is rendered, the folders an imported skill must be in, the copies and their exclude lines, shadowing and maxSteps', () => {
    const roles = section('docs/configuration.md', '### Roles');
    for (const said of [
      '**TRAE CLI roles.**',
      '`traex`, `traecli`, `trae-cli` or `trae-agent`',
      'on by default',
      '`agent.native: false`',
      '`~/.trae/skills` or `~/.agents/skills`',
      '`.trae/skills/mt-<role>-<skill>-<hash>/`',
      '`.git/info/exclude`',
      'gives its `name:` on more than one line',
      '`.gitignore` is never touched',
      'shadows',
      '`agent.maxSteps`',
      ...EXCLUDE_LINES.map((line) => `\`${line}\``),
    ]) {
      expect(roles, said).toContain(said);
    }
  });

  it("words the agent.native row for both renderers, and no longer as a bytesec package only", () => {
    const row = read('docs/configuration.md')
      .split('\n')
      .find((line) => line.startsWith('| `agent.native` |'));
    expect(row).toBe(
      "| `agent.native` | `true` | `true` or `false` | False sends `role.md` and the skills in the task prompt instead of rendering them for the role's agent: a bytesec agent package, or a TRAE CLI session's system prompt and skills. |",
    );
  });
});

describe('the README and the guide', () => {
  it('names both renderers in the README', () => {
    const text = read('README.md');
    expect(text).toContain('**Native rendering.** A role whose agent is bytesec');
    expect(text).toContain('A role whose agent is TRAE CLI (driver `acp`, command `traex`');
  });

  it("says in the guide that a traex run's own skills appear in its working directory while it runs", () => {
    const guide = section('docs/kanban-guide.md', '## 7. Follow-ups an agent creates');
    expect(guide).toContain('are read from `~/.trae/skills` or `~/.agents/skills`');
    expect(guide).toContain("appear in its working directory as `.trae/skills/mt-<role>-<skill>-<hash>/`\nwhile it runs");
  });

  it('writes no long dash in what it adds', () => {
    for (const doc of ['docs/configuration.md', 'README.md', 'docs/kanban-guide.md']) {
      const lines = read(doc).split('\n').filter((l) => /traex|TRAE CLI|\.trae\/skills/.test(l));
      expect(lines.filter((l) => l.includes('\u2014')), doc).toEqual([]);
    }
  });
});
```

- [ ] **Step 13.2: Run it and see it fail.**

```bash
npx vitest run tests/docs-traex.test.ts
```

Expected: `Tests  4 failed | 1 passed (5)`: `**TRAE CLI roles.**: expected '### Roles\n\nA role is a directory un…' to contain '**TRAE CLI roles.**'`, the `agent.native` row as it is, the README with no TRAE CLI paragraph, and the guide with no word of the folders TRAE CLI reads or of the copies. The long-dash check passes.

- [ ] **Step 13.3: Write the docs.**

In `README.md`, replace:

```md
sessions are not affected.

**Workspaces** are named directories in the config file:
```

with:

```md
sessions are not affected.

A role whose agent is TRAE CLI (driver `acp`, command `traex`, `traecli`, `trae-cli` or
`trae-agent`) and which has a `role.md` or skills is rendered too, with no package for the agent
to load: each board run's session is given `role.md` as its system prompt and exactly the role's
skills, over ACP, and its prompt leaves both out. TRAE CLI finds skills only in the user's folders
and the project, so the role's own skills are copied into the run's working directory, under
`.trae/skills/`, while it runs, kept out of git by the repository's local exclude file; a skill it
imports by name must be in `~/.trae/skills` or `~/.agents/skills`. `agent.native: false` turns it
off. [Roles](docs/configuration.md#roles) has the details.

**Workspaces** are named directories in the config file:
```

In `docs/configuration.md`, replace:

```md
  sends `role.md` and the skills in the task prompt instead of a bytesec agent package) and
  `skills` (skills imported by name from the user's own skill directories).
```

with:

```md
  sends `role.md` and the skills in the task prompt instead of rendering them for the role's
  agent) and `skills` (skills imported by name from the user's own skill directories).
```

In `docs/configuration.md`, replace:

```md
  each role's value, or whose default applies.
```

with:

```md
  each role's value, or whose default applies.
- **TRAE CLI roles.** A role whose agent is TRAE CLI, on the `acp` driver with the command
  `traex`, `traecli`, `trae-cli` or `trae-agent` (by its basename; `ta` and `coco` are not
  claimed), is rendered for it, on by default for one with a `role.md` or skills: each board run's
  session gets `role.md` as its system prompt, and exactly the role's skills, its own and those it
  imports, as its skills; the task prompt then leaves both out. An existing TRAE CLI role is
  rendered this way after an upgrade with no setting; `agent.native: false` keeps it as it was,
  with `role.md` and the skills in the prompt. A skill named in `agent.skills` must be in
  `~/.trae/skills` or `~/.agents/skills`, the folders TRAE CLI reads, as a real directory, not a
  link: one found only elsewhere, `~/.claude/skills` say, passes startup, but the role is not
  rendered, and the startup log and `mt role check` say why. Nor is a role whose environment sets
  `TRAE_HOME` or `HOME`, one with an own skill named with anything but letters, digits, `_` and
  `-`, one with an own skill whose SKILL.md gives its `name:` on more than one line, or one whose
  skill's copy would have a name longer than 64 characters.

  The role's own skills are copied into the run's working directory as
  `.trae/skills/mt-<role>-<skill>-<hash>/`, `<hash>` the first 8 characters of its package's hash,
  each with a `.mt-owner` file naming this gateway's home, and removed when the run is over; any a
  crash left go at the next start. In a git repository they are kept out of commits by two lines
  the gateway adds to the repository's local exclude file, `.git/info/exclude`, which is never
  committed: `**/.trae/skills/mt-*-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]/`
  and `**/.trae/skills/.mt-stage-*/`. `.gitignore` is never touched: one whose rule un-ignores
  the copies makes them fail their check, and the run goes with its role in the prompt. While a
  run's copies are there, a chat session or your own TRAE CLI in that checkout can see them, under
  their `mt-` names. A skill in the repository's own `.trae/skills/` named like one the role
  imports shadows it: TRAE CLI gives the run the repository's, and the log says so.
  `agent.maxSteps` does not apply: TRAE CLI has no step limit, so a TRAE CLI role that sets it is
  refused at startup.
```

In `docs/configuration.md`, replace:

```md
| `agent.native` | `true` | `true` or `false` | False sends `role.md` and the skills in the task prompt instead of a bytesec agent package. |
```

with:

```md
| `agent.native` | `true` | `true` or `false` | False sends `role.md` and the skills in the task prompt instead of rendering them for the role's agent: a bytesec agent package, or a TRAE CLI session's system prompt and skills. |
```

In `docs/kanban-guide.md`, replace:

````md
```

Its board runs and cron fires then get the skill: in its bytesec agent package, or listed in the
prompt when the role is not rendered as one. A role that does not list it gets nothing new from
the gateway. `mt role check` names each role's skills, `mt-kanban (from /Users/you/.agents/skills/mt-kanban)`
among them, and refuses a role that lists it when it is not installed.

A chat session is different: the gateway gives it no role.md and no skills, the `default` role's
````

with:

````md
```

Its board runs and cron fires then get the skill: in its bytesec agent package, in its TRAE CLI
session's skills, or listed in the prompt when the role is not rendered. A role that does not list it gets nothing new from
the gateway. `mt role check` names each role's skills, `mt-kanban (from /Users/you/.agents/skills/mt-kanban)`
among them, and refuses a role that lists it when it is not installed.

A role on TRAE CLI is rendered too (see [Roles](configuration.md#roles)): its imported skills,
`mt-kanban` among them, are read from `~/.trae/skills` or `~/.agents/skills`, and its own skills,
those in its `skills/`, appear in its working directory as `.trae/skills/mt-<role>-<skill>-<hash>/`
while it runs: copies the gateway makes for the run, removes once it is over, and keeps out of the
repository's commits. Leave them be; a chat session in the same checkout may see them while they are there.

A chat session is different: the gateway gives it no role.md and no skills, the `default` role's
````

- [ ] **Step 13.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/docs-traex.test.ts tests/docs-configuration.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
```

Expected: `Test Files  2 passed (2)`, `Tests  15 passed (15)`; the typecheck is clean; unit `Tests  3976 passed (3976)`, five new.

- [ ] **Step 13.5: Commit.**

```bash
git add tests/docs-traex.test.ts docs/configuration.md README.md docs/kanban-guide.md
git commit -m "Say in the docs how a TRAE CLI role is rendered, where its copies go, and what they mean for a repository"
```

### Task 14: The full checks, the real TRAE CLI check, the release note, and the final review

**Files:** none changed.

- [ ] **Step 14.1: Run every check.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
npx tsc --noEmit -p .
npx vitest run --project unit --maxWorkers=4
npx vitest run --project e2e --maxWorkers=2
git status --short
```

Expected: the typecheck is clean; unit `Tests  3976 passed (3976)`, 84 more than the baseline; e2e `Tests  251 passed (251)`, six more; `git status` shows only `?? node_modules`. Check the branch's text too: `git diff 12b71eb | grep '^+' | grep -c "$(printf '\342\200\224')"` (the long dash) and `git diff 12b71eb | grep '^+' | grep -ic 'p''gw'` both print `0`.

- [ ] **Step 14.2: The real TRAE CLI check (for the controller, by hand; not in a throwaway copy, and not by an agent working this plan).**

The spec asks (§8, last bullet) for one real check with TRAE CLI before merging. It runs the real `traex`, which reads the user's login, so it is done by the person or controller who may, on the finished branch, with a scratch home, never `~/.manus-team`, and never the live gateway. It sends nothing to Lark: the board runs are driven from a scratch script, not from chat.

1. In the worktree, on the finished branch: `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH`, and `traex --version` (the spec measured 0.221.0).
2. Make a scratch git repository, `/tmp/traex-check/repo`, with one commit, and a scratch home, `/tmp/traex-check/mt`. In the scratch home, a role `checker` (`roles/checker/config.yaml`: `agent: {driver: acp, command: traex, args: [acp, serve], skills: [<an installed skill of the user's, in ~/.agents/skills or ~/.trae/skills>]}`), its `role.md` asking the agent to begin every answer with a code word, `PELICAN-7`, and one own skill, `roles/checker/skills/check-word/SKILL.md`, whose body gives a second code word, `HERON-3`, to say when asked for the skill. Run `MT_HOME=/tmp/traex-check/mt npx tsx src/mt.ts role check checker`: it shows `native: role checker runs as a traex session, with role.md as its system prompt and only its skills` and the skills line with the copy and the imported folder.
3. Drive one board run with the branch's own code and no gateway: a scratch test, not committed, `tests/zz-traex-real.test.ts`, run alone with `npx vitest run tests/zz-traex-real.test.ts`. It wires a `KanbanService`, a `SessionRegistry` and a `Dispatcher` as `tests/helpers/dispatch.ts` does, but with the real driver for `checker`, `createAcpDriver({ command: 'traex', args: ['acp', 'serve'], env: buildEnv(process.env) })`, the role loaded by `loadRoleDir` with the real `HOME`, the workspace `web` at `/tmp/traex-check/repo`, `renderRoot` and `home` under `/tmp/traex-check/mt`, `placeGit: placeGitRunner(buildEnv(process.env))`, `supervisedRoles: true` and `sessionFor` on the registry. Its task asks the agent to list the skills it has and to say the second code word, and nothing else: the prompt needs no tool, so a permission request means the check has gone wrong, and the turn ending with no report is expected (the run ends a protocol violation). The test prints the agent's answer, and, while the turn runs, `git -C /tmp/traex-check/repo status --porcelain --untracked-files=all` and the folders under `.trae/skills/`.
4. Confirm: the answer begins `PELICAN-7` (it follows `role.md`); the agent lists exactly two skills, the copy `mt-checker-check-word-<hash>` and the imported one, and says `HERON-3`; `git status` shows no `.trae/` entry while the copy is there; after the run the copy is gone.
5. Resume the same session in a new process: a second run of the scratch test that starts the real driver with the first run's provider session id (`providerSessionId`) and the same `session` fields, and asks again for the skills and the code words. Confirm it is still narrowed to the same two skills, and still begins `PELICAN-7`, though the system prompt was not sent again.
6. A role with only `role.md`: remove `skills/` and `agent.skills` from `checker`, run once more, and confirm the agent reports no skills at all and still begins `PELICAN-7`.
7. If any of these fails, stop and report what was seen; nothing is merged. Clean up: delete the scratch test and `/tmp/traex-check` (`git status --short` shows only `?? node_modules`).

- [ ] **Step 14.3: The release note for the merge.**

Put this in the merge's release note (the commit or the announcement that ships it), in these words or close to them:

> **TRAE CLI roles are rendered natively.** A role whose agent is TRAE CLI (driver `acp`, command `traex`, `traecli`, `trae-cli` or `trae-agent`) and which has a `role.md` or skills now has them delivered natively on its board runs: `role.md` as the session's system prompt, and the session's skills narrowed to exactly the role's, its own skills copied into the run's working directory under `.trae/skills/mt-…` while it runs and kept out of git by the repository's local exclude file. This is on by default, with no setting: set `agent.native: false` in a role's `config.yaml` to keep the old delivery, `role.md` and the skills in the task prompt.
>
> **TRAE CLI roles cannot have cron jobs yet.** A cron job needs an unsupervised role, and an `acp` role cannot be marked unsupervised, so the docs cover board runs only.
>
> **A refused render is noted at startup.** A role a renderer handles but refuses, with its reason, now gets a startup note (also shown by `mt role check`), bytesec roles included; such a role's runs get its `role.md` and skills in the prompt, as before.

- [ ] **Step 14.4: What the final review looks at.**

- **The renderer** (`src/render/traex.ts`): the four commands, by basename, on `acp` only, and not `ta` or `coco`; the refusals in §3's order, each with a reason a person can act on; `refuses` reading only the role, `traexSkillDirs` and `plainName` among it, never the disk; no `maxSteps`; `packagedSkills` the own skills only; `launch`'s session in `Role.skills` order, the system prompt the package's `role.md`, absent when empty.
- **Loading** (`src/roles.ts`): the lookup in `~/.trae/skills` then `~/.agents/skills`, links not followed, an earlier entry that is not found refused and named, a folder found passed through `readSkillDir`; `plainName` from the same rewrite and parse placing uses; `isOwnSkill` the only own-skill test.
- **Placing** (`src/render/native.ts`): the order of §4 in a repository, exclude lines first in every placing; the marker first in staging; every ownership test without following a link; `ls-files` with `--literal-pathspecs`, `check-ignore` without; no git call outside a repository; the `.git` search afresh at placing, at each removal and at the sweep; a failure part way leaving nothing of its own and nothing another run holds removed; `.gitignore` never written; the exclude file and its `info/` never written through a link.
- **Git** (`src/render/git.ts`): the overrides on every call, `-C <cwd>`, the agents' environment in `src/index.ts`, `SIGKILL` at 10 s, a refusal never an empty answer.
- **The runs and fires** (`src/kanban/dispatcher.ts`, `src/cron/scheduler.ts`): everything from `#render` to the run's entry in `#open` synchronous; the copies recorded on the handle inside `#render`; their release in `#run`'s `finally` and in `leave()`; a fallback recording `native: false`, and the scheduler's releasing its package once; `sessionFor` answering only for open runs and fires; both boots sweeping the copies after the packages, the scheduler's only when it sweeps the packages.
- **The drivers** (`src/driver/acp/driver.ts`, `src/driver/cli/driver.ts`): skills on all four ways a session is established, the system prompt on a new session only, nothing without `session`; the structured-CLI driver refusing it.
- **The tests**: the mutation checks of Steps 3.6, 5.6, 8.6, 9.6, 11.6 and 12.6 still fail as stated; every test of §8 present, and the real git used where §8 says.
- **The docs**: no long dash, no plan letter, the exclude lines the code's own, and nothing said of a traex cron fire.
