import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  type AgentConfig,
  ConfigError,
  type Env,
  type LoadOptions,
  agentArgs,
  bool,
  checkCommand,
  codexSettings,
  driverOf,
  passEnvValues,
  positiveInt,
  reject,
  requireSupervisionMatch,
  section,
  str,
  strings,
  subsection,
  withUnsetRecorded,
} from './config.js';
import type { KnownDriver } from './driver/registry.js';
import { parseEnvFile, readPrivateEnvFile } from './dotenv.js';
import { isBytesecSkillName, isReservedRoleName, nameProblem } from './names.js';

/**
 * Roles: who does a kind of work, and how it is run (spec §2.1–§2.2, §2.5).
 *
 * A role is a directory under `$MT_HOME/roles/`: `config.yaml` naming its coding
 * agent, an optional `role.md` of standing instructions, optional `skills/`, and
 * an optional `.env` for its own secrets. Everything wrong with one is found
 * here, at startup.
 */

export interface Skill {
  name: string;
  description: string;
  /** The skill's directory, `skills/<name>/`: its SKILL.md and anything beside it. */
  dir: string;
  /** Its SKILL.md. */
  path: string;
  /**
   * For a role's own skill: whether its SKILL.md's front matter `name:` is one
   * plain line, which a copy's own name can replace (traex renderer spec §3,
   * §4). Not read for an imported skill, which is never copied.
   */
  plainName?: boolean;
}

/**
 * Where TRAE CLI would read one of a role's imported skills from, as looked up
 * when the role was loaded (traex renderer spec §3): the skill's folder, none,
 * or why the folder it would read is refused.
 */
export type TraexSkillDir = { kind: 'found'; dir: string } | { kind: 'none' } | { kind: 'refused'; reason: string };

export interface Role {
  name: string;
  /** A role directory, or the gateway's `agent:` block standing in for `default`. */
  source: 'directory' | 'agent-block';
  dir: string | undefined;
  description: string | undefined;
  /** A workspace name the role always works in, or undefined (spec §2.3). */
  workspace: string | undefined;
  agent: AgentConfig;
  /** The path of `role.md` if the role has one; its contents are read at each claim. */
  roleMdPath: string | undefined;
  /** Its own `skills/`, then those it imports by name from the user's (`agent.skills`), in that order. */
  skills: readonly Skill[];
  /** Every value this role's agent is given from a secret source, except names in maskExempt, for masking (spec §10.1). */
  secretValues: readonly string[];
  /**
   * Each skill it imports by name, looked up where TRAE CLI reads a user's
   * skills (`traexUserSkillDirs`) when the role was loaded, so a renderer
   * reads no file at a run (traex renderer spec §3). Absent for a role that
   * imports none.
   */
  traexSkillDirs?: ReadonlyMap<string, TraexSkillDir>;
  /**
   * Its config.yaml's `max_running`: open agent runs as this role at once (spec
   * §6.3). Absent, `kanban.max_running_per_role` applies, if set; `roleLimit`
   * says which.
   */
  maxRunning?: number;
  /** Only for human-initiated chat turns. Omitted means read. */
  kanbanPermission?: 'read' | 'dispatch';
}

/**
 * Whether a skill is the role's own, from its `skills/`, rather than one it
 * imports by name from the user's folders (`agent.skills`): its directory's
 * parent is the role's `skills/` (traex renderer spec §3). A role with no
 * directory, the `agent:` block's, has none of its own.
 */
export function isOwnSkill(role: Pick<Role, 'dir'>, skill: Pick<Skill, 'dir'>): boolean {
  return role.dir !== undefined && dirname(skill.dir) === join(role.dir, 'skills');
}

/** A role's limit in effect, and where it comes from: its own config.yaml, or the gateway's default. */
export interface RoleLimit {
  limit: number;
  from: 'role' | 'default';
}

/**
 * The open agent runs a role may have at once (spec §6.3): its own `max_running`,
 * else `kanban.max_running_per_role`, else none -- undefined, when only the
 * gateway's and the boards' limits hold.
 */
