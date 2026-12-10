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
import { EXCLUDE_LINES, MAX_PACKAGE_BYTES, PackagesInUse, placeSkills, removeCopies, renderNative, type CopyDeps, type Rendered } from '../src/render/native.js';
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

  it('fails, saying so, on an exclude file too large to read, and adds nothing to it', () => {
    const r = traexRole(base);
    const exclude = join(cwd, '.git', 'info', 'exclude');
    mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
    writeFileSync(exclude, Buffer.alloc(MAX_PACKAGE_BYTES + 1, 0x23));
    expect(placeSkills(cwd, render(r), r, deps(standIn().run))).toEqual({
      ok: false,
      reason: `${exclude} is larger than ${MAX_PACKAGE_BYTES} bytes, so the gateway does not read or add to it`,
      notes: [],
    });
    expect(statSync(exclude).size).toBe(MAX_PACKAGE_BYTES + 1);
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

  it('keeps every folder, noted, and throws nothing when the working directory has become a file', () => {
    const { copy } = placed();
    rmSync(cwd, { recursive: true });
    writeFileSync(cwd, 'no longer a directory');
    const other = join(skills(), 'mt-implementer-lint-01234567');
    const notes = removeCopies(cwd, [copy, other], { home, git: standIn().run });
    expect(notes).toEqual([expect.stringMatching(new RegExp(`^kept ${copy}: ENOTDIR`)), expect.stringMatching(new RegExp(`^kept ${other}: ENOTDIR`))]);
  });
});
