import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRun, runsOf } from '../src/db/kanban-read.js';
import { registerWorktree } from '../src/db/workspaces.js';
import { PackagesInUse } from '../src/render/native.js';
import type { Role } from '../src/roles.js';
import { completes, dispatchHarness, holds, role, until, type DispatchHarness, type HarnessOptions } from './helpers/dispatch.js';
import { skillMd, traexRole } from './helpers/traex.js';

/**
 * A traex role's board runs (traex renderer spec §4 to §6): its session's
 * system prompt and skills, its own skills copied into the run's working
 * directory while it runs, and the prompt with its role whenever they cannot be.
 */

const open: DispatchHarness[] = [];
let base: string;
let web: string;
let mt: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-dispatch-traex-')));
  web = join(base, 'web');
  mt = join(base, 'mt');
  mkdirSync(web);
  mkdirSync(mt);
});
afterEach(() => {
  while (open.length > 0) open.pop()?.close();
  rmSync(base, { recursive: true, force: true });
});

/** A board whose roles are rendered under the home, marked as its, `web` a real directory; with `withHome` false, no home. */
function harness(roles: readonly Role[], extra: HarnessOptions = {}, withHome = true): DispatchHarness {
  const h = dispatchHarness({
    roles,
    renderRoot: join(mt, 'rendered'),
    dirs: { web },
    // A traex agent asks before acting, as the gateway's board allows.
    supervisedRoles: true,
    ...(withHome ? { home: mt } : {}),
    ...extra,
  });
  open.push(h);
  return h;
}

/** The copies' in-use set, saying each release. */
class Watched extends PackagesInUse {
  readonly released: string[][] = [];
  override releaseCopies(paths: readonly string[]): string[] {
    this.released.push([...paths]);
    return super.releaseCopies(paths);
  }
}

const skillsIn = (dir: string) => (existsSync(join(dir, '.trae', 'skills')) ? readdirSync(join(dir, '.trae', 'skills')).sort() : []);
const promptOf = (h: DispatchHarness, i = 0) => h.driver('implementer').runtimes[i]?.prompts[0]?.text ?? '';

