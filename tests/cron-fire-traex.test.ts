import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PackagesInUse, renderNative } from '../src/render/native.js';
import { traexRenderer } from '../src/render/traex.js';
import type { Role } from '../src/roles.js';
import { answers, cronHarness, holdsTurn, type CronHarness, type CronHarnessOptions } from './helpers/cron.js';
import { traexRole } from './helpers/traex.js';

/**
 * A traex role's cron fires (traex renderer spec §4 to §6): the session's
 * fields, its own skills copied into the job's workspace while it runs and
 * removed when it leaves, the prompt with its role when they cannot be, and
 * the startup sweep in cron-only mode.
 */

const HOUR = 3_600_000;
const open: CronHarness[] = [];
let base: string;
let ws: string;
let mt: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-cron-traex-')));
  ws = join(base, 'ws');
  mt = join(base, 'mt');
  mkdirSync(ws);
  mkdirSync(mt);
});
afterEach(() => {
  while (open.length > 0) open.pop()?.close();
  rmSync(base, { recursive: true, force: true });
});

function harness(r: Role, deps: CronHarnessOptions['deps'] = {}): CronHarness {
  const h = cronHarness({ roles: [r], workspaces: new Map([['default', ws]]), deps: { renderRoot: join(mt, 'rendered'), home: mt, ...deps } });
  open.push(h);
  return h;
}

/**
 * The role worker on traex, marked unsupervised in memory: the cron service
 * takes only an unsupervised role, and an acp role is never one when loaded,
 * so the scheduler's own handling is tested here as the spec gives it.
 */
function worker(): Role {
  const r = traexRole(base, { name: 'worker', imported: ['lark-doc'] });
  return { ...r, agent: { ...r.agent, unsupervised: true } };
}
const skillsIn = () => (existsSync(join(ws, '.trae', 'skills')) ? readdirSync(join(ws, '.trae', 'skills')).sort() : []);
const promptOf = (h: CronHarness) => h.driver.runtimes[0]?.prompts[0]?.text ?? '';

describe('a traex fire', () => {
  it("starts with its session's fields and a prompt without its role, its copy in the workspace until the fire leaves", async () => {
    const packages = new PackagesInUse();
    const h = harness(worker(), { packages });
    h.add();
    const held = holdsTurn(h.driver);
    h.clock.advance(HOUR);
    await h.tick();
    const start = h.driver.starts[0];
    const [copy] = skillsIn();
    expect(copy).toMatch(/^mt-worker-tdd-[0-9a-f]{8}$/);
    expect(start?.session).toEqual({ systemPrompt: 'You change code in this repository.\n', skills: [copy, 'lark-doc'] });
    expect(start?.args).toBeUndefined();
    expect(promptOf(h)).not.toContain('# Your role');
    expect(packages.holdsCopy(join(ws, '.trae', 'skills', copy ?? ''))).toBe(true);
    held.end('completed');
    await h.scheduler.idle();
    expect(skillsIn()).toEqual([]);
    expect(packages.holdsCopy(join(ws, '.trae', 'skills', copy ?? ''))).toBe(false);
  });

  it('goes with its role in the prompt when its copies cannot be placed, noted, its package released once and nothing placed', async () => {
    writeFileSync(join(ws, '.trae'), 'in the way');
    const r = worker();
    // The package the fire will render, held by someone else too: a second release would take that hold away.
    const expected = renderNative(join(mt, 'rendered'), r, traexRenderer, readFileSync(r.roleMdPath ?? '')).dir;
    const packages = new PackagesInUse();
    packages.hold(expected);
    const h = harness(r, { packages });
    h.add();
    answers(h.driver, 'Done.');
    h.clock.advance(HOUR);
    await h.tick();
    await h.scheduler.idle();
    expect(h.driver.starts[0]?.session).toBeUndefined();
    expect(promptOf(h).startsWith('# Your role\n\nYou change code in this repository.')).toBe(true);
    expect(h.notes).toContain(
      `cron: fire 1: copying role worker's own skills into its working directory failed, so its role.md and skills go in the prompt: ${join(ws, '.trae')} is in the way: it is not a directory`,
    );
    expect(readdirSync(join(mt, 'rendered', 'worker'))).toEqual([expected.split('/').at(-1)]);
    // Released once by the fallback, and not again when the fire left: the other hold stands.
    expect(packages.keeping('none').has(expected)).toBe(true);
    packages.release(expected);
    expect(packages.keeping('none').has(expected)).toBe(false);
  });
});

describe('the startup sweep of copies, in cron-only mode', () => {
  function leftover(name: string): void {
    mkdirSync(join(ws, '.trae', 'skills', name), { recursive: true });
    writeFileSync(join(ws, '.trae', 'skills', name, '.mt-owner'), `${mt}\n`);
  }

  it("removes this gateway's copies left in the workspaces when it sweeps the rendered packages, and not otherwise", async () => {
    leftover('mt-worker-tdd-01234567');
    await harness(worker(), { sweepRendersAtBoot: false }).scheduler.boot();
    expect(skillsIn()).toEqual(['mt-worker-tdd-01234567']);
    await harness(worker(), { sweepRendersAtBoot: true }).scheduler.boot();
    expect(skillsIn()).toEqual([]);
  });
});