export function roleLimit(role: Pick<Role, 'maxRunning'>, perRole: number | undefined): RoleLimit | undefined {
  if (role.maxRunning !== undefined) return { limit: role.maxRunning, from: 'role' };
  return perRole === undefined ? undefined : { limit: perRole, from: 'default' };
}

/**
 * The most `agent.maxSteps` may be. A ceiling well above any turn's real need,
 * so a typo of an extra digit or two is caught, not run for hours.
 */
export const MAX_STEPS = 1000;

/** Drivers that can enforce a role's tool policy. None yet (spec §2.2). */
const TOOL_POLICY_DRIVERS: readonly KnownDriver[] = [];

const HINTS = {
  secret: "Put it in the role's .env instead.",
  env: "Put the values in the role's .env, or name them in agent.passEnv.",
};

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export interface Discovered {
  names: string[];
  notes: string[];
}

/**
 * The role directories under `rolesDir`.
 *
 * Dot-entries are ignored, so the directory can be under version control.
 * Anything else that is not a valid role -- a file, a badly named directory --
 * is reported once and ignored. A directory named like a driver is an error.
 *
 * Symlinks are not followed: a symlinked role directory is reported as not a
 * directory, and a symlinked `role.md` or `.env` is refused. That is stricter
 * than the spec requires, deliberately -- a role is meant to be self-contained,
 * and a link is how it quietly stops being.
 */
export function discoverRoles(rolesDir: string): Discovered {
  let entries;
  try {
    entries = readdirSync(rolesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { names: [], notes: [] };
    throw new ConfigError(`cannot read ${rolesDir}: ${(err as Error).message}`);
  }

  const names: string[] = [];
  const notes: string[] = [];
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const where = join(rolesDir, entry.name);
    if (!entry.isDirectory()) {
      notes.push(`ignoring ${where}: not a directory, so not a role`);
      continue;
    }
    if (isReservedRoleName(entry.name)) {
      throw new ConfigError(`${where}: role name ${JSON.stringify(entry.name)} is reserved: it is a driver id`);
    }
    const problem = nameProblem('role', entry.name);
    if (problem !== undefined) {
      notes.push(`ignoring ${where}: ${problem}`);
      continue;
    }
    names.push(entry.name);
  }
  return { names, notes };
}

// ---------------------------------------------------------------------------
// One role
// ---------------------------------------------------------------------------

