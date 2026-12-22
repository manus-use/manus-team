import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate, openDb, type Db } from '../src/db/open.js';
import { SCHEMA_DIR } from './helpers/db.js';
import { mtFixture, type MtFixture } from './helpers/mt.js';
import { newTask } from './helpers/kanban.js';

/** Chat reads and turn-bound dispatch never use the terminal writer.
 * The scoped wake commands have
 * separate real-socket coverage in mt-wake-ask and wake-envelope. */
describe('Kanban operator commands in agent shells', () => {
  let fx: MtFixture;
  let db: Db;
  beforeEach(() => {
    fx = mtFixture();
    db = openDb(join(fx.home, 'team.db'));
    migrate(db, SCHEMA_DIR);
  });
  afterEach(() => {
    db.close();
    fx.cleanup();
  });

  it.each([
    { MT_AGENT_SESSION: 'chat' }, { MT_AGENT_SESSION: 'chat', MT_CRON_TOKEN: 'cron' },
    { MT_KANBAN_CHAT_TOKEN: 'read' }, { MT_WAKE_TOKEN: 'wake' },
    { MT_AGENT_SESSION: 'chat', MT_KANBAN_CHAT_TOKEN: 'read', MT_CRON_TOKEN: 'cron' },
  ])('refuses operator commands before loading any files with %j', async (env) => {
    const id = newTask(db).taskId;
    const changes = () => db.pragma('data_version', { simple: true });
    const before = changes();
    for (const argv of [
      ['task', 'new', 'x'], ['task', 'new', 'x', '--wake'], ['task', 'wake', id, 'off'],
      ['task', 'wake', id, 'on'], ['task', 'assign', id, 'worker'], ['task', 'stop', id],
      ['task', 'comment', id, 'test'], ['task', 'archive', id], ['task', 'link', id, id],
      ['task', 'worktree', id], ['workflow', 'start', 'brief'], ['workflow', 'apply', 'missing.json'],
      ['workflow', 'archive', 'w_1'], ['workflow', 'reconcile', 'w_1'], ['board', 'use', 'test'],
      ['board', 'archive', 'test'], ['board', 'set', 'test', '--max-running', '2'], ['task', 'new', 'x', '--board', 'test'],
      ['board', 'create', 'test'], ['gate', 'add', id, 'true'], ['gate', 'list', id], ['people'],
    ]) {
      const r = await fx.run(['kanban', ...argv], { env });
      expect(r.code, argv.join(' ')).toBe(1);
      expect(r.err).toContain("operator's command");
    }
    expect(changes()).toEqual(before);
    expect(db.prepare('select count(*) as n from kanban_tasks').get()).toEqual({ n: 1 });
  });

  it('keeps dispatch separate from workers, cron fires, wake-only shells and ordinary terminals', async () => {
    const id = newTask(db).taskId;
    const before = db.pragma('data_version', { simple: true });
    const args = ['kanban', 'task', 'comment', id, 'test', '--turn', 't_1', '--json'];
    for (const env of [
      { MT_AGENT_SESSION: 'chat' }, { MT_WAKE_TOKEN: 'wake' },
      { MT_KANBAN_RUN: 'r_1', MT_KANBAN_CHAT_TOKEN: 'read' }, { MT_CRON_FIRE: 'fire', MT_KANBAN_CHAT_TOKEN: 'read' },
    ]) {
      const r = await fx.run(args, { env });
      expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: 'operator_command' });
    }
    expect((await fx.run(args)).code).toBe(2);
    expect(db.pragma('data_version', { simple: true })).toBe(before);
  });

  it('never substitutes the local operator if the socket cannot answer', async () => {
    for (const token of ['', 'read']) {
      const env = { MT_AGENT_SESSION: 's_1', MT_KANBAN_CHAT_TOKEN: token, MT_KANBAN_SOCKET: join(fx.root, 'gone') };
      for (const args of [
        ['task', 'list'],
        ['task', 'new', 'Draft', '--assignee', 'worker', '--turn', 't_1'],
        ['workflow', 'start', 'weekly', '--turn=t_1'],
        ['task', 'comment', 'k_1', 'hello', '--turn=t_1'],
      ]) {
        const r = await fx.run(['kanban', ...args], { env });
        expect(r.code).toBe(1);
        expect(JSON.parse(r.out)).toMatchObject({ ok: false, code: 'unreachable' });
      }
    }
  });
});
