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

  it('renders a traex role with a role.md or skills, and not one that opts out or has neither', () => {
    const r = traexRole(base);
    expect(nativeFor(r)).toEqual({ ok: true, renderer: traexRenderer });
    expect(nativeFor(traexRole(base, { name: 'writer', roleMd: null }))).toEqual({ ok: true, renderer: traexRenderer });
    expect(nativeFor(traexRole(base, { name: 'reader', own: {} }))).toEqual({ ok: true, renderer: traexRenderer });
    expect(nativeFor({ ...r, agent: { ...r.agent, native: false } })).toEqual({ ok: false, reason: 'agent.native is false' });
    expect(nativeFor(traexRole(base, { name: 'bare', roleMd: null, own: {} }))).toEqual({ ok: false, reason: 'it has no role.md and no skills' });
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