export function loadRoleDir(
  name: string,
  dir: string,
  env: Env,
  workspaceNames: ReadonlySet<string>,
  opts: LoadOptions = {},
): { role: Role; notes: string[] } {
  const configPath = join(dir, 'config.yaml');
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new ConfigError(`role ${name}: cannot read ${configPath}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    throw new ConfigError(`${configPath} is not valid YAML: ${(err as Error).message}`);
  }
  const root = section(configPath, '', parsed ?? {});
  const agentRaw = subsection(configPath, root, 'agent');
  reject(configPath, '', root, ['description', 'workspace', 'max_running', 'tools', 'agent', 'kanban'], HINTS);
  const kanban = subsection(configPath, root, 'kanban');
  reject(configPath, 'kanban', kanban, ['permission'], HINTS);
  const permission = kanban['permission'];
  if (permission !== undefined && permission !== 'read' && permission !== 'dispatch') {
    throw new ConfigError(`${configPath}: kanban.permission must be read or dispatch`);
  }
  reject(
    configPath,
    'agent',
    agentRaw,
    ['driver', 'command', 'args', 'codexMode', 'unsupervised', 'passEnv', 'readOnlyTools', 'maskExempt', 'native', 'skills', 'maxSteps'],
    HINTS,
  );
  if (root['agent'] === undefined || root['agent'] === null) {
    throw new ConfigError(`${configPath}: agent is required`);
  }

  const workspace = str(configPath, 'workspace', root['workspace']);
  if (workspace !== undefined && !workspaceNames.has(workspace)) {
    throw new ConfigError(
      `${configPath}: workspace ${JSON.stringify(workspace)} is not configured (known: ${[...workspaceNames].join(', ')})`,
    );
  }

  const driver = driverOf(str(configPath, 'agent.driver', agentRaw['driver']) ?? 'acp');
  if (root['tools'] !== undefined && root['tools'] !== null && !TOOL_POLICY_DRIVERS.includes(driver)) {
    // Silently accepting it would leave a role believed to be restricted that is not.
    throw new ConfigError(
      `${configPath}: role ${name} declares a tools policy, but its agent's driver (${driver}) ` +
        'cannot enforce one. Remove tools, or use an agent that can enforce it.',
    );
  }
  const command = str(configPath, 'agent.command', agentRaw['command']);
  if (command === undefined) throw new ConfigError(`${configPath}: agent.command is required`);
  checkCommand(command);
  const args = agentArgs(configPath, agentRaw['args']);
  const unsupervised = bool(configPath, 'agent.unsupervised', agentRaw['unsupervised']) ?? false;
  requireSupervisionMatch(driver, unsupervised);

  const passEnv = strings(configPath, 'agent.passEnv', agentRaw['passEnv']);
  // The MT_/LARK_ refusal still applies to every name: passEnvValues checks it first.
  const lookup = opts.unsetPassEnv === undefined ? env : withUnsetRecorded(name, env, passEnv, opts.unsetPassEnv);
  const fromGateway = passEnvValues(lookup, passEnv, `${configPath}: agent.passEnv`);
  const fromFile = readRoleEnv(dir);
  for (const key of Object.keys(fromFile)) {
    if (passEnv.includes(key)) {
      throw new ConfigError(`role ${name}: ${key} is set in .env and named in agent.passEnv; keep one`);
    }
  }

  const extra = { ...fromGateway, ...fromFile };
  const codex = codexSettings(
    { driver, command, args, unsupervised, env: extra },
    str(configPath, 'agent.codexMode', agentRaw['codexMode']),
  );
  const { skills: own, notes } = readSkills(dir);
  const imported = importSkills(name, configPath, strings(configPath, 'agent.skills', agentRaw['skills']), own, env);
  const skills = [...own, ...imported];
  const traexSkillDirs = imported.length === 0 ? undefined : traexSkillDirsOf(imported, env);
  const maskExempt = strings(configPath, 'agent.maskExempt', agentRaw['maskExempt']);
  const native = bool(configPath, 'agent.native', agentRaw['native']);
  const maxSteps = positiveInt(configPath, 'agent.maxSteps', agentRaw['maxSteps']);
  if (maxSteps !== undefined && maxSteps > MAX_STEPS) {
    throw new ConfigError(`${configPath}: agent.maxSteps must be at most ${MAX_STEPS}, got ${maxSteps}`);
  }
  const maxRunning = positiveInt(configPath, 'max_running', root['max_running']);
  return {
    role: {
      name,
      source: 'directory',
      dir,
      description: str(configPath, 'description', root['description']),
      workspace,
      agent: {
        driver,
        command,
        args,
        env: extra,
        ...codex,
        unsupervised,
        passEnv,
        readOnlyTools: strings(configPath, 'agent.readOnlyTools', agentRaw['readOnlyTools']),
        maskExempt,
        ...(native === undefined ? {} : { native }),
        ...(maxSteps === undefined ? {} : { maxSteps }),
      },
      roleMdPath: readRoleMd(dir),
      skills,
      // Empty values are not secrets, and the registry ignores short ones (spec §10.1).
      secretValues: secretValuesOf(extra, maskExempt),
      ...(traexSkillDirs === undefined ? {} : { traexSkillDirs }),
      ...(maxRunning === undefined ? {} : { maxRunning }),
      ...(permission === undefined ? {} : { kanbanPermission: permission }),
    },
    notes,
  };
}

// ---------------------------------------------------------------------------
// .env, role.md, skills
// ---------------------------------------------------------------------------

/**
 * A role's own secrets (spec §2.5), checked as the gateway's own `.env` is
 * (`readPrivateEnvFile`), and holding none of the gateway's names.
 */
function readRoleEnv(dir: string): Record<string, string> {
  const path = join(dir, '.env');
  const text = readPrivateEnvFile(path, "a role's .env");
  if (text === undefined) return {};

  const parsed = parseEnvFile(text, path);
  if ('error' in parsed) throw new ConfigError(parsed.error);
  for (const key of Object.keys(parsed.values)) {
    if (!gatewayOwnsVariable(key)) continue;
    throw new ConfigError(
      key === 'PATH'
        ? `${path}: PATH may not be set in a role's .env: the gateway sets it for every run`
        : `${path}: ${key} may not be set in a role's .env: it belongs to the gateway`,
    );
  }
  return parsed.values;
}

