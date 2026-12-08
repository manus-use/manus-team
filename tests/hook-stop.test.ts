import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRun, runsOf } from '../src/db/kanban-read.js';
import type { GateExit } from '../src/kanban/gates.js';
import type { RunRow } from '../src/kanban/types.js';
import type { Role } from '../src/roles.js';
import { clearSecrets } from '../src/secrets.js';
import { settle } from './helpers/db.js';
import { dispatchHarness, reportComplete, role, until, type DispatchHarness, type HarnessOptions } from './helpers/dispatch.js';
import type { FakeDriver, TurnControl } from './helpers/driver.js';
import { ALICE } from './helpers/kanban.js';

/**
 * The stop hook's answer (hook nudges spec §3.4): a person's fresh comments,
 * else a reminder, given to the agent before its turn ends, from the budget the
 * nudge turns use; and every case in which the turn is let end as it would
 * without the hook.
 */

const open: DispatchHarness[] = [];

function harness(opts: HarnessOptions = {}): DispatchHarness {
  const h = dispatchHarness({ ...opts, settings: { nudgeLimit: 2, ...opts.settings } });
  open.push(h);
  return h;
}

beforeEach(() => clearSecrets());
afterEach(() => {
  clearSecrets();
  while (open.length > 0) open.pop()?.close();
});

/** The implementer, its turns at most `steps` steps, as its agent.maxSteps says. */
function stepped(steps: number): Role {
  const r = role('implementer');
  return { ...r, agent: { ...r.agent, maxSteps: steps } };
}

/** The run a turn is for, as the relay's token names it. */
function runIn(h: DispatchHarness, ctl: TurnControl): RunRow {
  const run = getRun(h.t.db, ctl.env?.['MT_KANBAN_RUN'] ?? '');
  if (run === undefined) throw new Error('a turn with no run');
  return run;
}

/** `n` tool calls, in the session's log before the next step. */
async function calls(ctl: TurnControl, n: number, from = 0): Promise<void> {
  for (let i = from; i < from + n; i += 1) ctl.emit({ kind: 'tool-call', toolCallId: `c${i}`, title: 'Read', status: 'completed', raw: {} });
  for (let i = 0; i < 5; i += 1) await settle();
}

/** The stop hook, asked as the relay asks it, with bytesec's attempt. */
function stop(h: DispatchHarness, ctl: TurnControl, attempt = 1): string | undefined {
  return h.dispatcher.hookStop(runIn(h, ctl), attempt);
}

/** What each turn of the driver's one runtime was sent. */
const prompts = (d: FakeDriver): string[] => d.lastRuntime?.prompts.map((p) => p.text) ?? [];

const IN_TURN = 'You are about to end your turn without reporting, so your run is not over';
const NUDGE_TURN = 'You ended your turn without reporting, so your run is not over';

describe('the stop hook reminds', () => {
  it('a run about to end its turn without reporting, in the turn, and it reports: one turn, one reminder counted', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 2);
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId, 'tests pass');
      await calls(ctl, 1, 2);
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    const [run] = runsOf(h.t.db, task.taskId);
    expect(run).toMatchObject({ outcome: 'completed', summary: 'tests pass', submissions: 1 });
    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers[0]).toContain('Stop once you have reported.');
    expect(answers[1]).toBeUndefined();
    expect(prompts(d)).toHaveLength(1);
    expect(h.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; reminder 1 of 2 in the turn`);
  });

  it('shares the budget with the nudge turn: one reminder in the turn, the stop after it let through, one nudge turn, then a protocol violation', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web', failureLimit: 1 });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl, 1));
      // It ignores the reminder and stops again at once: bytesec's second stop in a row.
      answers.push(stop(h, ctl, 2));
      ctl.emit({ kind: 'message-chunk', text: 'Planning.' });
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      answers.push(stop(h, ctl, 1));
      ctl.emit({ kind: 'message-chunk', text: 'Still planning.' });
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    const runs = runsOf(h.t.db, task.taskId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      outcome: 'protocol_violation',
      error: 'the run ended its turn without reporting, and again after 2 reminders',
      submissions: 2,
    });
    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers.slice(1)).toEqual([undefined, undefined]);
    const sent = prompts(d);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain(`${NUDGE_TURN} (reminder 2 of 2).`);
    expect(h.notes).toContain(`kanban: run ${runs[0]?.runId} ended its turn without reporting; nudge 2 of 2`);
  });

  it('gives the last reminder in the turn its own last line, and none past nudge_limit', async () => {
    const h = harness({ settings: { nudgeLimit: 1 } });
    const task = h.create({ workspace: 'web', failureLimit: 1 });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl));
      await calls(ctl, 1, 1);
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 1).`);
    expect(answers[0]).toContain('This is the last reminder: a run that ends its turn without reporting is a protocol violation');
    expect(answers[1]).toBeUndefined();
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'protocol_violation', submissions: 1 });
  });

  it('answers a second ask for the same stop with nothing, and a stop after more work again', async () => {
    const h = harness({ settings: { nudgeLimit: 3 } });
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl), stop(h, ctl));
      await calls(ctl, 1, 1);
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers[0]).toContain('(reminder 1 of 3)');
    expect(answers[1]).toBeUndefined();
    expect(answers[2]).toContain('(reminder 2 of 3)');
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 1 });
  });

  it('forwards fresh comments in the turn, using no reminder, and not again', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      expect(h.service.comment(task.taskId, 'Use the staging database.', ALICE, { steers: true }).ok).toBe(true);
      // A run's own comment is not a person's word, and is not forwarded.
      expect(h.service.comment(task.taskId, 'noted', `run:${runIn(h, ctl).runId}`, { steers: true }).ok).toBe(true);
      answers.push(stop(h, ctl));
      await calls(ctl, 1, 1);
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    const [run] = runsOf(h.t.db, task.taskId);
    expect(answers[0]).toContain('People commented on your task while you were working.');
    expect(answers[0]).toContain('Use the staging database.');
    expect(answers[0]).not.toContain('noted');
    expect(answers[1]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers[1]).not.toContain('staging');
    expect(h.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; forwarding 1 comment(s) in the turn`);
    expect(h.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; reminder 1 of 2 in the turn`);
    expect(run).toMatchObject({ outcome: 'completed', submissions: 1 });
  });
});

