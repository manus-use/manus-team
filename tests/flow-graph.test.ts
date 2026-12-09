import { describe, expect, it } from 'vitest';
import { dagGraph, flowFor, flowLines, planGraph, statusMark, type FlowStepLine } from '../src/kanban/flow.js';
import type { Plan, Template } from '../src/kanban/routing.js';

/**
 * The flow diagram's adapters (flow diagram spec §3.2): a routed workflow's plan,
 * with `show`'s step lines, and a plain DAG's tasks grouped by step, with their
 * board statuses; the per-task drawing of a DAG that groups into a cycle; and
 * `flowFor`, which picks between them.
 */

const tpl: Template = {
  title: 't',
  body: null,
  assignee: 'worker',
  reviewer: null,
  workspace: null,
  priority: 0,
  contract: {},
  failure_limit: null,
  retry_on_crash: 'always',
  max_runtime_s: null,
  gates: [],
  wake: null,
};

/** Both kinds of `when`, both kinds of fan-out, and a handler two steps route to. */
const PLAN: Plan = {
  format: 1,
  steps: [
    { step: 'find', made: 'start', parents: [], outputs: { hits: { list: 'string', max: 50 } }, on_blocked: { route: 'recover' }, on_gave_up: 'wait', template: tpl },
    { step: 'gate', made: 'decide', parents: ['find'], outputs: {}, on_blocked: 'wait', on_gave_up: { route: 'recover' }, when: [{ step: 'find', state: 'done' }], template: tpl },
    { step: 'each', made: 'decide', parents: ['gate'], outputs: {}, on_blocked: 'wait', on_gave_up: 'wait', for_each: { step: 'find', output: 'hits' }, template: tpl },
    {
      step: 'per',
      made: 'start',
      parents: ['find'],
      outputs: {},
      on_blocked: 'wait',
      on_gave_up: 'wait',
      for_each: { param: 'targets' },
      templates: ['a', 'b', 'c'].map((item) => ({ ...tpl, item })),
    },
    {
      step: 'audit',
      made: 'decide',
      parents: ['each', 'per'],
      outputs: {},
      on_blocked: 'wait',
      on_gave_up: 'wait',
      when: [{ any: [{ step: 'gate', state: 'done' }, { step: 'gate', state: 'skipped' }] }],
      template: tpl,
    },
    { step: 'recover', made: 'route', parents: [], outputs: {}, on_blocked: 'wait', on_gave_up: 'wait', handler: true, template: tpl },
  ],
};

/** A step line as `show` gives it, for the fields the drawing reads. */
const line = (step: string, mark: string, state: string, more: Partial<FlowStepLine> = {}): FlowStepLine => ({ step, mark, state, items: null, done: null, from: null, ...more });

describe("a routed workflow's graph", () => {
  it("gives the steps, not handlers, with ? for either kind of when, ×≤N and ×N, and each handler's routing steps", () => {
    expect(planGraph(PLAN)).toEqual({
      nodes: [
        { name: 'find', marks: [], parents: [] },
        { name: 'gate', marks: ['?'], parents: ['find'] },
        { name: 'each', marks: ['×≤50'], parents: ['gate'] },
        { name: 'per', marks: ['×3'], parents: ['find'] },
        { name: 'audit', marks: ['?'], parents: ['each', 'per'] },
      ],
      handlers: [{ name: 'recover', from: ['find', 'gate'] }],
    });
    expect(flowLines(planGraph(PLAN))).toEqual(['● find', '├─╮', '● │ gate ?', '● │ each ×≤50', '│ ● per ×3', '├─╯', '● audit ?', '↪ recover ◀ find, gate']);
  });

  it("gives show's state marks, a running fan-out's items done, and where its handler was routed from", () => {
    const lines = [
      line('find', '✓', 'done'),
      line('gate', '✓', 'done'),
      line('each', '▶', 'running', { items: 7, done: 3 }),
      line('per', '▶', 'running', { items: 3, done: 1 }),
      line('audit', '⏳', 'waiting'),
      line('recover', '↪', 'routed', { from: 'gate' }),
    ];
    expect(flowLines(planGraph(PLAN, lines))).toEqual([
      '● ✓ find',
      '├─╮',
      '● │ ✓ gate ?',
      '● │ ▶ each ×≤50 3/7',
      '│ ● ▶ per ×3 1/3',
      '├─╯',
      '● ⏳ audit ?',
      '↪ recover ◀ from gate',
    ]);
    // A handler never routed to has no line of its own; a fan-out not running shows no progress.
    const quiet = [line('find', '✓', 'done'), line('gate', '✓', 'done'), line('each', '✓', 'done', { items: 7, done: 7 }), line('per', '⏭', 'skipped', { items: 3, done: 0 }), line('audit', '⏳', 'waiting')];
    expect(flowLines(planGraph(PLAN, quiet))).toEqual([
      '● ✓ find',
      '├─╮',
      '● │ ✓ gate ?',
      '● │ ✓ each ×≤50',
      '│ ● ⏭ per ×3',
      '├─╯',
      '● ⏳ audit ?',
      '· recover ◀ find, gate',
    ]);
  });
});

