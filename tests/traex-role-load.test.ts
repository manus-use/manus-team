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

  it('refuses a skill when its traex folder cannot be read, and the role still loads', () => {
    if (process.getuid?.() === 0) return;
    userSkill('.agents/skills', 'lark-im');
    const blocked = join(base, 'home', '.trae', 'skills');
    mkdirSync(blocked, { recursive: true });
    try {
      // mode 000: traex would look here first, but lstat fails with EACCES.
      require('fs').chmodSync(blocked, 0o000);
      const r = load(`${TRAEX}  skills: [lark-im]\n`);
      expect(r.traexSkillDirs?.get('lark-im')).toEqual({
        kind: 'refused',
        reason: `${blocked}/lark-im cannot be read: EACCES: permission denied, lstat '${blocked}/lark-im'`,
      });
    } finally {
      require('fs').chmodSync(blocked, 0o755);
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
