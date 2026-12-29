import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bindSession } from '../src/db/bindings.js';
import { TelegramCron } from '../src/channel/telegram/cron.js';
import { endFire, getJob, skipFire, startFire, type JobRow } from '../src/db/cron.js';
import { createSession } from '../src/db/sessions.js';
import { createTurn, setTurnState } from '../src/db/turns.js';
import { CronService } from '../src/cron/service.js';
import { CronTokens } from '../src/cron/tokens.js';
import { CronApi } from '../src/cron/worker.js';
import { KanbanService } from '../src/kanban/service.js';
import { SocketHandler } from '../src/kanban/socket.js';
import { hashToken, mintToken } from '../src/kanban/token.js';
import { WorkerApi } from '../src/kanban/worker.js';
import { addSecrets, clearSecrets } from '../src/secrets.js';
import type { BindingKey } from '../src/types.js';
import { NOW } from './helpers/cron.js';
import { ManualClock, testDb, type TestDb } from './helpers/db.js';
import { role } from './helpers/dispatch.js';
import { claim } from '../src/db/kanban.js';
import { WORKSPACES, claimantFor, newTask } from './helpers/kanban.js';

/**
 * The agents' mt cron (the cron spec, §6.3, §7): strict JSON, a chat turn's add
 * only behind an operator, a fire's add refused, pause and remove of one's own
 * jobs only, a board run's chat its task's first subscription, and the socket's
 * envelopes.
 */

let h: TestDb;
let tokens: CronTokens;
let service: CronService;
let api: CronApi;
let clock: ManualClock;
const KEY: BindingKey = { channel: 'lark', appId: 'cli_app', conversationId: 'oc_team', threadId: 'omt_1' };

beforeEach(() => {
  clearSecrets();
  h = testDb();
  clock = new ManualClock(NOW);
  const roles = new Map([['default', role('default')], ['worker', role('worker')], ['careful', role('careful', { agent: { ...role('careful').agent, unsupervised: false } })]]);
  service = new CronService({ db: h.db, roles, workspaces: new Set(['default']), zone: 'Asia/Shanghai', clock });
  tokens = new CronTokens({ db: h.db });
  api = new CronApi({ db: h.db, service, tokens, appId: 'cli_app' });
});
afterEach(() => {
  clearSecrets();
  h.close();
});

/** A chat session at KEY with a running turn, asked by an operator or not; its token. */
function chatTurn(operate: boolean, sessionId = 's_chat', agentId = 'default', key: BindingKey = KEY): string {
  createSession(h.db, { id: sessionId, agentId, workspaceId: 'default', ownerPrincipal: 'on_alice' }, NOW);
  bindSession(h.db, key, sessionId, NOW);
  const token = tokens.envFor(sessionId, key)?.['MT_CRON_TOKEN'] ?? '';
  createTurn(h.db, { sessionId, turnId: 't_1', generation: 0, idempotencyKey: 'k1' }, NOW);
  setTurnState(h.db, sessionId, 't_1', 'running');
  tokens.turnSubmitted(sessionId, 'k1', operate);
  return token;
}

const add = (token: string, input: Record<string, unknown>, run?: string) =>
  api.handle({ cron: 'add', token, input: { schedule: 'every day 09:00', prompt: 'Summarise the day.', ...input }, ...(run === undefined ? {} : { run }) });

