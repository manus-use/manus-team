import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRun, hasTodos, openRuns, runsOf } from '../src/db/kanban-read.js';
import { migrate, openDb } from '../src/db/open.js';
import { SCHEMA_DIR, testDb, type TestDb } from './helpers/db.js';
import { claimed, newTask } from './helpers/kanban.js';

/**
 * Migration 016 (hook nudges spec §3.5): a run's latest todo list, as JSON, in
 * a nullable column, read by every run read once the database is at 16, and
 * read as none before.
 */

let h: TestDb;
beforeEach(() => {
  h = testDb();
});
afterEach(() => h.close());

describe('migration 016', () => {
  it('is migrated to version 16, kanban_runs with a nullable text column todos', () => {
    expect(Number(h.db.pragma('user_version', { simple: true }))).toBe(16);
    expect(h.db.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 16 });
    expect(hasTodos(h.db)).toBe(true);
    const col = h.db
      .prepare<[], { name: string; type: string; notnull: number; dflt_value: unknown }>(
        "SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('kanban_runs') WHERE name = 'todos'",
      )
      .get();
    expect(col).toEqual({ name: 'todos', type: 'TEXT', notnull: 0, dflt_value: null });
  });

  it('reads a new run with no list, and a stored list as its items, in every run read', () => {
    const run = claimed(h.db, newTask(h.db).taskId);
    expect(getRun(h.db, run.runId)?.todos).toBeNull();
    const list = [
      { content: 'Read the failing test', status: 'completed' },
      { content: 'Fix the parser', status: 'in_progress' },
    ];
    h.db.prepare('UPDATE kanban_runs SET todos = ? WHERE run_id = ?').run(JSON.stringify(list), run.runId);
    expect(getRun(h.db, run.runId)?.todos).toEqual(list);
    expect(runsOf(h.db, run.taskId)[0]?.todos).toEqual(list);
    expect(openRuns(h.db)[0]?.todos).toEqual(list);
  });

  it('reads what is not a list of items as no list, and an unknown status as pending, never throwing', () => {
    const run = claimed(h.db, newTask(h.db).taskId);
    const set = (text: string): void => {
      h.db.prepare('UPDATE kanban_runs SET todos = ? WHERE run_id = ?').run(text, run.runId);
    };
    for (const bad of ['not json', '{"content": "x"}', '[1, 2]', '[{"content": 3, "status": "pending"}]', '[{"status": "pending"}]']) {
      set(bad);
      expect(getRun(h.db, run.runId)?.todos, bad).toBeNull();
    }
    set('[{"content": "Ship it", "status": "blocked"}, {"content": "Tell Bob", "status": "cancelled"}, {"content": "Merge"}]');
    expect(getRun(h.db, run.runId)?.todos).toEqual([
      { content: 'Ship it', status: 'pending' },
      { content: 'Tell Bob', status: 'cancelled' },
      { content: 'Merge', status: 'pending' },
    ]);
  });

  it('migrates a database at version 15, its runs left with no list, and reads one still at 15', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-todos-schema-'));
    try {
      const only = mkdtempSync(join(dir, 'schema-'));
      for (const f of readdirSync(SCHEMA_DIR)) {
        if (/^01[0-5]_.*\.sql$/.test(f) || /^00[1-9]_.*\.sql$/.test(f)) copyFileSync(join(SCHEMA_DIR, f), join(only, f));
      }
      const d = openDb(join(dir, 'team.db'));
      try {
        expect(migrate(d, only)).toBe(15);
        const run = claimed(d, newTask(d).taskId);
        // A database still at 15, as mt opens one the gateway has not migrated yet: its runs read, with no list.
        expect(hasTodos(d)).toBe(false);
        expect(getRun(d, run.runId)).toMatchObject({ runId: run.runId, todos: null });
        expect(migrate(d, SCHEMA_DIR)).toBe(16);
        expect(d.prepare('SELECT todos FROM kanban_runs WHERE run_id = ?').get(run.runId)).toEqual({ todos: null });
        expect(getRun(d, run.runId)).toEqual({ ...run, todos: null });
      } finally {
        d.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
