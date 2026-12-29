import type { Role, Skill } from '../roles.js';

/**
 * Native rendering (plan R): a role delivered to its coding agent in the
 * agent's own format -- role.md as its system prompt, the skills through its
 * own skill loading -- instead of in the task prompt (spec §2.2, §7.1).
 *
 * A renderer is one coding agent's format. It decides which roles it takes, and
 * says, as files and launch arguments, what a role becomes; `./native.ts` reads
 * the role's files, writes the package and says where it is. ByteSec, Codex and TRAE
 * CLI have one each; Claude Code's is a later one behind the same interface.
 */

/** One file of a rendered package: its path inside the package, `/`-separated, and its bytes. */
export interface PackageFile {
  path: string;
  bytes: Buffer;
}

/** A skill as rendering reads it: its name, and every regular file under its directory. */
export interface SkillFiles {
  name: string;
  /** Paths relative to the skill's directory. */
  files: readonly PackageFile[];
}

/**
 * What a session is given at its start, beside its arguments and environment
 * a system prompt and the role's skills. Provider-level skills may also exist.
 */
export interface LaunchSession {
  systemPrompt?: string;
  skills: readonly string[];
  /** Presence selects the Codex session format, including an empty skill set. */
  codexSkills?: { root: string; key: string; files: readonly PackageFile[] };
}

/** What a run is given to use a package: arguments after its agent's own, environment, and session fields. */
export interface Launch {
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  session?: LaunchSession;
}

export interface Renderer {
  /** Its name in notes and in `mt role check`. */
  readonly id: string;
  /** Whether the role's agent is this renderer's. */
  handles(role: Role): boolean;
  /**
   * Whether `files` writes the role's `agent.maxSteps` into the package, as its
   * agent's own step limit. A role that sets it is refused at startup unless
   * its renderer does.
   */
  readonly maxSteps?: boolean;
  /**
   * Whether the role's own skills are copied into a run's working directory
   * when it is rendered (traex renderer spec §4), for an agent that finds
   * skills only there or in the user's folders.
   */
  readonly workspaceSkills?: boolean;
  /** Why a role it handles cannot be rendered, or undefined when it can. */
  refuses(role: Role): string | undefined;
  /** The skills read into the package: every one, or only those the agent cannot find where they are. */
  packagedSkills(role: Role): readonly Skill[];
  /** The package's files, from the role.md bytes the claim read and the skills as read now. */
  files(role: Role, roleMd: Buffer | undefined, skills: readonly SkillFiles[]): PackageFile[];
  /** How a run uses the package written at `dir`. */
  launch(role: Role, dir: string, snapshot?: { files: readonly PackageFile[]; scope?: string }): Launch;
}