describe("a chat turn's agent", () => {
  it("adds a job delivering to its binding's chat and thread, as its own session's role, named by its session, answered with an ISO time", async () => {
    const token = chatTurn(true);
    const r = await add(token, { idempotency_key: 'daily' });
    expect(r).toMatchObject({ ok: true, existing: false, tz: 'Asia/Shanghai', next_run_at: '2026-11-18T09:00:00+08:00', created_by: 'session:s_chat' });
    const job = getJob(h.db, (r as unknown as { job_id: string }).job_id) as JobRow;
    expect(job).toMatchObject({ role: 'default', delivery: { channel: 'lark', account: 'cli_app', chat: 'oc_team', thread: 'omt_1', root: null }, idempotencyKey: 'session:s_chat:daily' });
    expect(await add(token, { idempotency_key: 'daily' })).toMatchObject({ ok: true, existing: true, job_id: job.jobId });
  });

  it('is refused needs_operator for a turn at talk tier, and for one with none recorded', async () => {
    const token = chatTurn(false);
    expect(await add(token, {})).toEqual({
      ok: false,
      code: 'needs_operator',
      message: 'this turn was asked by someone without operate tier, who cannot add cron jobs; an operator can, here or with /cron add',
    });
  });

  it("refuses a script, a role, an unknown field and a wrong type, and a supervised own role", async () => {
    const token = chatTurn(true);
    expect(await add(token, { script: 'echo' })).toEqual({ ok: false, code: 'invalid', message: "a script is the operator's; ask one to add it with mt cron edit" });
    expect(await add(token, { role: 'worker' })).toEqual({ ok: false, code: 'invalid', message: 'mt cron takes no field "role": a job runs as the agent\'s own role' });
    expect(await add(token, { colour: 'blue' })).toMatchObject({ ok: false, code: 'invalid', message: 'add takes no field "colour" (it takes schedule, prompt, name, tz, idempotency_key)' });
    expect(await add(token, { tz: 5 })).toEqual({ ok: false, code: 'invalid', message: 'tz is text' });
    expect(await api.handle({ cron: 'add', token, input: {} })).toEqual({ ok: false, code: 'invalid', message: 'add needs schedule, as text' });
    const careful = chatTurn(true, 's_careful', 'careful', { ...KEY, threadId: 'omt_2' });
    expect(await add(careful, {})).toMatchObject({ ok: false, code: 'unavailable' });
  });

  it("pauses and removes only the jobs it made, and lists its chat's", async () => {
    const token = chatTurn(true);
    const mine = (await add(token, {})) as unknown as { job_id: string };
    const theirs = service.add({ schedule: 'every 1h', role: 'worker', prompt: 'x', delivery: { channel: 'lark', account: 'cli_app', chat: 'oc_team', thread: '', root: null }, createdBy: 'lark:on_bob', createdVia: { kind: 'chat' } });
    const theirId = theirs.ok ? theirs.job.jobId : '';
    expect(await api.handle({ cron: 'pause', token, input: { job_id: theirId } })).toMatchObject({ ok: false, code: 'not_yours' });
    expect(await api.handle({ cron: 'pause', token, input: { job_id: mine.job_id } })).toEqual({ ok: true, job_id: mine.job_id, state: 'paused' });
    const list = (await api.handle({ cron: 'list', token, input: {} })) as unknown as { jobs: Array<{ job_id: string }> };
    expect(list.jobs.map((j) => j.job_id).sort()).toEqual([mine.job_id, theirId].sort());
    expect(await api.handle({ cron: 'remove', token, input: { job_id: mine.job_id } })).toMatchObject({ ok: true, state: 'removed' });
  });

  it("is unauthorized between turns", async () => {
    const token = chatTurn(true);
    h.db.prepare("UPDATE turns SET state = 'completed', ended_at = 1 WHERE session_id = 's_chat'").run();
    expect(await add(token, {})).toMatchObject({ ok: false, code: 'unauthorized' });
  });
});

