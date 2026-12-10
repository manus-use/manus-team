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
