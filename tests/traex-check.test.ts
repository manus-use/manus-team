import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { loadTeam } from '../src/team.js';
import { mtFixture, type MtFixture } from './helpers/mt.js';
import { skillMd } from './helpers/traex.js';

/**
 * A traex role at startup and in `mt role check` (traex renderer spec §3, §7):
 * a refusal noted once, with its reason; a rendered role's skills, and where
 * each comes from; and agent.maxSteps refused, as for any agent with no limit.
 */

let root: string;
let home: string;
let user: string;
let fx: MtFixture | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt-traex-check-')));
  home = join(root, 'home');
  user = join(root, 'user');
  mkdirSync(join(root, 'repo'), { recursive: true });
});
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
  rmSync(root, { recursive: true, force: true });
});

const TRAEX = 'agent:\n  driver: acp\n  command: traex\n  args: [acp, serve]\n';

/** A role directory under `at`, with a role.md, an own skill tdd, and `files`. */
function roleDir(at: string, name: string, config: string, files: Record<string, string> = {}): void {
  const dir = join(at, 'roles', name);
  mkdirSync(join(dir, 'skills', 'tdd'), { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), config);
  writeFileSync(join(dir, 'role.md'), 'You change code.\n');
  writeFileSync(join(dir, 'skills', 'tdd', 'SKILL.md'), skillMd('tdd'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text, { mode: 0o600 });
}

/** A user skill in the made-up home's `folder`. */
function userSkill(folder: string, name: string): string {
  const dir = join(user, folder, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMd(name));
  return dir;
}

function teamFor() {
  const e = {
    MT_HOME: home,
    MT_WORKSPACE: join(root, 'repo'),
    MT_OWNER_OPEN_ID: 'ou_owner',
    LARK_APP_ID: 'cli_app',
    LARK_APP_SECRET: 'app-secret',
    MT_AGENT_COMMAND: 'claude-agent-acp',
    HOME: user,
  };
  return loadTeam(loadConfig(e, () => undefined), e);
}

describe('loadTeam: a traex role', () => {
  it('notes, once, a role a renderer handles but refuses, with the reason, and nothing for one it renders', () => {
    roleDir(home, 'implementer', TRAEX);
    roleDir(home, 'reviewer', TRAEX, { '.env': 'TRAE_HOME=/elsewhere\n' });
    const team = teamFor();
    expect(team.notes).toEqual([
      'role reviewer is not rendered for traex, so its role.md and skills go in the task prompt: ' +
        'its environment sets TRAE_HOME, so TRAE CLI would read its skills, and its login, from elsewhere',
    ]);
    expect([...team.roles.keys()].sort()).toEqual(['default', 'implementer', 'reviewer']);
  });

  it('notes a bytesec role its renderer refuses too', () => {
    roleDir(home, 'writer', 'agent:\n  driver: structured-cli\n  command: bytesec\n  args: [run, --agent, mine]\n  unsupervised: true\n');
    expect(teamFor().notes).toEqual([
      'role writer is not rendered for bytesec, so its role.md and skills go in the task prompt: its agent.args already choose a bytesec agent with --agent',
    ]);
  });

  it("refuses agent.maxSteps at startup, with the existing message: traex has no step limit", () => {
    roleDir(home, 'implementer', `${TRAEX}  maxSteps: 20\n`);
    expect(() => teamFor()).toThrow(
      `${join(home, 'roles', 'implementer', 'config.yaml')}: agent.maxSteps: this role's agent (traex over acp) has no step limit the gateway can set`,
    );
  });
});

describe('mt role check: a traex role', () => {
  it("shows a rendered role's skills, its own copied into the working directory and its imported ones from traex's folder", async () => {
    fx = mtFixture();
    roleDir(fx.home, 'implementer', `${TRAEX}  skills: [lark-doc]\n`);
    const doc = userSkill('.trae/skills', 'lark-doc');
    userSkill('.agents/skills', 'lark-doc');
    const r = await fx.run(['role', 'check', 'implementer'], { env: { HOME: user } });
    expect(r.code, r.out).toBe(0);
    const lines = r.out.split('\n');
    expect(lines.filter((l) => l.startsWith('native: '))).toEqual([
      'native: role implementer runs as a traex session, with role.md as its system prompt and only its skills',
    ]);
    expect(lines.filter((l) => l.startsWith('skills: '))).toEqual([
      "skills: role implementer loads tdd (own, copied into the run's working directory as mt-implementer-tdd-<hash>), " +
        `lark-doc (imported, from ${doc})`,
    ]);
  });

  it("shows an imported skill linked from ~/.trae/skills, as installers lay it out, from the ~/.agents folder the link leads to", async () => {
    fx = mtFixture();
    roleDir(fx.home, 'implementer', `${TRAEX}  skills: [lark-doc]\n`);
    const doc = userSkill('.agents/skills', 'lark-doc');
    mkdirSync(join(user, '.trae', 'skills'), { recursive: true });
    symlinkSync('../../.agents/skills/lark-doc', join(user, '.trae', 'skills', 'lark-doc'));
    const r = await fx.run(['role', 'check', 'implementer'], { env: { HOME: user } });
    expect(r.code, r.out).toBe(0);
    const lines = r.out.split('\n');
    expect(lines.filter((l) => l.startsWith('native: '))).toEqual([
      'native: role implementer runs as a traex session, with role.md as its system prompt and only its skills',
    ]);
    expect(lines.filter((l) => l.startsWith('skills: '))).toEqual([
      "skills: role implementer loads tdd (own, copied into the run's working directory as mt-implementer-tdd-<hash>), " +
        `lark-doc (imported, from ${doc})`,
    ]);
  });

  it('shows a refusal with its reason, and the role as going in the prompt', async () => {
    fx = mtFixture();
    roleDir(fx.home, 'implementer', `${TRAEX}  skills: [lark-doc]\n`);
    const claude = userSkill('.claude/skills', 'lark-doc');
    const r = await fx.run(['role', 'check', 'implementer'], { env: { HOME: user } });
    expect(r.code, r.out).toBe(0);
    const reason = `TRAE CLI would not read its imported skill lark-doc: it is in ${join(user, '.claude', 'skills')}, and TRAE CLI reads only ~/.trae/skills and ~/.agents/skills`;
    const lines = r.out.split('\n');
    expect(lines.filter((l) => l.startsWith('native: '))).toEqual([
      `native: role implementer does not: ${reason}; its role.md and skills go in the task prompt`,
    ]);
    expect(lines.filter((l) => l.startsWith('skills: '))).toEqual([`skills: role implementer loads tdd (its own), lark-doc (from ${claude})`]);
    expect(lines).toContain(`note: role implementer is not rendered for traex, so its role.md and skills go in the task prompt: ${reason}`);
  });
});