describe('Telegram owner cron status', () => {
  const owner = { channel: 'telegram', appId: 'telegram:10', conversationId: '7', threadId: '' };
  let view: TelegramCron;
  let changes: number;
  function configure(permission: 'read' | 'dispatch') {
    changes = 0;
    view = new TelegramCron(service, owner.appId, owner.conversationId, permission, () => changes++);
    tokens = new CronTokens({ db: h.db, telegramReads: (key) => view.allows(key) });
    api = new CronApi({ db: h.db, service, tokens, appId: 'cli_app', changed: () => { changes++; },
      telegramCommand: view.agent.bind(view) });
  }
  beforeEach(() => configure('read'));
  function job() {
    const r = service.add({ schedule: 'every 1h', role: 'worker', prompt: 'private text', delivery: null,
      createdBy: 'session:s_chat', createdVia: {} });
    if (!r.ok) throw new Error(r.message);
    return r.job;
  }

  it('reads full job details and history with known secrets masked, including jobs delivering to Lark', async () => {
    const secret = 'known-token-fixture';
    const token = chatTurn(true, 's_chat', 'default', owner);
    const r = service.add({ schedule: 'every 1h', role: 'worker', prompt: 'review ' + secret, name: 'daily ' + secret,
      script: 'echo ' + secret, delivery: { channel: 'lark', account: 'cli_app', chat: 'oc_owner', thread: '', root: null },
      createdBy: 'operator:alice', createdVia: {} });
    if (!r.ok) throw new Error(r.message);
    const { jobId, schedule, tz, nextRunAt } = r.job;
    let slot = nextRunAt!;
    for (let i = 0; i < 6; i++) {
      const next = slot + 3_600_000;
      const f = startFire(h.db, { jobId, schedule, tz, slot, trigger: 'schedule', scheduledAt: slot, next, maxRunning: 2 }, slot);
      if (!f.ok) throw new Error(f.message);
      endFire(h.db, { fireId: f.fire.fireId, outcome: 'posted', message: false, result: 'result ' + secret,
        error: 'detail ' + secret }, slot + 10);
      slot = next;
    }
    addSecrets([secret]);
    const query = (offset: number) => api.handle({ cron: 'show', token, input: { job_id: jobId, offset } });
    const info = await query(0);
    expect(info).toMatchObject({ job: { role: 'worker', name: 'daily ••••', script: 'echo ••••', prompt: 'review ••••',
      delivery: { channel: 'lark' } }, total_fires: 6, next_offset: 5 });
    expect(JSON.stringify(info)).not.toContain(secret);
    expect(await query(5)).toMatchObject({ next_offset: null, fires: [{ result: 'result ••••', error: 'detail ••••' }] });
    expect(await api.handle({ cron: 'run', token, input: { job_id: jobId, turn: 't_1' } })).toMatchObject({ ok: false });
    expect(changes).toBe(0);
  });

  it('enforces turn-bound dispatch, role and field restrictions and server-side retry receipts', async () => {
    configure('dispatch');
    const token = chatTurn(true, 's_chat', 'default', owner);
    const call = (cron: string, input: object) => api.handle({ cron, token, input });
    const create = { schedule: 'every 1h', role: 'worker', prompt: 'scan', turn: 't_1' };
    for (const extra of [{ turn: 't_old' }, { script: 'echo' }, { workspace: 'other' }, { role: 'careful' },
      { chat: 'oc_chat' }, { delivery: null }, { key: '' }, { created_by: 'lark:user' }]) {
      expect(await call('add', { ...create, ...extra })).toMatchObject({ ok: false });
    }
    const result = await call('add', create);
    if (!result.ok) throw new Error(result.message);
    expect(await call('add', create)).toMatchObject({ existing: true, job_id: result.job_id });
    expect(await call('add', { ...create, prompt: 'different' })).toMatchObject({ code: 'key_conflict' });
    expect(await call('add', { ...create, key: 'second' })).toMatchObject({ ok: true, existing: false });
    expect(service.list()).toHaveLength(2);
    const unattended = tokens.mintFire(7, String(result.job_id));
    expect(await api.handle({ cron: 'list', token: unattended, input: {} })).toMatchObject({ ok: true, jobs: [] });
    const action = { turn: 't_1', job_id: result.job_id };
    for (const command of ['edit', 'remove', 'delete']) expect(await call(command, action)).toMatchObject({ ok: false });
    expect(await call('run', { ...action, script: 'echo' })).toMatchObject({ ok: false });
    expect(await call('run', action)).toMatchObject({ ok: true, run_requested: true });
    expect(await call('run', action)).toMatchObject({ ok: true, existing: true });
    expect(changes).toBe(3);
    setTurnState(h.db, 's_chat', 't_1', 'completed');
    createTurn(h.db, { sessionId: 's_chat', turnId: 't_2', generation: 0, idempotencyKey: 'k2' }, NOW);
    setTurnState(h.db, 's_chat', 't_2', 'running');
    tokens.turnSubmitted('s_chat', 'k2', true);
    expect(await call('pause', action)).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(await call('pause', { ...action, turn: 't_2' })).toMatchObject({ ok: true, state: 'paused' });
    const d = service.list()[0]!.delivery!;
    expect(view.canDeliver(d)).toBe(true);
    expect(view.canDeliver({ ...d, chat: '8' })).toBe(false);
    expect(view.canDeliver({ ...d, account: 'telegram:99' })).toBe(false);
  });

  it('requires the right channel, bot, owner, active turn and newest token', async () => {
    for (const key of [KEY, { ...owner, appId: 'telegram:99' }, { ...owner, conversationId: '-7' },
      { ...owner, conversationId: '8' }]) {
      expect(view.query(key, 'list', {})).toMatchObject({ ok: false, code: 'unauthorized' });
      if (key.channel === 'telegram') expect(tokens.envFor('s_chat', key)).toBeUndefined();
    }
    const token = chatTurn(false, 's_chat', 'default', owner);
    expect(tokens.lookup(token)).toBeUndefined();
    tokens.turnSubmitted('s_chat', 'k1', true);
    expect(tokens.lookup(token)).toBeDefined();
    const newer = tokens.envFor('s_chat', owner)!.MT_CRON_TOKEN!;
    expect(tokens.lookup(token)).toBeUndefined();
    expect(tokens.lookup(newer)).toBeDefined();
    setTurnState(h.db, 's_chat', 't_1', 'awaiting_approval');
    expect(tokens.lookup(newer)).toBeUndefined();
  });

  it('rejects socket mutations including jobs owned by the session, invalid selectors and scope overrides', async () => {
    const token = chatTurn(true, 's_chat', 'default', owner);
    const job_id = job().jobId;
    for (const cron of ['pause', 'remove', 'run', 'resume', 'edit', 'add']) {
      expect(await api.handle({ cron, token, input: cron === 'add' ? { schedule: 'every 1h', prompt: 'x' } : { job_id } }))
        .toMatchObject({ ok: false });
    }
    for (const input of [{ job_id }, { offset: -1 }, { chat: 'oc_other' }, { offset: null }, { role: 'x' }]) {
      expect(await api.handle({ cron: 'list', token, input })).toMatchObject({ ok: false });
    }
    expect(service.list()).toMatchObject([{ jobId: job_id, state: 'active' }]);
    expect(changes).toBe(0);
  });

  it('distinguishes live work from a later skipped slot without exposing run output in listings', async () => {
    const token = chatTurn(true, 's_chat', 'default', owner);
    const { jobId, schedule, tz, nextRunAt } = job();
    const slot = nextRunAt!;
    const next = slot + 3_600_000;
    const expected = { jobId, schedule, tz, trigger: 'schedule' } as const;
    expect(startFire(h.db, { ...expected, slot, scheduledAt: slot, next, maxRunning: 2 }, slot).ok).toBe(true);
    expect(skipFire(h.db, { ...expected, slot: next, scheduledAt: next, next: next + 3_600_000,
      outcome: 'skipped_running', error: 'private error' }, next).ok).toBe(true);
    const result = await api.handle({ cron: 'status', token, input: { job_id: jobId } });
    expect(result).toMatchObject({ ok: true, jobs: [{ job_id: jobId, running: true, state: 'active',
      latest_outcome: 'skipped_running', started_at: expect.any(String), next_run_at: expect.any(String) }] });
    expect(JSON.stringify(result)).not.toMatch(/private error|session|result|error|script|delivery/);
    expect(changes).toBe(0);
  });

  it('pages by stable IDs, reports paused and requested runs, and hides removed jobs', () => {
    const jobs = Array.from({ length: 12 }, () => job());
    const [first, second, third] = jobs;
    expect(service.pause(first!.jobId).ok).toBe(true);
    expect(service.run(second!.jobId).ok).toBe(true);
    expect(service.remove(third!.jobId).ok).toBe(true);
    expect(view.query(owner, 'show', { job_id: first!.jobId })).toMatchObject({ job: { state: 'paused', next_run_at: null } });
    expect(view.query(owner, 'status', { job_id: second!.jobId })).toMatchObject({ jobs: [{ running: false, run_requested_at: expect.any(String) }] });
    expect(view.query(owner, 'status', { job_id: third!.jobId })).toEqual(view.query(owner, 'status', { job_id: 'c_missing' }));
    expect(view.query(owner, 'status', {})).toMatchObject({ next_offset: 10 });
    const last = view.query(owner, 'list', { offset: 10 });
    expect(last.ok && 'jobs' in last && last.jobs.length).toBe(1);
    expect(last).toMatchObject({ next_offset: null });
  });
});