/** Names a role's .env cannot set: the gateway's own. */
export function gatewayOwnsVariable(name: string): boolean {
  return name === 'PATH' || name.startsWith('MT_') || name.startsWith('LARK_');
}

/** The values a role's agent is given that are secrets: every one, except names in maskExempt. */
export function secretValuesOf(env: Readonly<Record<string, string>>, maskExempt: readonly string[]): string[] {
  return Object.entries(env)
    .filter(([name, value]) => !maskExempt.includes(name) && value !== '')
    .map(([, value]) => value);
}

/** `role.md` is optional; present, it must be a readable regular file. */
function readRoleMd(dir: string): string | undefined {
  const path = join(dir, 'role.md');
  let stat;
  try {
    stat = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ConfigError(`cannot inspect ${path}: ${(err as Error).message}`);
  }
  if (!stat.isFile()) throw new ConfigError(`${path} is not a regular file`);
  try {
    readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`${path} cannot be read: ${(err as Error).message}`);
  }
  return path;
}

/** How much of `role.md` `/roles` reads, at most: its first line is what it shows. */
export const ROLE_MD_PREFIX_BYTES = 8 * 1024;

/** What `/roles` shows for a `role.md` it cannot read: anything not a regular file, or a read that fails. */
export const ROLE_MD_UNREADABLE = '(role.md unreadable)';

