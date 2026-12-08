import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventsOf, getRun } from '../src/db/kanban-read.js';
import { KanbanService } from '../src/kanban/service.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';
import { ManualClock, testDb, type TestDb } from './helpers/db.js';
import { DEFAULT_ROLES } from './helpers/dispatch.js';
import { ALICE, VIA, WORKSPACES } from './helpers/kanban.js';

/**
 * A run's todo list, as its hook relays it (hook nudges spec §3.3, §3.5):
 * masked, collapsed and cut by the service, stored as the run's latest by its
 * one writer, with no event.
 */

let t: TestDb;
let service: KanbanService;

beforeEach(() => {
  clearSecrets();
  t = testDb();
  service = new KanbanService({ db: t.db, roles: new Map(DEFAULT_ROLES.map((r) => [r.name, r])), workspaces: WORKSPACES, clock: new ManualClock() });
});
afterEach(() => {
  clearSecrets();
  t.close();
});

function started(): { runId: string; taskId: string } {
  const task = service.create({ title: 'a task', assignee: 'implementer', workspace: 'web', createdBy: ALICE, createdVia: VIA });
  if (!task.ok) throw new Error(task.message);
  const claimed = service.claim(task.task.taskId);
  if (!claimed.ok) throw new Error(claimed.message);
  return claimed.run;
}

describe('recordTodos', () => {
  it("stores the list as the run's latest, replacing the one before, and writes no event", () => {
    const run = started();
    const before = eventsOf(t.db, run.taskId).length;
    expect(service.recordTodos(run.runId, [{ content: 'Read the test', status: 'in_progress' }])).toEqual({ ok: true, recorded: true });
    expect(
      service.recordTodos(run.runId, [
        { content: 'Read the test', status: 'completed' },
        { content: 'Fix the parser', status: 'in_progress' },
        { content: 'Run the suite', status: 'pending' },
        { content: 'Tell Bob', status: 'cancelled' },
      ]),
    ).toEqual({ ok: true, recorded: true });
    expect(getRun(t.db, run.runId)?.todos).toEqual([
      { content: 'Read the test', status: 'completed' },
      { content: 'Fix the parser', status: 'in_progress' },
      { content: 'Run the suite', status: 'pending' },
      { content: 'Tell Bob', status: 'cancelled' },
    ]);
    expect(eventsOf(t.db, run.taskId)).toHaveLength(before);
  });

  it("masks each item first, withholds a secret's trailing prefix, collapses whitespace, and cuts at 200 code points", () => {
    addSecrets(['sk-live-0123456789']);
    const run = started();
    const long = `${'🙂'.repeat(150)}${'x'.repeat(100)}`;
    service.recordTodos(run.runId, [
      { content: 'use sk-live-0123456789 for the call', status: 'pending' },
      { content: '  deploy\n\twith   sk-live-01', status: 'pending' },
      { content: 'tab\u0007bell', status: 'pending' },
      { content: long, status: 'pending' },
    ]);
    const todos = getRun(t.db, run.runId)?.todos ?? [];
    expect(todos.map((i) => i.content)).toEqual([`use ${MASK} for the call`, 'deploy with', 'tabbell', `${'🙂'.repeat(150)}${'x'.repeat(50)}`]);
    expect(Array.from(todos[3]?.content ?? '')).toHaveLength(200);
  });

  it('trims before the cut and after it: leading spaces take none of the 200, and a cut at a space leaves none', () => {
    const run = started();
    service.recordTodos(run.runId, [
      { content: `  ${'a'.repeat(199)}  ${'b'.repeat(10)}`, status: 'pending' },
      { content: `   ${'c'.repeat(205)}`, status: 'pending' },
    ]);
    const todos = getRun(t.db, run.runId)?.todos;
    expect(todos?.[0]?.content).toBe('a'.repeat(199));
    expect(todos?.[1]?.content).toBe('c'.repeat(200));
  });

  it('clears the list with an empty one on an open run', () => {
    const run = started();
    service.recordTodos(run.runId, [{ content: 'Read the test', status: 'in_progress' }]);
    expect(service.recordTodos(run.runId, [])).toEqual({ ok: true, recorded: true });
    expect(getRun(t.db, run.runId)?.todos).toEqual([]);
  });

  it('stores a status it does not know as pending', () => {
    const run = started();
    service.recordTodos(run.runId, [
      { content: 'a', status: 'blocked' },
      { content: 'b', status: '' },
      { content: 'c', status: 'completed' },
    ]);
    expect(getRun(t.db, run.runId)?.todos?.map((i) => i.status)).toEqual(['pending', 'pending', 'completed']);
  });

  it('refuses an unknown run and a closed one', () => {
    expect(service.recordTodos('r_nobody', [])).toMatchObject({ ok: false, code: 'not_found' });
    const run = started();
    const ended = service.endRun(run.runId, { outcome: 'failed', error: 'boom', hadSideEffects: false });
    expect(ended.ok).toBe(true);
    expect(service.closeRun(run.runId).ok).toBe(true);
    expect(service.recordTodos(run.runId, [{ content: 'late', status: 'pending' }])).toMatchObject({ ok: false, code: 'already_closed' });
    expect(getRun(t.db, run.runId)?.todos).toBeNull();
  });
});