describe("a plain DAG's graph", () => {
  const tasks = [
    { ref: 'shortlist', parents: [], step: 'shortlist', item: null },
    { ref: 'evaluate:1', parents: ['shortlist'], step: 'evaluate', item: 'acme' },
    { ref: 'evaluate:2', parents: ['shortlist'], step: 'evaluate', item: 'globex' },
    { ref: 'recommend', parents: ['evaluate:1', 'evaluate:2'], step: 'recommend', item: null },
  ];

  it("groups a list param's fan-out into one ×N node, its parents the steps of its tasks' parents", () => {
    expect(dagGraph(tasks)).toEqual({
      nodes: [
        { name: 'shortlist', marks: [], parents: [] },
        { name: 'evaluate', marks: ['×2'], parents: ['shortlist'] },
        { name: 'recommend', marks: [], parents: ['evaluate'] },
      ],
      handlers: [],
    });
    expect(flowLines(dagGraph(tasks))).toEqual(['● shortlist', '● evaluate ×2', '● recommend']);
    // One task with an item is a fan-out of one.
    expect(flowLines(dagGraph(tasks.filter((t) => t.ref !== 'evaluate:2').map((t) => ({ ...t, parents: t.parents.filter((p) => p !== 'evaluate:2') }))))).toEqual([
      '● shortlist',
      '● evaluate ×1',
      '● recommend',
    ]);
  });

  it("gives show's marks from the board statuses, and a running step's tasks done", () => {
    const statuses = new Map([
      ['shortlist', 'done'],
      ['evaluate:1', 'done'],
      ['evaluate:2', 'reviewing'],
      ['recommend', 'todo'],
    ]);
    expect(flowLines(dagGraph(tasks, statuses))).toEqual(['● ✓ shortlist', '● ▶ evaluate ×2 1/2', '● ⏳ recommend']);
  });

  it("orders the steps by Kahn's algorithm, the ready step whose first task comes first", () => {
    const fanIn = [
      { ref: 'p', parents: [], step: 'P', item: null },
      { ref: 'c:1', parents: ['p'], step: 'C', item: null },
      { ref: 'q', parents: [], step: 'Q', item: null },
      { ref: 'c:2', parents: ['q'], step: 'C', item: null },
    ];
    expect(flowLines(dagGraph(fanIn))).toEqual(['● P', '│ ● Q', '├─╯', '● C ×2']);
  });

  it("groups an applied DAG's chain within one step into one node, with no parent of its own", () => {
    const chain = [
      { ref: 'a', parents: [], step: 'x', item: null },
      { ref: 'b', parents: ['a'], step: 'x', item: null },
    ];
    expect(dagGraph(chain)).toEqual({ nodes: [{ name: 'x', marks: ['×2'], parents: [] }], handlers: [] });
  });

  it("hides a grouped step's D/T once all its tasks are done", () => {
    const statuses = new Map([
      ['evaluate:1', 'done'],
      ['evaluate:2', 'done'],
    ]);
    expect(flowLines(dagGraph(tasks.filter((t) => t.step === 'evaluate').map((t) => ({ ...t, parents: [] })), statuses))).toEqual(['● ✓ evaluate ×2']);
  });

  it('draws an applied DAG that groups into a cycle one node a task, by ref', () => {
    const looped = [
      { ref: 'a', parents: [], step: 'x', item: null },
      { ref: 'b', parents: ['a'], step: 'y', item: null },
      { ref: 'c', parents: ['b'], step: 'x', item: null },
    ];
    expect(flowLines(dagGraph(looped))).toEqual(['● a', '● b', '● c']);
    expect(flowLines(dagGraph(looped, new Map([['a', 'done'], ['b', 'blocked'], ['c', 'todo']])))).toEqual(['● ✓ a', '● ⛔ b', '● ⏳ c']);
  });
});

describe("a step's state mark from its tasks' board statuses", () => {
  it('maps each task alone', () => {
    const marks = ['done', 'running', 'review', 'reviewing', 'blocked', 'todo', 'ready', 'archived'].map((s) => [s, statusMark([s])]);
    expect(marks).toEqual([
      ['done', '✓'],
      ['running', '▶'],
      ['review', '▶'],
      ['reviewing', '▶'],
      ['blocked', '⛔'],
      ['todo', '⏳'],
      ['ready', '⏳'],
      ['archived', '⏭'],
    ]);
  });

  it('maps a grouped step: blocked first, then all archived, all finished, any working or done, else waiting', () => {
    expect(statusMark(['running', 'blocked', 'archived'])).toBe('⛔');
    expect(statusMark(['archived', 'archived'])).toBe('⏭');
    expect(statusMark(['done', 'archived'])).toBe('✓');
    expect(statusMark(['done', 'review'])).toBe('▶');
    // Part done, none working: in progress, so its D/T shows.
    expect(statusMark(['done', 'ready'])).toBe('▶');
    expect(statusMark(['archived', 'ready'])).toBe('⏳');
    expect(statusMark(['todo', 'ready'])).toBe('⏳');
  });

  it('draws a grouped step part done as in progress, with its tasks done', () => {
    const five = ['acme', 'globex', 'initech', 'umbrella', 'hooli'].map((item, i) => ({ ref: `evaluate:${i + 1}`, parents: [], step: 'evaluate', item }));
    const statuses = new Map(five.map((t, i) => [t.ref, i < 3 ? 'done' : 'ready']));
    expect(flowLines(dagGraph(five, statuses))).toEqual(['● ▶ evaluate ×5 3/5']);
  });
});

describe('flowFor', () => {
  it('draws from the plan when there is one, and from the DAG otherwise', () => {
    const tasks = [{ ref: 'find', parents: [], step: 'find', item: null }];
    expect(flowFor(PLAN, tasks)).toEqual(flowLines(planGraph(PLAN)));
    expect(flowFor(null, tasks)).toEqual(['● find']);
    expect(flowFor(null, tasks, undefined, new Map([['find', 'running']]))).toEqual(['● ▶ find']);
  });
});
