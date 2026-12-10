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

  it('goes on to the next directory when one cannot be read', () => {
    const file = join(base, 'file');
    writeFileSync(file, 'not a directory');
    const a = join(base, 'a');
    folder(a, 'mt-implementer-tdd-01234567');
    const notes = sweepCopies([file, a], { home, git: undefined, inUse: new PackagesInUse() });
    expect(notes).toEqual([expect.stringMatching(new RegExp(`^sweeping ${join(file, '.trae', 'skills')} failed: ENOTDIR`))]);
    expect(listed(a)).toEqual([]);
  });

  it('searches for .git afresh in each directory of one sweep', () => {
    const plain = join(base, 'plain');
    const repo = join(base, 'repo');
    const later = join(base, 'later');
    folder(plain, 'mt-implementer-tdd-01234567');
    folder(repo, 'mt-implementer-tdd-01234567');
    folder(later, 'mt-implementer-tdd-01234567');
    mkdirSync(join(repo, '.git'));
    const g = recording();
    expect(sweepCopies([plain, repo, later], { home, git: g.run, inUse: new PackagesInUse() })).toEqual([]);
    expect(g.calls).toEqual([`${repo}: --literal-pathspecs ls-files -- .trae/skills/mt-implementer-tdd-01234567`]);
    for (const dir of [plain, repo, later]) expect(listed(dir)).toEqual([]);
  });

  it('does not go into a real .trae whose skills is a link', () => {
    const a = join(base, 'a');
    const real = folder(join(base, 'elsewhere'), 'mt-x-y-01234567');
    mkdirSync(join(a, '.trae'), { recursive: true });
    symlinkSync(join(base, 'elsewhere', '.trae', 'skills'), join(a, '.trae', 'skills'));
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