describe('the stop hook counts steps', () => {
  it('against the limit less 10: tool calls, the in-turn answers before and this stop; a new turn starts again', async () => {
    const h = harness({ roles: [stepped(15)], settings: { nudgeLimit: 3 } });
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 2);
      // 2 calls and this stop: 3 steps, not more than 15 - 10.
      answers.push(stop(h, ctl));
      await calls(ctl, 2, 2);
      // 4 calls, the answer before and this stop: 6 steps.
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      await calls(ctl, 4);
      // The nudge turn's own: 4 calls and this stop, 5 steps.
      answers.push(stop(h, ctl));
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers[0]).toContain(`${IN_TURN} (reminder 1 of 3).`);
    expect(answers[1]).toBeUndefined();
    expect(answers[2]).toContain(`${IN_TURN} (reminder 3 of 3).`);
    expect(prompts(d)[1]).toContain(`${NUDGE_TURN} (reminder 2 of 3).`);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 2 });
  });

  it('never reminds in the turn for a role of 10 steps or fewer, and holds the default of 50 for a role with none', async () => {
    const small = harness({ roles: [stepped(10)] });
    small.create({ workspace: 'web' });
    const answers: Array<string | undefined> = [];
    small.driver('implementer').scripts.push(async (ctl) => {
      answers.push(stop(small, ctl));
      await reportComplete(small, runIn(small, ctl).runId);
      ctl.end('completed');
    });
    small.dispatcher.pass();
    await small.dispatcher.idle();
    expect(answers).toEqual([undefined]);

    const plain = harness();
    plain.create({ workspace: 'web' });
    plain.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 39);
      // 39 calls and this stop: 40, not more than 50 - 10.
      answers.push(stop(plain, ctl));
      await calls(ctl, 1, 39);
      answers.push(stop(plain, ctl));
      await reportComplete(plain, runIn(plain, ctl).runId);
      ctl.end('completed');
    });
    plain.dispatcher.pass();
    await plain.dispatcher.idle();
    expect(answers[1]).toContain(`${IN_TURN} (reminder 1 of 2).`);
    expect(answers[2]).toBeUndefined();
  });
});

