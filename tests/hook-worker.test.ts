import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMt } from '../src/cli/mt.js';
import { getRun } from '../src/db/kanban-read.js';
import { KanbanService } from '../src/kanban/service.js';
import { hashToken, mintToken } from '../src/kanban/token.js';
import type { RunRow } from '../src/kanban/types.js';
import { AGENT_COMMANDS, WORKER_COMMANDS, WORKER_LIMITS, WorkerApi, type WorkerResponse } from '../src/kanban/worker.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
import { ManualClock, testDb, type TestDb } from './helpers/db.js';
import { DEFAULT_ROLES } from './helpers/dispatch.js';
import { ALICE, VIA, WORKSPACES } from './helpers/kanban.js';

/**
 * The hooks\' two worker commands (hook nudges spec §3.3): scoped by the run\'s
 * token like the rest, strict about their input, starting no dispatcher pass,
 * and hidden from agents: not in any usage, and unknown when typed by hand.
 */

let t: TestDb;
let service: KanbanService;
let changes: number;
let asked: Array<{ runId: string; attempt: number }>;
let answer: string | undefined;

function api(withHook = true): WorkerApi {
  return new WorkerApi({
    db: t.db,
    service,
    changed: () => (changes += 1),
    ...(withHook
      ? {
          stopHook: (run: RunRow, attempt: number) => {
            asked.push({ runId: run.runId, attempt });
            return answer;
          },
        }
      : {}),
  });
}

function started(workspace = 'web'): { run: RunRow; token: string; ask(command: string, input: unknown, a?: WorkerApi): Promise<WorkerResponse> } {
  const task = service.create({ title: 'a task', assignee: 'implementer', workspace, createdBy: ALICE, createdVia: VIA });
  if (!task.ok) throw new Error(task.message);
  const token = mintToken();
  const claimed = service.claim(task.task.taskId, { tokenHash: hashToken(token) });
  if (!claimed.ok) throw new Error(claimed.message);
  const run = claimed.run;
  return { run, token, ask: (command, input, a = api()) => a.handle({ run: run.runId, token, command, input }) };
}

beforeEach(() => {
  clearSecrets();
  t = testDb();
  service = new KanbanService({ db: t.db, roles: new Map(DEFAULT_ROLES.map((r) => [r.name, r])), workspaces: WORKSPACES, clock: new ManualClock() });
  changes = 0;
  asked = [];
  answer = undefined;
});
afterEach(() => {
  clearSecrets();
  t.close();
});

describe('hook-stop', () => {
  it('asks the stop hook with the run and the attempt, and answers its text as inject, or nothing', async () => {
    const r = started();
    expect(await r.ask('hook-stop', { stop_attempt: 1 })).toEqual({ ok: true });
    answer = 'Report now.';
    expect(await r.ask('hook-stop', { stop_attempt: 2 })).toEqual({ ok: true, inject: 'Report now.' });
    expect(asked).toEqual([
      { runId: r.run.runId, attempt: 1 },
      { runId: r.run.runId, attempt: 2 },
    ]);
    // Without the dependency, as before the dispatcher is wired: no inject.
    expect(await r.ask('hook-stop', { stop_attempt: 1 }, api(false))).toEqual({ ok: true });
    expect(changes).toBe(0);
  });

  it('takes a whole number, 0 or more, and nothing else', async () => {
    const r = started();
    expect(await r.ask('hook-stop', {})).toEqual({ ok: false, code: 'invalid', message: 'hook-stop needs stop_attempt, as a whole number' });
    expect(await r.ask('hook-stop', { stop_attempt: null })).toMatchObject({ ok: false, code: 'invalid' });
    for (const bad of [-1, 1.5, '1', 2 ** 53, true]) {
      expect(await r.ask('hook-stop', { stop_attempt: bad }), String(bad)).toEqual({ ok: false, code: 'invalid', message: 'stop_attempt is a whole number, 0 or more' });
    }
    expect(await r.ask('hook-stop', { stop_attempt: 0 })).toEqual({ ok: true });
    expect(await r.ask('hook-stop', { stop_attempt: 1, message: 'done' })).toMatchObject({
      ok: false,
      code: 'invalid',
      message: 'hook-stop takes no field "message" (it takes stop_attempt)',
    });
    expect(asked).toEqual([{ runId: r.run.runId, attempt: 0 }]);
  });

  it("refuses another run\'s token, and a run the board has decided", async () => {
    const a = started();
    const b = started('api');
    expect(await api().handle({ run: a.run.runId, token: b.token, command: 'hook-stop', input: { stop_attempt: 1 } })).toMatchObject({
      ok: false,
      code: 'unauthorized',
    });
    const stopped = service.stop(a.run.taskId, ALICE);
    expect(stopped.ok).toBe(true);
    expect(await a.ask('hook-stop', { stop_attempt: 1 })).toMatchObject({ ok: false, code: 'run_superseded' });
    expect(asked).toEqual([]);
  });
});