describe('Dispatcher: a traex role', () => {
  it("starts with its session's fields and a prompt without its role, its copy in the working directory until the run is over", async () => {
    const h = harness([traexRole(base, { imported: ['lark-doc'] })]);
    const task = h.create({ title: 'Write the parser', workspace: 'web' });
    const held = holds(h.driver('implementer'));
    h.dispatcher.pass();
    await until(() => held.started, 'the run to start');

    const [run] = runsOf(h.t.db, task.taskId);
    const hash = (getRun(h.t.db, run?.runId ?? '')?.agentConfig as { packageHash?: string } | null)?.packageHash ?? '';
    const copy = `mt-implementer-tdd-${hash.slice(0, 8)}`;
    const start = h.driver('implementer').starts[0];
    expect(start?.session).toEqual({ systemPrompt: 'You change code in this repository.\n', skills: [copy, 'lark-doc'] });
    expect(start?.args).toBeUndefined();
    expect(start?.cwd).toBe(web);
    expect(getRun(h.t.db, run?.runId ?? '')?.agentConfig).toMatchObject({ native: true, packageHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(promptOf(h)).not.toContain('# Your role');
    expect(promptOf(h)).not.toContain('# Skills');
    expect(skillsIn(web)).toEqual([copy]);
    expect(readFileSync(join(web, '.trae', 'skills', copy, 'SKILL.md'), 'utf8')).toContain(`name: ${copy}\n`);
    expect(h.notes).toContain(`kanban: run ${run?.runId} runs role implementer as a native traex agent`);

    held.end('completed', async () => {
      await h.service.complete(task.taskId, { kind: 'run', runId: run?.runId ?? '' }, { summary: 'done' });
    });
    await h.dispatcher.idle();
    expect(skillsIn(web)).toEqual([]);
  });

  it('falls back to the prompt, noted, with native: false and nothing placed, when its copies cannot be placed', async () => {
    writeFileSync(join(web, '.trae'), 'in the way');
    const h = harness([traexRole(base)]);
    const task = h.create({ workspace: 'web' });
    completes(h, h.driver('implementer'));
    h.dispatcher.pass();
    await h.dispatcher.idle();
    const [run] = runsOf(h.t.db, task.taskId);
    expect(run?.outcome).toBe('completed');
    expect(run?.agentConfig).toMatchObject({ native: false });
    expect(h.driver('implementer').starts[0]?.session).toBeUndefined();
    expect(promptOf(h)).toContain('# Your role\n\nYou change code in this repository.');
    expect(h.notes).toContain(
      `kanban: run ${run?.runId}: copying role implementer's own skills into its working directory failed, so its role.md and skills go in the prompt: ` +
        `${join(web, '.trae')} is in the way: it is not a directory`,
    );
    expect(readFileSync(join(web, '.trae'), 'utf8')).toBe('in the way');
    expect(readdirSync(join(mt, 'rendered', 'implementer'))).toHaveLength(1);
  });

  it('falls back to the prompt, noted, when placing throws, and the run is not stranded', async () => {
    writeFileSync(join(web, '.trae'), 'in the way');
    // A placing failure releases what it placed; a release that throws makes the placing throw.
    class Throwing extends PackagesInUse {
      override releaseCopies(): string[] {
        throw new Error('the in-use set broke');
      }
    }
    const h = harness([traexRole(base)], { packages: new Throwing() });
    const task = h.create({ workspace: 'web' });
    completes(h, h.driver('implementer'));
    h.dispatcher.pass();
    await h.dispatcher.idle();
    const [run] = runsOf(h.t.db, task.taskId);
    expect(run?.outcome).toBe('completed');
    expect(run?.agentConfig).toMatchObject({ native: false });
    expect(h.driver('implementer').starts[0]?.session).toBeUndefined();
    expect(promptOf(h)).toContain('# Your role\n\nYou change code in this repository.');
    expect(h.notes).toContain(
      `kanban: run ${run?.runId}: copying role implementer's own skills into its working directory failed, so its role.md and skills go in the prompt: ` +
        'the in-use set broke',
    );
  });

  it('falls back to the prompt with no home to mark copies with, and renders a role with no own skills all the same', async () => {
    const h = harness([traexRole(base), traexRole(base, { name: 'reviewer', own: {} })], {}, false);
    const a = h.create({ workspace: 'web' });
    const b = h.create({ workspace: 'web', assignee: 'reviewer' });
    completes(h, h.driver('implementer'));
    completes(h, h.driver('reviewer'));
    h.dispatcher.pass();
    await h.dispatcher.idle();
    expect(runsOf(h.t.db, a.taskId)[0]?.agentConfig).toMatchObject({ native: false });
    expect(h.notes.some((n) => n.endsWith("so its role.md and skills go in the prompt: this gateway places no copies"))).toBe(true);
    expect(runsOf(h.t.db, b.taskId)[0]?.agentConfig).toMatchObject({ native: true });
    expect(h.driver('reviewer').starts[0]?.session).toEqual({ systemPrompt: 'You change code in this repository.\n', skills: [] });
    expect(skillsIn(web)).toEqual([]);
  });

  it('leaves no copy when the run fails between placing and its session', async () => {
    const h = harness([traexRole(base)]);
    const task = h.create({ workspace: 'web' });
    h.registry.create = () => {
      throw new Error('no session today');
    };
    h.dispatcher.pass();
    await h.dispatcher.idle();
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'failed', error: 'the run could not start: no session today' });
    expect(skillsIn(web)).toEqual([]);
  });

  it('keeps a copy another open run holds at a close, and removes it at the last', async () => {
    const packages = new Watched();
    // Two workspaces of one directory, as a workspace runs one task at a time.
    const h = harness([traexRole(base)], { settings: { maxRunning: 4 }, packages, dirs: { web, api: web } });
    const a = h.create({ title: 'a', workspace: 'web' });
    const b = h.create({ title: 'b', workspace: 'api' });
    const first = holds(h.driver('implementer'));
    const second = holds(h.driver('implementer'));
    h.dispatcher.pass();
    await until(() => first.started && second.started, 'both runs to start');
    expect(skillsIn(web)).toHaveLength(1);
    const runA = runsOf(h.t.db, a.taskId)[0]?.runId ?? '';
    const runB = runsOf(h.t.db, b.taskId)[0]?.runId ?? '';
    first.end('completed', async () => {
      await h.service.complete(a.taskId, { kind: 'run', runId: runA }, { summary: 'a' });
    });
    await until(() => packages.released.length === 1, 'the first run to release its copy');
    expect(skillsIn(web)).toHaveLength(1);
    second.end('completed', async () => {
      await h.service.complete(b.taskId, { kind: 'run', runId: runB }, { summary: 'b' });
    });
    await h.dispatcher.idle();
    expect(skillsIn(web)).toEqual([]);
  });

  it("notes an imported skill a project skill shadows, and places no bytesec role's own skills", async () => {
    mkdirSync(join(web, '.trae', 'skills', 'lark-doc'), { recursive: true });
    const dir = join(base, 'roles', 'writer');
    mkdirSync(join(dir, 'skills', 'style'), { recursive: true });
    writeFileSync(join(dir, 'role.md'), 'You write.\n');
    writeFileSync(join(dir, 'skills', 'style', 'SKILL.md'), skillMd('style'));
    const writer = role('writer', {
      dir,
      roleMdPath: join(dir, 'role.md'),
      skills: [{ name: 'style', description: 'd', dir: join(dir, 'skills', 'style'), path: join(dir, 'skills', 'style', 'SKILL.md') }],
    });
    const h = harness([traexRole(base, { own: {}, imported: ['lark-doc'] }), writer]);
    const t = h.create({ workspace: 'web' });
    h.create({ workspace: 'web', assignee: 'writer' });
    completes(h, h.driver('implementer'));
    completes(h, h.driver('writer'));
    h.dispatcher.pass();
    await h.dispatcher.idle();
    const runId = runsOf(h.t.db, t.taskId)[0]?.runId;
    expect(h.notes).toContain(
      `kanban: run ${runId}: the project's skill ${join(web, '.trae', 'skills', 'lark-doc')} shadows role implementer's imported skill lark-doc, so the run gets the project's`,
    );
    expect(skillsIn(web)).toEqual(['lark-doc']);
  });
});