describe('the stop hook lets the turn end', () => {
  it('for a second stop in a row, whose reminder comes as a nudge turn instead', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    d.scripts.push(async (ctl) => {
      await calls(ctl, 1);
      answers.push(stop(h, ctl, 2));
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined]);
    expect(prompts(d)[1]).toContain(`${NUDGE_TURN} (reminder 1 of 2).`);
    expect(h.notes.some((n) => n.includes('in the turn'))).toBe(false);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 2 });
  });

  it('for a run that has reported, or that a person stopped, or that passed its runtime and is being cancelled', async () => {
    const h = harness();
    const answers: Array<string | undefined> = [];
    const reported = h.create({ workspace: 'web' });
    const stopped = h.create({ workspace: 'api' });
    const late = h.create({ workspace: 'docs', maxRuntimeS: 60 });
    const d = h.driver('implementer');
    const byTask = new Map<string, (ctl: TurnControl) => Promise<void>>([
      [reported.taskId, async (ctl) => void (await reportComplete(h, runIn(h, ctl).runId))],
      [stopped.taskId, async () => void expect(h.service.stop(stopped.taskId, ALICE).ok).toBe(true)],
      [
        late.taskId,
        async () => {
          h.clock.advance(61_000);
          h.dispatcher.sweep();
        },
      ],
    ]);
    for (let i = 0; i < 3; i += 1) {
      d.scripts.push(async (ctl) => {
        await calls(ctl, 1);
        await byTask.get(runIn(h, ctl).taskId)?.(ctl);
        answers.push(stop(h, ctl));
        ctl.end('completed');
      });
    }

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined, undefined, undefined]);
    expect(runsOf(h.t.db, reported.taskId)[0]?.outcome).toBe('completed');
    expect(runsOf(h.t.db, stopped.taskId)[0]?.outcome).toBe('cancelled');
    expect(runsOf(h.t.db, late.taskId)[0]?.outcome).toBe('timed_out');
    expect(h.notes.some((n) => n.includes('in the turn'))).toBe(false);
  });

  it('for an undecided run whose turn is being cancelled, as when the board refused to record its timeout', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web', maxRuntimeS: 60, failureLimit: 1 });
    const answers: Array<string | undefined> = [];
    h.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 1);
      // The timeout's ending is refused once, so the sweep cancels the turn of a run still undecided.
      vi.spyOn(h.service, 'endRun').mockReturnValueOnce({ ok: false, code: 'invalid', message: 'refused for the test' });
      h.clock.advance(61_000);
      h.dispatcher.sweep();
      expect(getRun(h.t.db, runIn(h, ctl).runId)?.outcome).toBeNull();
      answers.push(stop(h, ctl));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined]);
    const [run] = runsOf(h.t.db, task.taskId);
    expect(h.notes).toContain(`kanban: run ${run?.runId} passed its runtime limit; cancelling its turn`);
    expect(h.notes.some((n) => n.includes('in the turn'))).toBe(false);
  });

  it('once the dispatcher has stopped, and for a run this process has no open entry for', async () => {
    const h = harness();
    h.create({ workspace: 'web' });
    const answers: Array<string | undefined> = [];
    h.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 1);
      const run = runIn(h, ctl);
      answers.push(h.dispatcher.hookStop({ ...run, runId: 'r_someone_else' }, 1));
      answers.push(h.dispatcher.hookStop({ ...run, sessionId: null }, 1));
      answers.push(h.dispatcher.hookStop({ ...run, sessionId: 's_elsewhere' }, 1));
      h.dispatcher.stop();
      answers.push(h.dispatcher.hookStop(run, 1));
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('between turns: no turn in flight', async () => {
    const h = harness();
    const task = h.create({ workspace: 'web' });
    const d = h.driver('implementer');
    const answers: Array<string | undefined> = [];
    // Asked as the dispatcher waits on a report after a turn: the turn is over, the next not sent.
    const settled = h.service.settled.bind(h.service);
    vi.spyOn(h.service, 'settled').mockImplementation(async (taskId: string) => {
      const run = runsOf(h.t.db, taskId)[0];
      if (run !== undefined) answers.push(h.dispatcher.hookStop(run, 1));
      return settled(taskId);
    });
    d.scripts.push((ctl) => {
      ctl.emit({ kind: 'message-chunk', text: 'Planning.' });
      ctl.end('completed');
    });
    d.scripts.push(async (ctl) => {
      await reportComplete(h, runIn(h, ctl).runId);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers.length).toBeGreaterThan(0);
    expect(answers.every((a) => a === undefined)).toBe(true);
    expect(prompts(d)[1]).toContain(`${NUDGE_TURN} (reminder 1 of 2).`);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 2 });
  });

  it('while a report on the task is running its checks', async () => {
    let started = false;
    let release: (exit: Partial<GateExit>) => void = () => undefined;
    const gate = new Promise<Partial<GateExit>>((resolve) => (release = resolve));
    const h = harness({
      roles: [role('default'), role('implementer')],
      checks: {
        workspaceDirs: new Map([['web', '/tmp/ws-web']]),
        env: {},
        runGate: async () => {
          started = true;
          return { exitCode: 0, signal: null, timedOut: false, output: '', ...(await gate) };
        },
        readCommit: async () => ({ commit: null, dirty: true }),
      },
    });
    const task = h.create({ workspace: 'web' });
    expect(h.service.addGate(task.taskId, { command: 'npm test' }, ALICE).ok).toBe(true);
    const answers: Array<string | undefined> = [];
    h.driver('implementer').scripts.push(async (ctl) => {
      await calls(ctl, 1);
      const report = h.service.complete(task.taskId, { kind: 'run', runId: runIn(h, ctl).runId }, { summary: 'done' });
      await until(() => started, 'the gates to run');
      try {
        answers.push(stop(h, ctl));
      } finally {
        release({});
      }
      expect((await report).ok).toBe(true);
      ctl.end('completed');
    });

    h.dispatcher.pass();
    await h.dispatcher.idle();

    expect(answers).toEqual([undefined]);
    expect(runsOf(h.t.db, task.taskId)[0]).toMatchObject({ outcome: 'completed', submissions: 1 });
  });
});