/** The longest start of `bytes` that ends on a whole UTF-8 character: a partial one at the end is dropped whole. */
export function wholeUtf8(bytes: Uint8Array): Uint8Array {
  // Back from the end over at most three continuation bytes, to the lead byte of the last character.
  let lead = bytes.length - 1;
  while (lead >= 0 && lead > bytes.length - 4 && ((bytes[lead] ?? 0) & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return bytes;
  const b = bytes[lead] ?? 0;
  const size = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
  return lead + size > bytes.length ? bytes.subarray(0, lead) : bytes;
}

/**
 * The first line of a role's `role.md` that is not empty, as `/roles` shows
 * what a role is for (tier grants spec §13.2), read when asked: `^#+\s*`
 * stripped, so a heading shows as its words. The file is checked first, as
 * `readRoleMd` checks it at the start: a regular file, not a symbolic link,
 * opened without blocking so a FIFO swapped in after the check cannot hang the
 * reply; anything else, or a read that fails, is `ROLE_MD_UNREADABLE`. At most an
 * 8 KiB prefix is read, and a line still going at its end is never shown, as
 * a secret cut in two would reach the reply as its first half, unmasked:
 * undefined then, as for a file with no line at all.
 */
export function roleMdFirstLine(path: string): string | undefined {
  let fd: number | undefined;
  let bytes: Uint8Array;
  let size: number;
  try {
    if (!lstatSync(path).isFile()) return ROLE_MD_UNREADABLE;
    // Non-blocking, so a FIFO swapped in after the lstat cannot hold the open for a writer; the fstat then refuses it.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return ROLE_MD_UNREADABLE;
    size = stat.size;
    const buffer = Buffer.alloc(ROLE_MD_PREFIX_BYTES);
    const read = readSync(fd, buffer, 0, ROLE_MD_PREFIX_BYTES, 0);
    bytes = buffer.subarray(0, read);
  } catch {
    return ROLE_MD_UNREADABLE;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const cut = bytes.length >= ROLE_MD_PREFIX_BYTES && size > bytes.length;
  const lines = new TextDecoder().decode(cut ? wholeUtf8(bytes) : bytes).split(/\r?\n/);
  for (const [i, text] of lines.entries()) {
    const shown = text.trim().replace(/^#+\s*/, '');
    if (shown === '') continue;
    // The last piece of a cut prefix may go on past it.
    if (cut && i === lines.length - 1) return undefined;
    return shown;
  }
  return undefined;
}

/**
 * The user-level skill directories bytesec 0.7.4 loads for an agent that is not
 * a package's, in the order a role's `agent.skills` are looked up: the first
 * that holds a name wins. bytesec scans `~/.claude`, `~/.agents`, `~/.coco` and
 * `~/.trae` (each one's `skills/`) and then its config directory
 * (`$XDG_CONFIG_HOME/bytesec`, else `~/.config/bytesec`: `skill/`, then
 * `skills/`), and a later skill of the same name replaces an earlier one, so
 * this is that order reversed: the skill bytesec itself would have used.
 * `~/.bytesec/skills` is not here: bytesec reads it only under
 * `--expose-user-skills`. HOME and XDG_CONFIG_HOME come from the environment the
 * gateway was given, which tests replace.
 */
function userSkillDirs(env: Env): string[] {
  const home = env['HOME'] === '' ? undefined : env['HOME'];
  const xdg = env['XDG_CONFIG_HOME'] === '' ? undefined : env['XDG_CONFIG_HOME'];
  const config = xdg ?? (home === undefined ? undefined : join(home, '.config'));
  const dirs: string[] = [];
  if (config !== undefined) dirs.push(join(config, 'bytesec', 'skills'), join(config, 'bytesec', 'skill'));
  if (home !== undefined) for (const root of ['.trae', '.coco', '.agents', '.claude']) dirs.push(join(home, root, 'skills'));
  return dirs;
}

/**
 * The skills a role imports by name (`agent.skills`), found where bytesec finds
 * a user's skills (`userSkillDirs`), each checked as the role's own are. A name
 * must follow bytesec's skill-name rule, and may not also be one of the role's
 * own skills: two sources for one skill is a mistake. A name listed twice counts
 * once, as in every list in the file. A
 * skill directory, or its SKILL.md, that is a symlink is not followed, and the
 * next directory is tried. Not found anywhere is a startup error naming the role.
 */
function importSkills(role: string, configPath: string, names: readonly string[], own: readonly Skill[], env: Env): Skill[] {
  const roots = userSkillDirs(env);
  const out: Skill[] = [];
  for (const name of names) {
    if (!isBytesecSkillName(name)) {
      throw new ConfigError(
        `${configPath}: agent.skills: ${JSON.stringify(name)} is not a skill name bytesec loads: lowercase ` +
          "letters, digits and single '-', not at either end, at most 64 characters",
      );
    }
    if (own.some((s) => s.name === name)) {
      throw new ConfigError(`role ${role}: skill ${name} is in its skills/ and in agent.skills; keep one`);
    }
    if (roots.length === 0) {
      throw new ConfigError(`role ${role}: agent.skills names ${name}, but HOME is not set, so there is nowhere to look`);
    }
    const dir = roots
      .map((root) => join(root, name))
      .find(
        (d) =>
          lstatSync(d, { throwIfNoEntry: false })?.isDirectory() === true &&
          lstatSync(join(d, 'SKILL.md'), { throwIfNoEntry: false })?.isFile() === true,
      );
    if (dir === undefined) {
      throw new ConfigError(
        `role ${role}: agent.skills names ${name}, which is in none of ${roots.join(', ')} ` +
          '(a symlinked skill directory or SKILL.md is not followed)',
      );
    }
    const { text, ...skill } = readSkillDir(dir, name);
    out.push(skill);
  }
  return out;
}

/**
 * The folders TRAE CLI reads a user's skills from, in its order (traex
 * renderer spec §2): `$TRAE_HOME/skills`, by default `~/.trae/skills`, then
 * `~/.agents/skills`. A role that sets TRAE_HOME or HOME is not rendered for
 * it, and the gateway gives an agent no TRAE_HOME, so the default is the one.
 */
export function traexUserSkillDirs(env: Env): string[] {
  const home = env['HOME'] === '' ? undefined : env['HOME'];
  return home === undefined ? [] : [join(home, '.trae', 'skills'), join(home, '.agents', 'skills')];
}

/** Each imported skill's name, looked up where TRAE CLI reads a user's skills. */
function traexSkillDirsOf(imported: readonly Skill[], env: Env): Map<string, TraexSkillDir> {
  const roots = traexUserSkillDirs(env);
  return new Map(imported.map((skill) => [skill.name, traexLookup(roots, skill.name)]));
}

/**
 * The first of `roots` that holds `name` as `importSkills` finds one: a real
 * directory holding a regular SKILL.md. TRAE CLI follows links, so an entry
 * there that is anything else is refused, naming it, rather than passed over:
 * traex would read it first. One link is taken: an entry of an earlier folder
 * (`~/.trae/skills`) that resolves to the skill's own folder, of the same
 * name, directly in the last (`~/.agents/skills`), as skill installers lay
 * them out; the folder there is
 * the one found, and must pass the same checks. The folder found must pass
 * `readSkillDir`'s checks too, as traex names a skill by its front matter.
 */
function traexLookup(roots: readonly string[], name: string): TraexSkillDir {
  for (const [at, root] of roots.entries()) {
    const dir = join(root, name);
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatOrNone(dir);
    } catch (err) {
      return { kind: 'refused', reason: `${dir} cannot be read: ${(err as Error).message}` };
    }
    if (stat === undefined) continue;
    const last = roots[roots.length - 1];
    if (stat.isSymbolicLink() && at < roots.length - 1 && last !== undefined) return traexLink(dir, last, name);
    if (!stat.isDirectory()) {
      return { kind: 'refused', reason: `${dir} is not a real directory, and TRAE CLI would follow a link there and read it` };
    }
    return traexFolder(dir, name);
  }
  return { kind: 'none' };
}

/**
 * A link in an earlier traex folder: found, as the folder it leads to in
 * `agents` (`~/.agents/skills`), only when it resolves to the skill's own
 * folder there, of the same name, which passes the checks any folder found
 * does; refused otherwise.
 */
function traexLink(link: string, agents: string, name: string): TraexSkillDir {
  let real: string;
  try {
    real = realpathSync(link);
  } catch (err) {
    return { kind: 'refused', reason: `${link} is a link whose target cannot be resolved, and TRAE CLI would try to follow it: ${(err as Error).message}` };
  }
  let agentsReal: string | undefined;
  try {
    agentsReal = realpathSync(agents);
  } catch {
    agentsReal = undefined;
  }
  if (agentsReal === undefined || dirname(real) !== agentsReal) {
    return { kind: 'refused', reason: `${link} is a link to ${real}, not a folder directly in ${agents}, and TRAE CLI would follow it and read it` };
  }
  if (basename(real) !== name) {
    return { kind: 'refused', reason: `${link} is a link to ${real}, not to ${join(agents, name)}, and TRAE CLI would follow it and read it` };
  }
  const dir = join(agents, name);
  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatOrNone(dir);
  } catch (err) {
    return { kind: 'refused', reason: `${link} is a link to ${dir}, which cannot be read: ${(err as Error).message}` };
  }
  if (stat?.isDirectory() !== true) {
    return { kind: 'refused', reason: `${link} is a link to ${dir}, which is not a real directory` };
  }
  const found = traexFolder(dir, name);
  return found.kind === 'refused' ? { kind: 'refused', reason: `${link} is a link to ${dir}, which is refused: ${found.reason}` } : found;
}

/** A real directory traex would read `name` from: found when it holds a regular SKILL.md that `readSkillDir` takes. */
function traexFolder(dir: string, name: string): TraexSkillDir {
  try {
    if (lstatOrNone(join(dir, 'SKILL.md'))?.isFile() !== true) {
      return {
        kind: 'refused',
        reason: `${dir} holds no regular SKILL.md, and TRAE CLI would look for the skill there before any later folder`,
      };
    }
  } catch (err) {
    return { kind: 'refused', reason: `${join(dir, 'SKILL.md')} cannot be read: ${(err as Error).message}` };
  }
  try {
    readSkillDir(dir, name);
  } catch (err) {
    return { kind: 'refused', reason: `TRAE CLI would read ${dir}, which is refused: ${(err as Error).message}` };
  }
  return { kind: 'found', dir };
}

/** A path's own stat, not following a link, or undefined when nothing is there. */
function lstatOrNone(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw err;
  }
}

/** A SKILL.md's front matter, between its leading `---` fences. */
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * A SKILL.md's front matter `name`, as a role's load reads it, trimmed; or
 * undefined when it has no front matter, or one that does not parse to a name.
 */
export function skillMdName(text: string): string | undefined {
  const matter = FRONT_MATTER.exec(text)?.[1];
  if (matter === undefined) return undefined;
  let fields: unknown;
  try {
    fields = parseYaml(matter);
  } catch {
    return undefined;
  }
  const name = typeof fields === 'object' && fields !== null ? (fields as Record<string, unknown>)['name'] : undefined;
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined;
}

/**
 * A SKILL.md with its front matter's top-level `name:` line -- the first line
 * starting `name:` between the leading `---` fences -- replaced by `name:
 * <name>`, keeping that line's ending, or one added after the opening fence
 * when there is none (traex renderer spec §4). Undefined for a file with no
 * front matter. The result is not checked here: its caller parses it again.
 */
export function withSkillName(text: string, name: string): string | undefined {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const bare = (line: string): string => line.replace(/\r?\n$/, '');
  const first = lines[0];
  if (first === undefined || bare(first) !== '---') return undefined;
  const close = lines.findIndex((line, i) => i > 0 && bare(line) === '---');
  if (close === -1) return undefined;
  const at = lines.findIndex((line, i) => i > 0 && i < close && line.startsWith('name:'));
  const line = at === -1 ? undefined : lines[at];
  if (line === undefined) lines.splice(1, 0, `name: ${name}${first.slice(bare(first).length)}`);
  else lines[at] = `name: ${name}${line.slice(bare(line).length)}`;
  return lines.join('');
}

/**
 * Skills: each `skills/<name>/` directory holding a `SKILL.md` whose front matter
 * gives a `name` (its directory's) and a one-line `description`, with anything else
 * the skill needs beside it -- the format bytesec agent packages and Claude Code
 * both use, so a skill works with either and can be rendered natively later
 * (spec §2.2, plan R). Anything else in `skills/` is reported and ignored.
 */
function readSkills(dir: string): { skills: Skill[]; notes: string[] } {
  const skillsDir = join(dir, 'skills');
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { skills: [], notes: [] };
    throw new ConfigError(`cannot read ${skillsDir}: ${(err as Error).message}`);
  }

  const skills: Skill[] = [];
  const notes: string[] = [];
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const dir = join(skillsDir, entry.name);
    if (!entry.isDirectory()) {
      notes.push(`ignoring ${dir}: a skill is a directory holding a SKILL.md`);
      continue;
    }
    const { text, ...skill } = readSkillDir(dir, entry.name);
    // Whether a copy's name can replace its name: line, the line rewritten to its own name parsing back to it.
    skills.push({ ...skill, plainName: skillMdName(withSkillName(text, skill.name) ?? '') === skill.name });
  }
  return { skills, notes };
}

/** One skill directory: its SKILL.md's front matter, whose name must be the directory's. */
function readSkillDir(dir: string, dirName: string): Skill & { text: string } {
  const path = join(dir, 'SKILL.md');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigError(`${dir}: a skill directory needs a SKILL.md`);
    }
    throw new ConfigError(`${path} cannot be read: ${(err as Error).message}`);
  }
  const matter = FRONT_MATTER.exec(text)?.[1];
  if (matter === undefined) {
    throw new ConfigError(`${path}: a skill must start with front matter (--- name: … description: … ---)`);
  }
  let fields: unknown;
  try {
    fields = parseYaml(matter);
  } catch (err) {
    throw new ConfigError(`${path}: its front matter is not valid YAML: ${(err as Error).message}`);
  }
  const meta = section(path, 'front matter', fields ?? {});
  const name = str(path, 'name', meta['name']);
  const description = str(path, 'description', meta['description']);
  if (name === undefined || description === undefined) {
    throw new ConfigError(`${path}: its front matter needs a name and a description`);
  }
  if (name !== dirName) {
    throw new ConfigError(
      `${path}: its name ${JSON.stringify(name)} does not match its directory ${JSON.stringify(dirName)}`,
    );
  }
  return { name, description, dir, path, text };
}
