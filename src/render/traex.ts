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