describe('Dispatcher: the startup sweep of copies', () => {
  function leftover(dir: string, name: string): string {
    const path = join(dir, '.trae', 'skills', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, '.mt-owner'), `${mt}\n`);
    return path;
  }

  it("removes this gateway's copies left in configured workspaces and recorded task directories, and keeps one a fire holds", async () => {
    const own = join(base, 'own', 'k_one');
    mkdirSync(own, { recursive: true });
    const packages = new PackagesInUse();
    const h = harness([traexRole(base)], { packages });
    registerWorktree(h.t.db, { id: 'wt:k_one', kind: 'plain-dir', rootPath: own, repoRoot: web, branch: null }, 1);
    leftover(web, 'mt-gone-skill-01234567');
    leftover(web, '.mt-stage-01234567-abc');
    const held = leftover(web, 'mt-implementer-tdd-89abcdef');
    leftover(own, 'mt-implementer-tdd-01234567');
    packages.holdCopies([held]);
    await h.dispatcher.boot();
    expect(skillsIn(web)).toEqual(['mt-implementer-tdd-89abcdef']);
    expect(skillsIn(own)).toEqual([]);
  });

  it('sweeps nothing with no home', async () => {
    const h = harness([traexRole(base)], {}, false);
    leftover(web, 'mt-gone-skill-01234567');
    await h.dispatcher.boot();
    expect(skillsIn(web)).toEqual(['mt-gone-skill-01234567']);
  });
});
