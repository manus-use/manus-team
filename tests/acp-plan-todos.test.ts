import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRun } from '../src/db/kanban-read.js';
import type { RunRow } from '../src/kanban/types.js';
import { addSecrets, clearSecrets } from '../src/secrets.js';
import { settle } from './helpers/db.js';
import { dispatchHarness, reportComplete, type DispatchHarness } from './helpers/dispatch.js';
import type { TurnControl } from './helpers/driver.js';

/**
 * An ACP agent's plan as a board run's todo list: each `plan` update it sends in
 * the run's session is recorded as the run's list, as the todo hook records a
 * bytesec agent's, so the run's card and `task show` draw it.
 */

const open: DispatchHarness[] = [];

function harness(): DispatchHarness {
  const h = dispatchHarness();
  open.push(h);
  return h;
}

beforeEach(() => clearSecrets());
afterEach(() => {
  clearSecrets();
  while (open.length > 0) open.pop()?.close();
});

function runIn(h: DispatchHarness, ctl: TurnControl): RunRow {
  const run = getRun(h.t.db, ctl.env?.['MT_KANBAN_RUN'] ?? '');
  if (run === undefined) throw new Error('a turn with no run');
  return run;
}

/** An ACP `plan` update, as the driver hands it on. */
function plan(ctl: TurnControl, entries: unknown[]): void {
  ctl.emit({ kind: 'plan', raw: { sessionUpdate: 'plan', entries } });
}

async function drain(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await settle();
}

describe("an ACP agent's plan", () => {
  it('becomes the run’s todo list, the latest replacing the one before', async () => {
    const h = harness();
    h.create({ workspace: 'web' });
    let runId = '';
    h.driver('implementer').scripts.push(async (ctl) => {
      runId = runIn(h, ctl).runId;
      plan(ctl, [
        { content: 'Read the code', priority: 'medium', status: 'in_progress' },
        { content: 'Fix it', priority: 'high', status: 'pending' },
      ]);
      await drain();
      expect(getRun(h.t.db, runId)?.todos).toEqual([
        { content: 'Read the code', status: 'in_progress' },
        { content: 'Fix it', status: 'pending' },
      ]);
      plan(ctl, [
        { content: 'Read the code', priority: 'medium', status: 'completed' },
        { content: 'Fix it', priority: 'high', status: 'in_progress' },
      ]);
      await drain();
      await reportComplete(h, runId, 'fixed');
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();
    expect(getRun(h.t.db, runId)?.todos).toEqual([
      { content: 'Read the code', status: 'completed' },
      { content: 'Fix it', status: 'in_progress' },
    ]);
  });

  it('is masked and cut as the hook’s list is, its first 20 entries kept and empty ones left out', async () => {
    const h = harness();
    addSecrets(['sk-plan-secret-1234567890']);
    h.create({ workspace: 'web' });
    let runId = '';
    h.driver('implementer').scripts.push(async (ctl) => {
      runId = runIn(h, ctl).runId;
      const many = Array.from({ length: 25 }, (_, i) => ({ content: `step ${i}`, status: 'pending' }));
      plan(ctl, [
        { content: 'use sk-plan-secret-1234567890 now', status: 'in_progress' },
        { content: '   ', status: 'pending' },
        { content: 'odd status', status: 'thinking' },
        'not an entry',
        ...many,
      ]);
      await drain();
      await reportComplete(h, runId, 'done');
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();
    const todos = getRun(h.t.db, runId)?.todos ?? [];
    expect(todos).toHaveLength(20);
    expect(todos[0]?.content).not.toContain('sk-plan-secret-1234567890');
    expect(todos[1]).toEqual({ content: 'odd status', status: 'pending' });
    expect(todos[2]).toEqual({ content: 'step 0', status: 'pending' });
  });

  it('leaves the list as it is for a plan with no entries list, or one with only control characters', async () => {
    const h = harness();
    h.create({ workspace: 'web' });
    let runId = '';
    h.driver('implementer').scripts.push(async (ctl) => {
      runId = runIn(h, ctl).runId;
      plan(ctl, [{ content: 'Read the code', status: 'in_progress' }]);
      await drain();
      ctl.emit({ kind: 'plan', raw: { sessionUpdate: 'plan' } });
      ctl.emit({ kind: 'plan', raw: { sessionUpdate: 'plan', entries: 'nope' } });
      plan(ctl, [{ content: 'Fix it', status: 'pending' }, { content: '\u0007\u0000', status: 'pending' }]);
      await drain();
      await reportComplete(h, runId, 'done');
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();
    expect(getRun(h.t.db, runId)?.todos).toEqual([{ content: 'Fix it', status: 'pending' }]);
  });

  it('is let go once its run has ended', async () => {
    const h = harness();
    h.create({ workspace: 'web' });
    let runId = '';
    let sessionId = '';
    h.driver('implementer').scripts.push(async (ctl) => {
      const run = runIn(h, ctl);
      runId = run.runId;
      sessionId = run.sessionId ?? '';
      plan(ctl, [{ content: 'Read the code', status: 'completed' }]);
      await drain();
      await reportComplete(h, runId, 'done');
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();
    h.dispatcher.plan(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'late', status: 'pending' }] });
    expect(getRun(h.t.db, runId)?.todos).toEqual([{ content: 'Read the code', status: 'completed' }]);
  });

  it('is let go in a session that is no open run’s', () => {
    const h = harness();
    expect(() => h.dispatcher.plan('s_chat', { sessionUpdate: 'plan', entries: [{ content: 'x', status: 'pending' }] })).not.toThrow();
  });
});
