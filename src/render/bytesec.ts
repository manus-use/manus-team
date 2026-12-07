import { basename } from 'node:path';
import { isBytesecSkillName } from '../names.js';
import type { Role } from '../roles.js';
import type { Launch, PackageFile, Renderer, SkillFiles } from './types.js';

/**
 * bytesec's renderer (plan R): a role becomes a bytesec agent package.
 *
 * Verified against bytesec 0.7.4 by a spike, not inferred:
 * - `BYTESEC_LOCAL_APM_PATH=<package dir>` in the agent's environment, with
 *   `bytesec run --agent <name>`, loads the package's agent `agents/<name>.md`.
 *   The package directory is the one holding `apm.json`. Pointed at a directory
 *   of packages instead, bytesec exits 1 and prints nothing, so each run is
 *   pointed at its own role's one package.
 * - The agent file's body becomes the agent's system prompt, in place of the
 *   default agent's identity paragraph; bytesec still adds its provider prompt
 *   and its tool and workspace guidelines around it. Its skills are loaded as
 *   the package's own. An agent from this path wins over a project package of
 *   the same name.
 * - A package's agent may use only the package's own skills: bytesec gives it
 *   the skill permission `{"*": "deny", <its skills>: "allow"}` and shows it
 *   only skills inside the package. The user's and the workspace's skills are
 *   out of its reach, so a role brings a user skill in by naming it in
 *   `agent.skills`, and it is copied into the package. `BYTESEC_NO_GLOBAL_APM`
 *   is not set: it changes what bytesec loads, not what the agent may use.
 * - The agent is found by `--local-apm-path <package dir>` (bytesec's hidden
 *   option, alias `--agent-pkg-dir`), not by the variable alone. Measured on
 *   0.7.4: `run` links the package the variable names into
 *   `~/.agents/packages/<directory name>`, then looks the agent up there,
 *   among every package ever linked. A role rendered twice, its old package
 *   kept for a run still open, is two packages with one agent name, and the
 *   run exits 1: `agent "<role>" matched multiple installed packages`. With
 *   the option, bytesec takes the agent from that package first, whatever else
 *   is installed. `--no-global-apm` is not passed: it would also hide the
 *   user's installed components, and the option alone settles which agent.
 * - `steps: <n>` in the agent file's front matter is the most agent steps one
 *   prompt may take: with `steps: 3`, a run stopped after 3 tool calls with
 *   `"finish": "error"` and "prompt runtime exceeded max steps 3". Without it,
 *   bytesec's default of 50 applies. A role's `agent.maxSteps` is written there.
 */

const COMMAND = 'bytesec';
/** bytesec's own step limit for an agent with no `steps`, as `mt role check` says. */
export const BYTESEC_DEFAULT_STEPS = 50;
/** bytesec's own pattern for an agent package's name. */
const PACKAGE_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** Agent names bytesec keeps for itself: `--agent bytesec-agent` runs its built-in agent, not a package. */
const RESERVED = ['bytesec-agent'];
/** The variable naming the package, and the older name bytesec also reads. */
const APM_PATH = 'BYTESEC_LOCAL_APM_PATH';
const APM_PATH_OLD = 'OPENCODE_LOCAL_APM_PATH';
/** bytesec's option naming the package to take the agent from, its alias, and their camelCase forms, which its parser also takes. */
const PACKAGE_FLAGS = ['--local-apm-path', '--agent-pkg-dir', '--localApmPath', '--agentPkgDir'];

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export const bytesecRenderer: Renderer = {
  id: 'bytesec',
  maxSteps: true,

  /**
   * The structured-CLI driver speaks bytesec's `run --format json` and nothing
   * else, so a role on it whose command is bytesec is a bytesec agent. The
   * basename, not the whole path, so `/opt/bin/bytesec` counts; a wrapper script
   * with another name does not, since it may not pass `--agent` or the
   * environment on.
   */
  handles(role) {
    return role.agent.driver === 'structured-cli' && basename(role.agent.command) === COMMAND;
  },

  refuses(role) {
    if (!PACKAGE_NAME.test(role.name)) return `bytesec cannot name an agent ${JSON.stringify(role.name)}`;
    if (RESERVED.includes(role.name)) return `bytesec keeps the agent name ${role.name} for its own agent`;
    if (role.agent.args.some((a) => a === '--agent' || a.startsWith('--agent='))) {
      return 'its agent.args already choose a bytesec agent with --agent';
    }
    for (const flag of PACKAGE_FLAGS) {
      if (role.agent.args.some((a) => a === flag || a.startsWith(`${flag}=`))) {
        return `its agent.args already choose a bytesec package with ${flag}`;
      }
    }
    for (const key of [APM_PATH, APM_PATH_OLD]) {
      if (role.agent.env[key] !== undefined || role.agent.passEnv.includes(key)) {
        return `its environment already sets ${key}`;
      }
    }
    for (const skill of role.skills) {
      if (!isBytesecSkillName(skill.name)) {
        return (
          `bytesec cannot load its skill ${JSON.stringify(skill.name)}: a bytesec skill name is lowercase ` +
          "letters, digits and single '-', not at either end, and at most 64 characters"
        );
      }
    }
    return undefined;
  },

  files(role: Role, roleMd: Buffer | undefined, skills: readonly SkillFiles[]): PackageFile[] {
    const description = oneLine(role.description ?? '') || `the ${role.name} role`;
    const apm = { name: role.name, description, source: 'default', path: '' };
    // JSON strings are YAML double-quoted scalars, so a description holding a
    // colon or a quote cannot break the front matter.
    const matter = [
      '---',
      // Quoted too, so a role named `true` or `null` is still a string.
      `name: ${JSON.stringify(role.name)}`,
      `description: ${JSON.stringify(description)}`,
      'mode: primary',
      ...(role.agent.maxSteps === undefined ? [] : [`steps: ${role.agent.maxSteps}`]),
      '---',
      '',
    ];
    const files: PackageFile[] = [
      { path: 'apm.json', bytes: Buffer.from(`${JSON.stringify(apm, null, 2)}\n`) },
      // role.md as the claim read it, byte for byte: the run records its hash.
      { path: `agents/${role.name}.md`, bytes: Buffer.concat([Buffer.from(matter.join('\n')), roleMd ?? Buffer.alloc(0)]) },
    ];
    for (const skill of skills) {
      for (const f of skill.files) files.push({ path: `skills/${skill.name}/${f.path}`, bytes: f.bytes });
    }
    return files;
  },

  launch(role: Role, dir: string): Launch {
    // The variable as well: it is what links the package for bytesec to load,
    // and the option sets it too, so the two always agree.
    return { args: ['--local-apm-path', dir, '--agent', role.name], env: { [APM_PATH]: dir } };
  },
};
