import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { NAME_PATTERN } from '../names.js';
import { isOwnSkill, skillMdName, withSkillName, type Role } from '../roles.js';
import { codexRenderer } from './codex.js';
import { bytesecRenderer } from './bytesec.js';
import type { PlaceGit } from './git.js';
import { copyName, traexRenderer } from './traex.js';
import type { Launch, PackageFile, Renderer, SkillFiles } from './types.js';

/**
 * Writing a role's native package (plan R), and removing old ones.
 *
 * **Where.** `$MT_HOME/rendered/<role>/<hash>/`, which is itself the package:
 * inside the gateway's home, never in a workspace. A workspace may not contain
 * the home, and inside the home only `workspaces/<name>` may be one (spec §2.3),
 * so an agent's checkout never holds a rendered package, and no package is
 * written into a repository.
 *
 * **Content-addressed.** The hash is of the package's own files, so it covers
 * role.md, every skill file, and whatever the renderer writes around them. Two
 * runs on two versions of a role's files get two directories. One that exists
 * is used once it is checked against what would be written: an agent runs as
 * the same user and could edit it, so one whose files differ, or that has any
 * more or fewer, is staged afresh and swapped in for it.
 *
 * **Atomic.** A package is written in a dot-directory beside it and renamed into
 * place, so a directory with a hash name is always complete. When another
 * render put the same hash in place first, the staging is dropped and that
 * package used: the same hash is the same content.
 *
 * **Only regular files.** A skill's symlinks, FIFOs and sockets are not copied,
 * as `mt role create` copies none; nor is any `.env`, file or directory, nor a
 * bytecode cache (`cached`). Each file is opened without following a link and
 * checked on its descriptor, so the file read is the one checked. A skill directory, or a SKILL.md, that is
 * not a real one fails the render: it may have been replaced since startup.
 * This holds for the skills a role imports by name as for its own, when its
 * renderer reads them into the package (`packagedSkills`).
 *
 * **Bounded.** A package may hold at most MAX_PACKAGE_FILES files and
 * MAX_PACKAGE_BYTES bytes, counted while the skills are walked, so a skill that
 * is a whole checkout fails at the limit instead of being read first.
 *
 * **Private.** Directories are 0700, set even on one that already existed, and
 * files 0600.
 */

/** The renderers, in the order they are asked. */
const RENDERERS: readonly Renderer[] = [bytesecRenderer, traexRenderer, codexRenderer];

/** The most a package may hold: rendering reads it whole at each claim. */
export const MAX_PACKAGE_BYTES = 16 * 1024 * 1024;
export const MAX_PACKAGE_FILES = 2000;

const STAGING = '.stage-';

/**
 * What a tool writes beside a skill's own files, and is never part of it:
 * Python's bytecode cache, and Finder's folder file. Neither copied nor
 * hashed, so a skill script that runs does not make its role a new package;
 * and removed when a package is checked, so one written into a package by a
 * script run from it neither makes each render copy it afresh nor stays. A second
 * package of one role is a second bytesec agent of that name, which a run
 * could be given in place of its own.
 */
function cached(name: string, isDirectory: boolean): boolean {
  return isDirectory ? name === '__pycache__' : name.endsWith('.pyc') || name === '.DS_Store';
}
const READ_CHUNK = 1024 * 1024;

export type Native = { ok: true; renderer: Renderer } | { ok: false; reason: string };

/**
 * Whether a role's runs are rendered, and by which renderer, or why not. Read
 * from the role as loaded: rendering itself can still fail, and then the run's
 * role.md and skills go in its prompt.
 */
export function nativeFor(role: Role): Native {
  if (role.agent.native === false) return { ok: false, reason: 'agent.native is false' };
  if (role.roleMdPath === undefined && role.skills.length === 0) {
    return { ok: false, reason: 'it has no role.md and no skills' };
  }
  const renderer = rendererFor(role);
  if (renderer === undefined) {
    return { ok: false, reason: `no renderer for its agent (${role.agent.driver}, ${basename(role.agent.command)})` };
  }
  const refused = renderer.refuses(role);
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
  return role.agent.maxSteps === undefined ? '' : `, and its agent.maxSteps (${role.agent.maxSteps}) does not apply`;
}

/** The renderer whose agent the role's is, whether or not the role is rendered. */
export function rendererFor(role: Role): Renderer | undefined {
  return RENDERERS.find((r) => r.handles(role));
}