describe("a fire's agent", () => {
  it('lists its job’s chat’s jobs, and is refused add, pause and remove', async () => {
    const r = service.add({ schedule: 'every 1h', role: 'worker', prompt: 'x', delivery: { channel: 'lark', account: 'cli_app', chat: 'oc_team', thread: '', root: null }, createdBy: 'operator:alice', createdVia: { kind: 'operator' } });
    const jobId = r.ok ? r.job.jobId : '';
    const token = tokens.mintFire(1, jobId);
    expect(await add(token, {})).toMatchObject({ ok: false, code: 'in_cron_fire' });
    expect(await api.handle({ cron: 'pause', token, input: { job_id: jobId } })).toMatchObject({ ok: false, code: 'not_yours' });
    expect(await api.handle({ cron: 'list', token, input: {} })).toMatchObject({ ok: true, jobs: [{ job_id: jobId }] });
  });
});

describe("a board run's agent", () => {
  function run(): { runId: string; token: string; taskId: string } {
    const task = newTask(h.db, { assignee: { kind: 'role', name: 'worker' } });
    const token = mintToken();
    const r = claim(h.db, { taskId: task.taskId, claimant: claimantFor(h.db, task.taskId), tokenHash: hashToken(token), workspaces: WORKSPACES }, NOW);
    if (!r.ok) throw new Error(r.message);
    return { runId: r.run.runId, token, taskId: task.taskId };
  }

  it("adds a job as its own role, delivering to its task's first subscription, and run_superseded once the run is over", async () => {
    const { runId, token } = run();
    const r = await add(token, {}, runId);
    expect(r).toMatchObject({ ok: true, created_by: `run:${runId}` });
    expect(getJob(h.db, (r as unknown as { job_id: string }).job_id)).toMatchObject({ role: 'worker', delivery: { channel: 'lark', account: 'cli_app', chat: 'oc_chat', thread: '', root: null } });
    expect(await add(token, {}, 'r_other')).toMatchObject({ ok: false, code: 'unauthorized' });
    h.db.prepare("UPDATE kanban_runs SET outcome = 'superseded' WHERE run_id = ?").run(runId);
    expect(await add(token, {}, runId)).toMatchObject({ ok: false, code: 'run_superseded' });
  });

  it('adds a job delivering nowhere for a task nobody follows, and says so', async () => {
    const { runId, token, taskId } = run();
    h.db.prepare('DELETE FROM kanban_subscriptions WHERE task_id = ?').run(taskId);
    expect(await add(token, {}, runId)).toMatchObject({ ok: true, delivery: 'none' });
  });
});

