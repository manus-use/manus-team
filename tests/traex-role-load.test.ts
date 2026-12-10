import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  /** A link in the made-up home's ~/.trae/skills, named `name`, to `target`. */
  function traeLink(name: string, target: string): string {
    mkdirSync(join(base, 'home', '.trae', 'skills'), { recursive: true });
    const link = join(base, 'home', '.trae', 'skills', name);
    symlinkSync(target, link);
    return link;
  }

  it('finds an installer-style relative link into ~/.agents/skills, recorded as the ~/.agents folder', () => {
    const real = userSkill('.agents/skills', 'lark-doc');
    traeLink('lark-doc', '../../.agents/skills/lark-doc');
    const r = load(`${TRAEX}  skills: [lark-doc]\n`);
    expect(r.traexSkillDirs?.get('lark-doc')).toEqual({ kind: 'found', dir: real });
  });

  it('finds an absolute link into ~/.agents/skills the same way', () => {
    const real = userSkill('.agents/skills', 'lark-sheets');
    traeLink('lark-sheets', real);
    const r = load(`${TRAEX}  skills: [lark-sheets]\n`);
    expect(r.skills.map((s) => s.dir)).toEqual([real]);
    expect(r.traexSkillDirs?.get('lark-sheets')).toEqual({ kind: 'found', dir: real });
  });

  it('refuses a link to a folder outside ~/.agents/skills, not one directly in it', () => {
    userSkill('.agents/skills', 'lark-base');
    const elsewhere = join(base, 'elsewhere', 'lark-base');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'SKILL.md'), '---\nname: lark-base\ndescription: d\n---\n');
    const link = traeLink('lark-base', elsewhere);
    const r = load(`${TRAEX}  skills: [lark-base]\n`);
    expect(r.traexSkillDirs?.get('lark-base')).toEqual({
      kind: 'refused',
      reason: `${link} is a link to ${elsewhere}, not a folder directly in ${join(base, 'home', '.agents', 'skills')}, and TRAE CLI would follow it and read it`,
    });
  });

  it('refuses a link to a folder inside a skill of ~/.agents/skills, not one of its own', () => {
    const real = userSkill('.agents/skills', 'lark-im');
    const sub = join(real, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'SKILL.md'), '---\nname: lark-im\ndescription: d\n---\n');
    const link = traeLink('lark-im', sub);
    const r = load(`${TRAEX}  skills: [lark-im]\n`);
    expect(r.traexSkillDirs?.get('lark-im')).toEqual({
      kind: 'refused',
      reason: `${link} is a link to ${sub}, not a folder directly in ${join(base, 'home', '.agents', 'skills')}, and TRAE CLI would follow it and read it`,
    });
  });

  it('refuses a broken link', () => {
    userSkill('.agents/skills', 'lark-vc');
    const link = traeLink('lark-vc', join(base, 'nowhere'));
    const r = load(`${TRAEX}  skills: [lark-vc]\n`);
    const got = r.traexSkillDirs?.get('lark-vc');
    expect(got?.kind).toBe('refused');
    expect(got?.kind === 'refused' ? got.reason : '').toMatch(new RegExp(`^${link} is a link whose target cannot be resolved, and TRAE CLI would try to follow it: ENOENT`));
  });

  it("refuses a link to the skill's own folder in ~/.agents/skills when its SKILL.md names another skill", () => {
    userSkill('.config/bytesec/skills', 'lark-task');
    const target = userSkill('.agents/skills', 'lark-task', 'other-task');
    const link = traeLink('lark-task', '../../.agents/skills/lark-task');
    const r = load(`${TRAEX}  skills: [lark-task]\n`);
    expect(r.traexSkillDirs?.get('lark-task')).toEqual({
      kind: 'refused',
      reason:
        `${link} is a link to ${target}, which is refused: TRAE CLI would read ${target}, which is refused: ` +
        `${join(target, 'SKILL.md')}: its name "other-task" does not match its directory "lark-task"`,
    });
  });

  it('refuses a link to a folder of another name in ~/.agents/skills, whatever its SKILL.md says', () => {
    userSkill('.config/bytesec/skills', 'foo');
    const bar = userSkill('.agents/skills', 'bar', 'foo');
    const link = traeLink('foo', '../../.agents/skills/bar');
    const r = load(`${TRAEX}  skills: [foo]\n`);
    expect(r.traexSkillDirs?.get('foo')).toEqual({
      kind: 'refused',
      reason: `${link} is a link to ${bar}, not to ${join(base, 'home', '.agents', 'skills', 'foo')}, and TRAE CLI would follow it and read it`,
    });
  });

  it('refuses a link to a regular file in ~/.agents/skills', () => {
    userSkill('.config/bytesec/skills', 'lark-mail');
    const agents = join(base, 'home', '.agents', 'skills');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'lark-mail'), 'a file\n');
    const link = traeLink('lark-mail', '../../.agents/skills/lark-mail');
    const r = load(`${TRAEX}  skills: [lark-mail]\n`);
    expect(r.traexSkillDirs?.get('lark-mail')).toEqual({
      kind: 'refused',
      reason: `${link} is a link to ${join(agents, 'lark-mail')}, which is not a real directory`,
    });
  });

  it('finds a chain of links that ends at the skill folder in ~/.agents/skills', () => {
    const real = userSkill('.agents/skills', 'lark-okr');
    const hop = join(base, 'hop');
    symlinkSync(real, hop);
    traeLink('lark-okr', hop);
    const r = load(`${TRAEX}  skills: [lark-okr]\n`);
    expect(r.traexSkillDirs?.get('lark-okr')).toEqual({ kind: 'found', dir: real });
  });

  it('finds the skill through a ~/.agents/skills that is itself a link', () => {
    const elsewhere = join(base, 'store');
    mkdirSync(join(elsewhere, 'lark-wiki'), { recursive: true });
    writeFileSync(join(elsewhere, 'lark-wiki', 'SKILL.md'), '---\nname: lark-wiki\ndescription: d\n---\n');
    mkdirSync(join(base, 'home', '.agents'), { recursive: true });
    const agents = join(base, 'home', '.agents', 'skills');
    symlinkSync(elsewhere, agents);
    userSkill('.config/bytesec/skills', 'lark-wiki');
    traeLink('lark-wiki', '../../.agents/skills/lark-wiki');
    const r = load(`${TRAEX}  skills: [lark-wiki]\n`);
    expect(r.traexSkillDirs?.get('lark-wiki')).toEqual({ kind: 'found', dir: join(agents, 'lark-wiki') });
  });

  it('refuses a link loop, and the role still loads', () => {
    userSkill('.config/bytesec/skills', 'lark-loop');
    const skills = join(base, 'home', '.trae', 'skills');
    mkdirSync(skills, { recursive: true });
    symlinkSync(join(skills, 'other'), join(skills, 'lark-loop'));
    symlinkSync(join(skills, 'lark-loop'), join(skills, 'other'));
    const r = load(`${TRAEX}  skills: [lark-loop]\n`);
    const got = r.traexSkillDirs?.get('lark-loop');
    expect(got?.kind).toBe('refused');
    expect(got?.kind === 'refused' ? got.reason : '').toMatch(/is a link whose target cannot be resolved, and TRAE CLI would try to follow it: ELOOP/);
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

  it.skipIf(process.getuid?.() === 0)('refuses a skill when its traex folder cannot be read, and the role still loads', () => {
    userSkill('.config/bytesec/skills', 'lark-im');
    const blocked = join(base, 'home', '.trae', 'skills');
    mkdirSync(blocked, { recursive: true });
    try {
      // mode 000: traex would look here first, but lstat fails with EACCES.
      chmodSync(blocked, 0o000);
      const r = load(`${TRAEX}  skills: [lark-im]\n`);
      const result = r.traexSkillDirs?.get('lark-im');
      expect(result?.kind).toBe('refused');
      if (result?.kind === 'refused') {
        expect(result.reason).toMatch(/cannot be read: EACCES/);
      }
    } finally {
      chmodSync(blocked, 0o755);
    }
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