export interface Rendered extends Launch {
  /** The package directory. */
  dir: string;
  /** Its content hash, the directory's name: what a run records (plan R). */
  hash: string;
  /** Its files, as the directory holds them: what a role's own skills are copied from (traex renderer spec §4). */
  files: readonly PackageFile[];
}

/**
 * Render a role's package under `root` from the role.md bytes the claim read,
 * and say how a run uses it. Throws when it cannot: the caller falls back to
 * the task prompt.
 */
export function renderNative(root: string, role: Role, renderer: Renderer, roleMd: Buffer | undefined, scope?: string): Rendered {
  const budget: Budget = { role: role.name, files: 0, bytes: 0 };
  const files = renderer.files(role, roleMd, renderer.packagedSkills(role).map((s) => readSkill(s, budget)));
  checkFiles(role, files);
  const roleDir = privateDir(privateDir(root), role.name);
  const hash = packageHash(files);
  const dir = join(roleDir, hash);
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (existing === undefined) {
    const staging = stage(roleDir, files);
    try {
      renameSync(staging, dir);
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      // A concurrent render of the same content got there first: use its package.
      const code = (err as NodeJS.ErrnoException).code;
      const raced = (code === 'ENOTEMPTY' || code === 'EEXIST') && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
      if (raced !== true) throw err;
    }
  } else if (!existing.isDirectory()) {
    throw new Error(`${dir} is in the way: it is not a directory`);
  } else if (!holds(dir, files)) {
    // Changed since it was written: an agent runs as the same user, and could
    // edit it. A fresh copy is staged and swapped in for it.
    const staging = stage(roleDir, files);
    const aside = `${staging}-old`;
    try {
      renameSync(dir, aside);
      renameSync(staging, dir);
    } finally {
      rmSync(staging, { recursive: true, force: true });
      rmSync(aside, { recursive: true, force: true });
    }
  }
  return { dir, hash, files, ...renderer.launch(role, dir, { files, ...(scope === undefined ? {} : { scope }) }) };
}

/**
 * Write `files` in a new staging directory under `parent`, named `prefix` and
 * a random tail, in their order, and return it; on a failure part way, remove
 * it and throw.
 */
function stage(parent: string, files: readonly PackageFile[], prefix = STAGING): string {
  const staging = mkdtempSync(join(parent, prefix));
  try {
    for (const f of files) {
      const path = join(staging, ...f.path.split('/'));
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, f.bytes, { mode: 0o600, flag: 'wx' });
    }
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  return staging;
}

/** Use the same exclusive writes as the shared renderer. Only expose the
 * copied skills, never the gateway home or the shared package. */
export function stageCodexSkills(root: string, key: string, files: readonly PackageFile[]): string {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid Codex skill directory');
  for (const { path } of files) {
    if (!path.startsWith('.agents/skills/') || path.includes('\\') ||
        path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error('Invalid Codex skill path');
    }
  }
  // This reserved directory is outside per-role sweeps. sweepRoles removes
  // leftovers on boot, before the first task or fire starts.
  const parent = privateDir(privateDir(root), '.codex-sessions');
  const dir = join(parent, key);
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error('Codex skill directory already in use');
  const staging = stage(parent, files);
  try {
    renameSync(staging, dir);
    return dir;
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Whether the package at `dir` holds exactly `files`: the same paths, with
 * the same bytes, as regular files, and no other file, directory or link.
 * Each file is read no further than one byte past what it should hold.
 */
function holds(dir: string, files: readonly PackageFile[]): boolean {
  const want = new Map(files.map((f) => [f.path, f.bytes]));
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }
  const walk = (at: string, prefix: string): boolean => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const path = join(at, entry.name);
      if (cached(entry.name, entry.isDirectory())) {
        // Removed rather than passed over: a cache is not part of the package,
        // and one left in place could be a forged one Python would import in
        // place of its source. Python writes it again from the source.
        rmSync(path, { recursive: true, force: true });
        continue;
      }
      if (entry.isDirectory()) {
        if (!dirs.delete(rel) || !realDir(path) || !walk(path, rel)) return false;
        continue;
      }
      const bytes = want.get(rel);
      if (bytes === undefined || !entry.isFile()) return false;
      want.delete(rel);
      const budget: Budget = { role: '', files: 0, bytes: MAX_PACKAGE_BYTES - bytes.length };
      let got: Buffer | undefined;
      try {
        got = readRegular(path, budget);
      } catch {
        return false;
      }
      if (got === undefined || !got.equals(bytes)) return false;
    }
    return true;
  };
  return walk(dir, '') && want.size === 0 && dirs.size === 0;
}

