import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeGitRunner } from '../src/render/git.js';
import { EXCLUDE_LINES, PackagesInUse, placeSkills, removeCopies, renderNative, shadowNotes, sweepCopies, type CopyDeps, type Rendered } from '../src/render/native.js';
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

describe('a git repository of its own at .trae or .trae/skills', () => {
  for (const at of ['.trae', '.trae/skills']) {
    it(`fails the placing when ${at} is one, and places nothing`, () => {
      const inner = join(repo, ...at.split('/'));
      mkdirSync(inner, { recursive: true });
      sh(inner, 'init', '-q', '-b', 'main');
      const r = traexRole(base);
      const before = existsSync(join(repo, '.git', 'info', 'exclude')) ? exclude() : '';
      const placed = placeSkills(repo, render(r), r, deps());
      expect(placed).toEqual({ ok: false, reason: `${inner} is a git repository of its own, so the copies would be offered for its commits`, notes: [] });
      expect(readdirSync(join(repo, '.trae')).sort()).toEqual(at === '.trae' ? ['.git'] : ['skills']);
      if (at !== '.trae') expect(readdirSync(inner)).toEqual(['.git']);
      expect(existsSync(join(repo, '.git', 'info', 'exclude')) ? exclude() : '').toBe(before);
      expect(sh(inner, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    });
  }

  it('keeps a folder already there, at removal and at the startup sweep', () => {
    const inner = join(repo, '.trae', 'skills');
    mkdirSync(inner, { recursive: true });
    sh(inner, 'init', '-q', '-b', 'main');
    const copy = join(inner, 'mt-implementer-tdd-01234567');
    mkdirSync(copy);
    writeFileSync(join(copy, '.mt-owner'), `${home}\n`);
    writeFileSync(join(copy, 'SKILL.md'), skillMd('mt-implementer-tdd-01234567'));
    sh(inner, 'add', '.');
    sh(inner, 'commit', '-q', '-m', 'a skill of its own');
    const kept = `kept ${copy}: ${inner} is a git repository of its own`;
    expect(removeCopies(repo, [copy], deps())).toEqual([kept]);
    expect(sweepCopies([repo], deps())).toEqual([kept]);
    expect(readdirSync(copy).sort()).toEqual(['.mt-owner', 'SKILL.md']);
    expect(sh(inner, 'status', '--porcelain', '--untracked-files=all')).toBe('');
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

  it('takes no plain file for a skill, but does a link, which TRAE CLI would follow', () => {
    const r = traexRole(base, { imported: ['lark-doc', 'lark-im'] });
    const skills = join(repo, '.trae', 'skills');
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, 'lark-doc'), 'a plain file\n');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(skills, 'lark-im'));
    expect(shadowNotes(repo, r)).toEqual([
      `the project's skill ${join(skills, 'lark-im')} shadows role implementer's imported skill lark-im, so the run gets the project's`,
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