describe('hook-todo', () => {
  it('stores the list through the service, masked, and answers ok with nothing else, starting no pass', async () => {
    addSecrets(['sk-live-0123456789']);
    const r = started();
    const todos = [
      { content: 'Read  the\nfailing test', status: 'completed' },
      { content: 'call with sk-live-0123456789', status: 'in_progress' },
      { content: 'Run the suite', status: 'later' },
    ];
    expect(await r.ask('hook-todo', { todos })).toEqual({ ok: true });
    expect(getRun(t.db, r.run.runId)?.todos).toEqual([
      { content: 'Read the failing test', status: 'completed' },
      { content: `call with ${MASK}`, status: 'in_progress' },
      { content: 'Run the suite', status: 'pending' },
    ]);
    expect(changes).toBe(0);
  });

  it('takes at most 20 items, each exactly {content, status} as text within their sizes', async () => {
    const r = started();
    const item = (over: Record<string, unknown> = {}) => ({ content: 'x', status: 'pending', ...over });
    const refusals: Array<[unknown, string, string]> = [
      [undefined, 'invalid', 'hook-todo needs todos, as a list'],
      ['a list', 'invalid', 'todos is a list of {content, status}'],
      [Array.from({ length: 21 }, () => item()), 'too_large', 'todos has 21 items; at most 20'],
      [[item(), 'x'], 'invalid', 'todos item 2 is an object of exactly content and status, both text'],
      [[item({ priority: 'high' })], 'invalid', 'todos item 1 is an object of exactly content and status, both text'],
      [[{ content: 'x' }], 'invalid', 'todos item 1 is an object of exactly content and status, both text'],
      [[item({ status: 1 })], 'invalid', 'todos item 1 is an object of exactly content and status, both text'],
      [[item({ content: 'é'.repeat(4001) })], 'too_large', `todos item 1\'s content is 8002 bytes; at most ${WORKER_LIMITS.todoContent}`],
      [[item({ status: 's'.repeat(257) })], 'too_large', `todos item 1\'s status is 257 bytes; at most ${WORKER_LIMITS.name}`],
    ];
    for (const [todos, code, message] of refusals) {
      const input = todos === undefined ? {} : { todos };
      expect(await r.ask('hook-todo', input), message).toEqual({ ok: false, code, message });
    }
    expect(await r.ask('hook-todo', { todos: [], extra: 1 })).toMatchObject({ ok: false, code: 'invalid', message: 'hook-todo takes no field "extra" (it takes todos)' });
    expect(getRun(t.db, r.run.runId)?.todos).toBeNull();
    // Twenty items at the most, each at its size, are taken.
    const most = Array.from({ length: 20 }, () => item({ content: 'x'.repeat(WORKER_LIMITS.todoContent), status: 's'.repeat(WORKER_LIMITS.name) }));
    expect(await r.ask('hook-todo', { todos: most })).toEqual({ ok: true });
    expect(getRun(t.db, r.run.runId)?.todos).toHaveLength(20);
  });

  it("refuses another run\'s token", async () => {
    const a = started();
    const b = started('api');
    expect(
      await api().handle({ run: a.run.runId, token: b.token, command: 'hook-todo', input: { todos: [{ content: 'x', status: 'pending' }] } }),
    ).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(getRun(t.db, a.run.runId)?.todos).toBeNull();
  });
});

describe('hidden from agents', () => {
  async function mt(argv: string[], env: Record<string, string>): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runMt(argv, {
      env,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      stdinIsTTY: false,
      stdin: async () => Buffer.from('{"stop_attempt": 1}'),
    });
    return { code, out, err };
  }
  const RUN = { MT_KANBAN_RUN: 'r_1', MT_KANBAN_TOKEN: 'tok', MT_KANBAN_SOCKET: '/nowhere.sock' };

  it('lists the two as worker commands, and as no agent command', () => {
    expect(WORKER_COMMANDS).toContain('hook-stop');
    expect(WORKER_COMMANDS).toContain('hook-todo');
    expect(AGENT_COMMANDS).toEqual(WORKER_COMMANDS.filter((c) => c !== 'hook-stop' && c !== 'hook-todo'));
  });

  it('names neither in the worker\'s unknown command, while the worker hears both', async () => {
    const r = started();
    const unknown = await r.ask('finish', {});
    expect(unknown).toMatchObject({ ok: false, code: 'unknown_command' });
    expect(JSON.stringify(unknown)).not.toContain('hook');
    expect(await r.ask('hook-todo', { todos: [] })).toEqual({ ok: true });
  });

  it('answers either typed by hand as an unknown command, in a run and out of one, and neither is in any usage', async () => {
    for (const command of ['hook-stop', 'hook-todo']) {
      const inRun = await mt(['kanban', command], RUN);
      expect(inRun.code).toBe(2);
      expect(JSON.parse(inRun.out[0] ?? '')).toMatchObject({ ok: false, code: 'unknown_command' });
      expect(inRun.out.join('\n')).not.toContain('hook');
      const outside = await mt(['kanban', command], {});
      expect(outside.code).toBe(2);
      expect(outside.err[0]).toBe(`mt: unknown command: kanban ${command}`);
    }
    const usage = await mt(['help'], {});
    expect(usage.out.join('\n')).toContain('mt kanban <show|');
    expect(usage.out.join('\n')).not.toContain('hook');
  });
});