/**
 * The rendered packages in use (the cron spec, §5.2): an open run's, which the
 * dispatcher holds, and a running cron fire's, which the scheduler holds. Both
 * report to one, so the sweep after either's render keeps every package an
 * agent of the other still runs. Counted, as two runs may run one package.
 */
export class PackagesInUse {
  readonly #held = new Map<string, number>();
  /** The copies of roles' own skills in runs' working directories (traex renderer spec §4), by real path: a key space of their own. */
  readonly #copies = new Map<string, number>();

  hold(dir: string): void {
    this.#held.set(dir, (this.#held.get(dir) ?? 0) + 1);
  }

  release(dir: string): void {
    const left = (this.#held.get(dir) ?? 0) - 1;
    if (left > 0) this.#held.set(dir, left);
    else this.#held.delete(dir);
  }

  /** What a sweep after a render keeps: the package just rendered, and every one in use. */
  keeping(rendered: string): Set<string> {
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
    const inner = innerRepoOf(cwd);
    if (inner !== undefined) throw new Error(`${inner} is a git repository of its own, so the copies would be offered for its commits`);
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
  let repo: boolean;
  let skillsDir: string | undefined;
  let inner: string | undefined;
  try {
    repo = gitRootOf(cwd) !== undefined;
    skillsDir = traeSkillsDir(cwd, false);
    inner = innerRepoOf(cwd);
  } catch (err) {
    // cwd itself could not be read (gone, a file, no access): nothing is removed.
    return paths.map((path) => `kept ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const path of paths) {
    try {
      if (skillsDir === undefined || dirname(path) !== skillsDir) {
        notes.push(`kept ${path}: ${join(cwd, '.trae', 'skills')} is not a real directory`);
        continue;
      }
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
      if (inner !== undefined) {
        notes.push(`kept ${path}: ${inner} is a git repository of its own`);
        continue;
      }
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
        // A plain file is no skill; a link is one TRAE CLI would follow.
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (stat === undefined || !(stat.isDirectory() || stat.isSymbolicLink())) continue;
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
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * `cwd`'s `.trae` or `.trae/skills`, whichever is a real directory holding a
 * `.git` of any kind: a git repository of its own. Copies there would be its
 * files, which the outer repository's checks do not cover, so none is placed
 * or removed there. Undefined when neither is.
 */
function innerRepoOf(cwd: string): string | undefined {
  const trae = join(cwd, '.trae');
  for (const dir of [trae, join(trae, 'skills')]) {
    if (!realDir(dir)) return undefined;
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined) return dir;
  }
  return undefined;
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
  const bytes = stat === undefined ? Buffer.alloc(0) : readExclude(path);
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

/** The exclude file's bytes, read as a package file is, at most MAX_PACKAGE_BYTES. */
function readExclude(path: string): Buffer | undefined {
  const budget: Budget = { role: '', files: 0, bytes: 0 };
  try {
    return readRegular(path, budget);
  } catch (err) {
    if (budget.bytes > MAX_PACKAGE_BYTES) throw new Error(`${path} is larger than ${MAX_PACKAGE_BYTES} bytes, so the gateway does not read or add to it`);
    throw err;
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
 * mid-write. A role's newest package therefore stays until its next render.
 */
export function sweepRole(root: string, roleName: string, keep: ReadonlySet<string>): void {
  if (!NAME_PATTERN.test(roleName) || !realDir(root)) return;
  const roleDir = join(root, roleName);
  for (const entry of entries(roleDir)) {
    const path = join(roleDir, entry);
    if (!keep.has(path)) rmSync(path, { recursive: true, force: true });
  }
}


/**
 * At boot: remove the packages of roles no longer configured, and any staging
 * a process left behind. Nothing is open at boot, so nothing else is in use;
 * each role's other old packages go at its next render.
 */
export function sweepRoles(root: string, roles: ReadonlySet<string>): void {
  if (!realDir(root)) return;
  for (const entry of entries(root)) {
    const path = join(root, entry);
    if (!roles.has(entry)) {
      rmSync(path, { recursive: true, force: true });
      continue;
    }
    for (const inner of entries(path)) {
      if (inner.startsWith(STAGING)) rmSync(join(path, inner), { recursive: true, force: true });
    }
  }
}

/** Whether `dir` is a directory itself, not a symlink to one. */
function realDir(dir: string): boolean {
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** A directory's entries, or none when it is missing. Never follows a symlink. */
function entries(dir: string): string[] {
  return realDir(dir) ? readdirSync(dir).sort() : [];
}

/**
 * `parent/name` as a real directory, made if missing; a symlink or a file is
 * refused. Then 0700, whatever it was: one made before, by hand or by an older
 * build, is made private too.
 */
function privateDir(parent: string, name?: string): string {
  const dir = name === undefined ? parent : join(parent, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  chmodSync(dir, 0o700);
  return dir;
}

/** What a package has taken so far, counted as its skills are walked. */
interface Budget {
  role: string;
  files: number;
  bytes: number;
}

function tooMany(b: Budget): Error {
  return new Error(`role ${b.role}'s package would hold ${b.files} files; at most ${MAX_PACKAGE_FILES} are rendered`);
}

function tooBig(b: Budget): Error {
  return new Error(`role ${b.role}'s package would be ${b.bytes} bytes; at most ${MAX_PACKAGE_BYTES} are rendered`);
}

/**
 * Every regular file under a skill's directory, but any `.env`; the directory
 * must be a real one, and its SKILL.md a regular file. Each file is counted
 * against the budget as it is read, and the walk stops at the first that
 * passes either limit.
 */
function readSkill(skill: Role['skills'][number], budget: Budget): SkillFiles {
  if (!realDir(skill.dir)) throw new Error(`${skill.dir} is not a directory`);
  if (lstatSync(skill.path, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`${skill.path} is not a regular file`);
  }
  const files: PackageFile[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.env' || cached(entry.name, entry.isDirectory())) continue;
      const path = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        // Checked again: it may have been swapped for a symlink since the listing.
        if (realDir(path)) walk(path, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      const bytes = readRegular(path, budget);
      if (bytes !== undefined) files.push({ path: rel, bytes });
    }
  };
  walk(skill.dir, '');
  return { name: skill.name, files };
}

/**
 * A regular file's bytes, counted against the budget, or undefined when it is
 * no longer one: the Dirent said it was, but it may have been swapped since.
 * Opened once without following a link, and checked and read on that
 * descriptor (as roles.ts reads a .env); O_NONBLOCK keeps a FIFO from hanging
 * the open. At most the bytes left in the budget plus one are read, so a file
 * that grows cannot take more.
 */
function readRegular(path: string, budget: Budget): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOENT' || code === 'ENXIO') return undefined;
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    budget.files += 1;
    if (budget.files > MAX_PACKAGE_FILES) throw tooMany(budget);
    const cap = MAX_PACKAGE_BYTES - budget.bytes + 1;
    const chunks: Buffer[] = [];
    let got = 0;
    while (got < cap) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, cap - got));
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      chunks.push(chunk.subarray(0, n));
      got += n;
    }
    budget.bytes += got;
    if (budget.bytes > MAX_PACKAGE_BYTES) throw tooBig(budget);
    return Buffer.concat(chunks, got);
  } finally {
    closeSync(fd);
  }
}

/** The whole package, with what the renderer adds around the skills, against the same limits. */
function checkFiles(role: Role, files: readonly PackageFile[]): void {
  const total: Budget = { role: role.name, files: files.length, bytes: files.reduce((n, f) => n + f.bytes.length, 0) };
  if (total.files > MAX_PACKAGE_FILES) throw tooMany(total);
  if (total.bytes > MAX_PACKAGE_BYTES) throw tooBig(total);
  for (const f of files) {
    const parts = f.path.split('/');
    if (f.path.startsWith('/') || parts.some((p) => p === '' || p === '.' || p === '..')) {
      throw new Error(`a package file may not be at ${JSON.stringify(f.path)}`);
    }
  }
}

/** sha256 of every file's path and bytes, in path order, each length-prefixed so no two packages hash alike. */
export function packageHash(files: readonly PackageFile[]): string {
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${Buffer.byteLength(f.path)}:${f.path}:${f.bytes.length}:`);
    hash.update(f.bytes);
  }
  return hash.digest('hex');
}