describe('the socket handler', () => {
  it('tells the envelopes apart: cron_off and kanban_off when either is off, unauthorized for an unknown token', async () => {
    const board = new WorkerApi({ db: h.db, service: new KanbanService({ db: h.db, roles: new Map(), workspaces: WORKSPACES }) });
    const cronOnly = new SocketHandler({ cron: (r) => api.handle(r), nudged: () => undefined });
    const boardOnly = new SocketHandler({ board: (r) => board.handle(r), nudged: () => undefined });
    expect(await cronOnly.handle({ run: 'r_1', token: mintToken(), command: 'show', input: {} })).toMatchObject({ ok: false, code: 'kanban_off' });
    expect(await boardOnly.handle({ cron: 'list', token: mintToken(), input: {} })).toMatchObject({ ok: false, code: 'cron_off' });
    expect(await cronOnly.handle({ cron: 'list', token: mintToken(), input: {} })).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(await cronOnly.handle({ cron: 'list', token: 'short', input: {} })).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(await boardOnly.handle({ run: 'r_1', token: mintToken(), command: 'show', input: {} })).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(await cronOnly.handle({ cron: 'list', token: mintToken(), input: {}, extra: 1 })).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('throttles the nudge once, at the handler, with either feature alone', async () => {
    let asked = 0;
    for (const handler of [new SocketHandler({ cron: (r) => api.handle(r), nudged: () => (asked += 1) }), new SocketHandler({ nudged: () => (asked += 1) })]) {
      for (let i = 0; i < 3; i += 1) expect(await handler.handle({ nudge: true })).toEqual({ ok: true });
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(asked).toBe(2);
  });
});
