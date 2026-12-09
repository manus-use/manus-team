# Plan M: A text flow diagram for workflows. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `workflow preview <name>` and `workflow show <instance>`, in chat and at the terminal, draw the workflow as a small text flow diagram, in the style of `git log --graph`, above the step list they give today: a line a step, its lanes, fork and join lines where it branches and meets, its marks (`?`, `×≤N`, `×N`, and in `show` its state and a running fan-out's `D/T`), and a line a handler under the flow. A graph past a limit gets one line in its place. Today's lines are unchanged below the diagram; `--json`, `--dag` and `--plan` are unchanged.

**Architecture:** four phases, each ending green: every test passing and the typecheck clean, a checkpoint to review at, not a release. The branch merges whole, after Phase 4.

- **Phase 1, the drawing** (Tasks 1 to 3): `src/kanban/flow.ts`, pure, with its types, its constants and its glyph table, the ASCII alternative kept beside it as a table; `flowLines`, laying out the nodes in columns with their fork and join lines and their marks (Task 1), the handlers' lines and their cuts (Task 2), and the limits past which it gives `'too-large'` (Task 3).
- **Phase 2, the adapters** (Tasks 4, 5): `StepLine` gains `done` and `from`, so `show` need not read a line's text (Task 4); `planGraph`, `dagGraph` with its grouping by step, its Kahn order and its per-task fallback, the status marks, and `flowFor`, the one place the choice between them is made (Task 5).
- **Phase 3, the four callers** (Tasks 6, 7): at the terminal, `previewText` and `instanceText`, with their widened view types and `previewText`'s call site in `src/cli/operator.ts` (Task 6); in chat, `renderPreview` and `renderInstance`, the diagram in a code block at the head of the reply, kept whole as the list is cut, and replaced by the fallback line when the reply has no room for it (Task 7).
- **Phase 4, the guide and the checks** (Tasks 8, 9): the guide's section on the diagram (Task 8); the full checks, the real Lark check for the controller, and what the final review looks at (Task 9).

**Tech Stack:** TypeScript (Node 22, ESM/NodeNext, strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`), vitest, better-sqlite3 11. No new dependency, no migration.

**Spec:** `docs/specs/2026-12-08-workflow-flow-diagram-design.md`, as approved at `c06b405`. Below, "§n" is that spec's.

---

## Ground rules

- **Merging.** The branch `flow-diagram` merges into `main` whole, once Phase 4 is done. Each phase ends green; none is merged alone.
- **Where to work.** The worktree `/Users/x/Develop/manus/prime-gateway-wt3`, on the branch `flow-diagram`, which holds the spec and this plan, on top of `c06b405`. Never edit the main checkout `/Users/x/Develop/manus/prime-gateway`: the live gateway runs from it. Never start the gateway, reach Lark or the network, run the real `bytesec`, or read or write `~/.manus-team`, `~/.agents` or the launchd service (Task 9's real Lark check is the controller's, by hand). Every test makes its own home in a temporary directory.
- **Commits.** One a task, test first, named files only; never `git add -A`. `node_modules` is an untracked symlink to another checkout's and stays untracked. Plain-English messages: no trailer, no mention of Claude or AI, no Chinese text, no long dash. The letters `p`, `g`, `w` in that order, in any case, must not appear in anything written. No plan letter in a word a person sees: a code string, a message, a document.
- **Node 22.** `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH` before every npm, npx or vitest command. The default Node 23 breaks `better-sqlite3`.
- **Baseline.** At `c06b405`, `npx tsc --noEmit -p .` is clean, `npx vitest run --project unit` gives `Tests  3841 passed (3841)` and `npx vitest run --project e2e` gives `Tests  236 passed (236)`. Tests that time child processes (`tests/update-run.test.ts`, `tests/install-sh.test.ts`) can fail on a loaded machine: run the file again alone before looking for a cause.
- **Finding edits.** Each edit is a block of whole lines, found by its quoted text, which appears exactly once in its file at the point the step applies it. Apply a step's edits in the order given. A step that runs tests says what they give.
- **How this plan was checked.** Every step was applied in that order, from `c06b405`, in a throwaway copy, its blocks taken from this text by a script, and gave the counts and failures it states: each "see them fail" step run with that task's test edits on the tree of the task before, each "pass" step on the task's whole tree, and each mutation check on the committed task. The whole plan was then applied again, step by step, to a second fresh copy, which came out byte for byte the first copy's tree.
- **Ids in failures.** A failure quoted below may name a generated id (`w_…`, `k_…`): those differ on each run.
- **The glyphs.** Every exact-text test below draws with the box table, `GLYPHS`. Should Task 9's real check switch the table to ASCII, Step 9.3 says what changes with it.

## Decisions

Each tied to the spec.

1. **One pure module** (§3.1). `src/kanban/flow.ts` imports only `secrets.ts`, `text.ts` and `routing.ts`, which is itself pure: the drawing, the two adapters and `flowFor` read no database and print nothing.
2. **The table is a value** (§2.3). `BOX_GLYPHS` and `ASCII_GLYPHS` are two tables of the same nine fields, and `GLYPHS`, the table drawn, is one line naming one of them. `flowLines(graph, glyphs = GLYPHS)` takes a table, so a test draws the ASCII table by the same rules, and the switch Task 9 may make is that one line.
3. **The layout is the rules, walked once** (§2.3). `flowLines` keeps one list of columns, each the name of the node it waits for or `null` when free, never shifted; every line is drawn as the rules measure it, at the moment it is drawn, from that list.
4. **The limits are checked as the lines are drawn** (§2.5): the columns at each line, the name's room at each step's line, and the count of lines at the end; past any, `'too-large'`.
5. **Masking is the drawing's** (§4). Every name, mark and handler's step is passed through `stripControl` and `redactKnownSecrets`, then its whitespace collapsed to one space, in `flowLines`, before it is measured and cut; never `label` or `forDisplay`, so nothing is escaped.
6. **`flowFor` gives the lines** (§3.1). It picks `planGraph` for a plan and `dagGraph` otherwise, and draws the graph it picked: the four callers need the lines, never the graph.
7. **`show` is a graph with states** (§2.4). An adapter given `show`'s step lines, or its board statuses, gives every node a `state` and every handler a `routed` (the step, or `null`); a preview's graph has neither, which is all that tells the two drawings apart.
8. **One head, two renderings** (§3.3). At the terminal, `flowText` gives the diagram's lines and a blank line, or the fallback line and a blank line, or nothing; in chat, `flowHead` gives the same in a code block, the fallback line plain, and `flowFitted` swaps the code block for the fallback line when the reply with no list line kept has no room.

## Where the spec was read, or the code forced a reading

- **Task 1.** §2.2 has a name masked "and then cut with `…` to fit": the cut keeps the first `room - 1` code points and adds `…`, `room` being 40 less everything else on the line, the state mark counting 2 and its space 1. Masking also collapses whitespace to one space; §4's names hold none, so it changes nothing a check lets through, and keeps a diagram line one line whatever a hand-built DAG holds.
- **Task 2.** §2.2's cut list: the longest prefix of the steps that fits with `, …` after it, or the whole list when it fits, or `…` alone. The step after `from` is cut to what is left after `from `. A handler no step routes to (a file the check refuses, so only a hand-built plan) draws `↪ <name> ◀`, its trailing space trimmed.
- **Task 3.** §2.5's "at most 6 open at once" is checked at every line drawn, a step's own line among them: a root that opens a seventh column is past it, as is a fork that gives one. "Width" and "a name under 10 characters" are one check, the name's room: a line whose marks alone pass 40 leaves its name less than 10 as well.
- **Task 4.** §3.2 gives `done` as "a fan-out's items done, else null": every line of a fan-out once its items are made (`items` not null) gets the count its running text already gives, settled items done or stood in for; every other line `null`. `from` is set on a routed handler's line only.
- **Task 5.** §2.2's `D/T` "while it is running" is read as the step's state being running: a plan step's line `running` with its items made, a grouped plain step's mark `▶`. A grouped step's D counts its tasks `done`, as §2.2 says, not archived ones. A step with no step line, and a task with no status, cannot occur from the service; they draw `⏳`. A plan step's parents are kept only when they are steps drawn (a handler is never one). The per-task drawing of a DAG that groups into a cycle gives its nodes no marks: `×N` is a grouped step's. `statusMark` is exported for its tests.
- **Task 6.** `previewText`'s `plan` loses its default and is followed by `tasks`, both required: its callers are `src/cli/operator.ts` and one test. The view types gain `instance.plan` and `instance.dag.tasks` as required fields, as the service's `InstanceView` has them; the two tests that build a view by hand gain `plan: null` and `tasks: []`. The fallback line is followed by a blank line, as the diagram is.
- **Task 7.** The code block is `` ``` ``, the lines, `` ``` ``, then a blank line before the head. The fallback for the reply's size applies to both chat callers, but only `show` can reach it: a preview's head and tail are each cut to a few hundred characters, and 60 lines of at most 40 leave it under `WORKFLOW_REPLY_MAX`. It is tested on `show`.
- **Task 8.** §7 puts the guide's text in "the workflows section": a new `### The flow diagram`, the last of section 12, `## 12. Workflows`, after `### Routing on results`, so its example is the preview of the vi file that section gives, which its test draws from the code.

Nothing in the spec was found wrong against the code: the four callers, `shaped.dag.tasks` in `src/cli/operator.ts`, the stored plan and DAG on `InstanceView.instance`, the members' `ref` and `status`, `fitted` and `renderInstance`'s own loop, and `show --json` picking its fields one by one are as it says. `vuln-pipeline-v1` is not in this repository: its picture is drawn from its shape, written as a graph, in Task 2.

## Known limitations

From §2.3 and §5, kept as the spec says: in some Chinese fonts the box glyphs take two cells, which Task 9's real check decides; conditions' words are not on the diagram, only in the list; the reply-size fallback, reachable only by `show`, replaces the whole diagram, not part of it.

## File map

| File | Change | Task |
|---|---|---|
| `src/kanban/flow.ts` | new: types, constants, `BOX_GLYPHS`, `ASCII_GLYPHS`, `GLYPHS`, `flowLines` (1); the handlers' lines, `FLOW_HANDLER_NAME`, `listCut` (2); the limits, `FLOW_NAME_MIN`, `FLOW_TOO_LARGE` (3); `planGraph`, `dagGraph`, `statusMark`, `flowFor`, `FlowStepLine`, `FlowTask` (5) | 1, 2, 3, 5 |
| `src/kanban/routing.ts` | `StepLine.done`, `StepLine.from`, set by `stepLines` | 4 |
| `src/cli/plain.ts` | `flowText`; `previewText` takes `tasks` and draws; `instanceText`'s widened view, and its diagram | 6 |
| `src/cli/operator.ts` | `previewText(…, shaped.dag.tasks)` | 6 |
| `src/kanban/chat-render.ts` | `flowHead`, `flowFitted`; `renderPreview`'s task type and diagram; `renderInstance`'s widened view, its diagram and its loop | 7 |
| `docs/kanban-guide.md` | `### The flow diagram` | 8 |
| `tests/flow-lines.test.ts` | new | 1 |
| `tests/flow-handlers.test.ts` | new | 2 |
| `tests/flow-limits.test.ts` | new | 3 |
| `tests/flow-graph.test.ts` | new | 5 |
| `tests/flow-replies.test.ts` | new | 7 |
| `tests/docs-flow.test.ts` | new | 8 |
| `tests/routing-show.test.ts` | the step lines' `done` and `from` (4); `mt` show's diagram and `--json` (6); chat show's diagram (7) | 4, 6, 7 |
| `tests/routing-preview.test.ts` | `previewText`'s diagram (6); `renderPreview`'s diagram, and the fallback line (7) | 6, 7 |
| `tests/mt-kanban-workflow.test.ts`, `tests/mt-terminal-people.test.ts`, `tests/wake-created-via.test.ts` | the terminal's diagram; a view's `plan` and `tasks` | 6 |
| `tests/kanban-workflow-chat.test.ts`, `tests/kanban-workflow-board-fronts.test.ts`, `tests/routing-gateway.e2e.ts` | chat's code block | 7 |

---

## Phase 1: the drawing

Tasks 1 to 3. `src/kanban/flow.ts` and `flowLines`, tested on graphs written by hand: every picture of the spec's appendix and its section 1, exactly. Nothing calls it yet. Phase 1 ends green.

---

### Task 1: The layout, the marks and the state mark

**Files:**

- Create: `src/kanban/flow.ts`, `tests/flow-lines.test.ts`

§2.1 to §2.4, but the handlers (Task 2) and the limits (Task 3). The module's types, `FlowNode`, `FlowHandler` and `FlowGraph`; the constants `FLOW_WIDTH`, `FLOW_COLUMNS` and `FLOW_LINES`; the glyph table, `BOX_GLYPHS`, with `ASCII_GLYPHS` beside it, the same nine fields, and `GLYPHS` the one drawn. `flowLines` walks the nodes once: the join (step 1 of §2.3), the place (step 2), the fork (step 3), each line drawn from the columns as they are at that moment, trimmed of trailing spaces; a step's line its lanes, its state mark in `show`, its name, masked and cut to what the line leaves it, and its marks. The tests are the appendix's ten pictures, a chain, a join crossing an open column (`┼` on a join line), the ASCII table, an empty graph, the marks, the state marks, a cut name and a masked one.

- [ ] **Step 1.1: Write the failing test.**

Create `tests/flow-lines.test.ts`:

```ts
import { afterEach, describe, expect, it } from 'vitest';
import { ASCII_GLYPHS, flowLines, type FlowGraph, type FlowNode } from '../src/kanban/flow.js';
import { addSecrets, clearSecrets } from '../src/secrets.js';

/**
 * The flow diagram's layout (flow diagram spec §2.2 to §2.4): its columns, its
 * fork and join lines, each node's marks and state, a name's cut and its
 * masking. The pictures are the spec's appendix, exactly.
 */

afterEach(() => clearSecrets());

/** A node by name, after `parents`, with `marks`. */
const n = (name: string, parents: string[] = [], marks: string[] = []): FlowNode => ({ name, marks, parents });
const graph = (...nodes: FlowNode[]): FlowGraph => ({ nodes, handlers: [] });

describe('the layout', () => {
  it('draws a chain one line a node', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['B'])))).toEqual(['● A', '● B', '● C']);
  });

  it('draws a fork, the first child in its parent column', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A'])))).toEqual(['● A', '├─╮', '● │ B', '  ● C']);
  });

  it('draws two roots joining', () => {
    expect(flowLines(graph(n('A'), n('B'), n('C', ['A', 'B'])))).toEqual(['● A', '│ ● B', '├─╯', '● C']);
  });

  it('draws a diamond', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['B', 'C'])))).toEqual(['● A', '├─╮', '● │ B', '│ ● C', '├─╯', '● D']);
  });

  it('draws a long edge passing a step', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A', 'B'])))).toEqual(['● A', '├─╮', '● │ B', '├─╯', '● C']);
  });

  it('draws a three-way fork and a three-way join', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'C', 'D'])))).toEqual([
      '● A',
      '├─┬─╮',
      '● │ │ B',
      '│ ● │ C',
      '│ │ ● D',
      '├─┴─╯',
      '● E',
    ]);
  });

  it('frees a column while one to its right stays open, never shifting it', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['C'])))).toEqual(['● A', '├─╮', '● │ B', '  ● C', '  ● D']);
  });

  it('crosses an open column on a fork line', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['B']), n('E', ['B'])))).toEqual([
      '● A',
      '├─╮',
      '● │ B',
      '├─┼─╮',
      '│ ● │ C',
      '●   │ D',
      '    ● E',
    ]);
  });

  it('draws a join over a free column', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'D'])))).toEqual([
      '● A',
      '├─┬─╮',
      '● │ │ B',
      '│ ● │ C',
      '│   ● D',
      '├───╯',
      '● E',
    ]);
  });

  it('draws a lopsided join, one lane running longer than the other', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['C']), n('E', ['D']), n('F', ['B', 'E'])))).toEqual([
      '● A',
      '├─╮',
      '● │ B',
      '│ ● C',
      '│ ● D',
      '│ ● E',
      '├─╯',
      '● F',
    ]);
  });

  it('draws a node that joins and forks in three lines', () => {
    expect(flowLines(graph(n('A'), n('B'), n('C', ['A', 'B']), n('D', ['C']), n('E', ['C'])))).toEqual([
      '● A',
      '│ ● B',
      '├─╯',
      '● C',
      '├─╮',
      '● │ D',
      '  ● E',
    ]);
  });

  it('draws a join crossing an open column', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'D']), n('F', ['C', 'E'])))).toEqual([
      '● A',
      '├─┬─╮',
      '● │ │ B',
      '│ ● │ C',
      '│ │ ● D',
      '├─┼─╯',
      '● │ E',
      '├─╯',
      '● F',
    ]);
  });

  it('draws the same rules with the ASCII table', () => {
    expect(flowLines(graph(n('A'), n('B', ['A']), n('C', ['A']), n('D', ['A']), n('E', ['B', 'D']), n('F', ['C', 'E'])), ASCII_GLYPHS)).toEqual([
      '* A',
      '|-+-\\',
      '* | | B',
      '| * | C',
      '| | * D',
      '|-|-/',
      '* | E',
      '|-/',
      '* F',
    ]);
  });

  it('draws nothing for an empty graph', () => {
    expect(flowLines(graph())).toEqual([]);
  });
});

describe("a node's line", () => {
  it('gives its marks after its name, separated by single spaces', () => {
    expect(flowLines(graph(n('gate', [], ['?']), n('submit', ['gate'], ['?', '×≤50']), n('each', ['submit'], ['×3'])))).toEqual([
      '● gate ?',
      '● submit ? ×≤50',
      '● each ×3',
    ]);
  });

  it("gives show's state mark after the columns and before the name, and a fan-out's progress after its mark", () => {
    const nodes: FlowNode[] = [
      { name: 'find', marks: [], parents: [], state: '✓' },
      { name: 'submit', marks: ['×≤50', '3/7'], parents: ['find'], state: '▶' },
      { name: 'check', marks: ['?'], parents: ['find'], state: '⏭' },
      { name: 'audit', marks: [], parents: ['submit', 'check'], state: '⏳' },
      { name: 'ship', marks: [], parents: ['audit'], state: '⛔' },
    ];
    expect(flowLines(graph(...nodes))).toEqual(['● ✓ find', '├─╮', '● │ ▶ submit ×≤50 3/7', '│ ● ⏭ check ?', '├─╯', '● ⏳ audit', '● ⛔ ship']);
  });

  it('cuts a long name with … to fit 40 characters, the state mark counting 2, its marks never cut', () => {
    const long = 'a-step-with-a-name-far-too-long-for-a-phone';
    expect(flowLines(graph(n(long, [], ['×≤50'])))).toEqual(['● a-step-with-a-name-far-too-long-… ×≤50']);
    const shown = flowLines(graph({ name: long, marks: ['×≤50'], parents: [], state: '✓' }));
    expect(shown).toEqual(['● ✓ a-step-with-a-name-far-too-lo… ×≤50']);
    // 39 code points: 40 characters with the state mark's 2.
    expect([...(shown[0] ?? '')]).toHaveLength(39);
  });

  it('masks a name: control characters stripped, a known secret masked, nothing escaped', () => {
    addSecrets(['sk-flow-secret-1']);
    expect(flowLines(graph(n('a\u0007_b*c'), n('sk-flow-secret-1', ['a\u0007_b*c'])))).toEqual(['● a_b*c', '● ••••']);
  });
});
```

- [ ] **Step 1.2: Run it and see it fail.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
npx vitest run tests/flow-lines.test.ts
```

Expected: the file fails to load, `Error: Cannot find module '../src/kanban/flow.js' imported from '…/tests/flow-lines.test.ts'`: `Test Files  1 failed (1)`, `Tests  no tests`.

- [ ] **Step 1.3: Write the module.**

Create `src/kanban/flow.ts`:

```ts
import { redactKnownSecrets } from '../secrets.js';
import { stripControl } from '../text.js';

/**
 * A workflow drawn as a small text flow diagram (flow diagram spec), in the
 * style of `git log --graph`, above the step list `workflow preview` and
 * `workflow show` give, in chat and at the terminal alike. Pure: no I/O.
 *
 * The drawing takes a graph of nodes in drawing order and handlers (§2.1), built
 * by one of two adapters (§3.2): `planGraph` for a routed workflow's plan,
 * `dagGraph` for a plain DAG. `flowFor` picks between them, so the four callers
 * make the choice in one place.
 */

/** The most characters a line, counted as code points, a state mark counting 2 (§2.5). */
export const FLOW_WIDTH = 40;
/** The most columns open at once (§2.5). */
export const FLOW_COLUMNS = 6;
/** The most lines a diagram, its fork, join and handler lines counted (§2.5). */
export const FLOW_LINES = 60;

/** One node (§2.1): a step, or a plain DAG's task drawn alone. */
export interface FlowNode {
  name: string;
  /** Its marks, in order (§2.2): `?`, a `×` mark, then in `show` a fan-out's `D/T`. */
  marks: string[];
  /** The names of earlier nodes it comes after. */
  parents: string[];
  /** In `show`, its state mark (§2.4); absent in a preview. */
  state?: string;
}

/** One handler (§2.1, §2.2): drawn under the flow, never a node. */
export interface FlowHandler {
  name: string;
  /** The steps that route to it, in the plan's order. */
  from: string[];
  /** In `show`, the step it was last routed from, or null when it was never routed to; absent in a preview. */
  routed?: string | null;
}

/** What the drawing takes (§2.1): nodes in drawing order, and handlers in the plan's. */
export interface FlowGraph {
  nodes: FlowNode[];
  handlers: FlowHandler[];
}

/** The glyphs a diagram is drawn with, by what each draws (§2.3). */
export interface FlowGlyphs {
  /** A node, at its own column. */
  node: string;
  /** An open column passing a line. */
  lane: string;
  /** A fork's or a join's left end. */
  branch: string;
  /** A fork or join line between its glyphs, and over a free column it crosses. */
  dash: string;
  /** A fork's right end. */
  fork: string;
  /** A join's right end. */
  join: string;
  /** A fork's column between its ends. */
  forkMid: string;
  /** A join's column between its ends. */
  joinMid: string;
  /** An open column a fork or join line crosses, a lane passing, not meeting it. */
  cross: string;
}

/** The box glyphs, one column wide in a Western monospace font (§2.3). */
export const BOX_GLYPHS: FlowGlyphs = { node: '●', lane: '│', branch: '├', dash: '─', fork: '╮', join: '╯', forkMid: '┬', joinMid: '┴', cross: '┼' };

/** The ASCII glyphs, one cell everywhere, with the same rules: what the table becomes should a Chinese-set phone show the box glyphs out of line (§2.3, §6). */
export const ASCII_GLYPHS: FlowGlyphs = { node: '*', lane: '|', branch: '|', dash: '-', fork: '\\', join: '/', forkMid: '+', joinMid: '+', cross: '|' };

/** The table diagrams are drawn with. */
export const GLYPHS: FlowGlyphs = BOX_GLYPHS;

/** How many characters a text takes on a line: its code points. */
function width(text: string): number {
  return [...text].length;
}

/** Text as a diagram shows it (§4): stripped and masked, never escaped, since a code block takes no escapes; one line. */
function masked(text: string): string {
  return redactKnownSecrets(stripControl(text)).replace(/\s+/g, ' ');
}

/** The first `max` code points at most, the last of them `…` when anything was cut. */
function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/**
 * The diagram's lines (§2): a line a node, and its fork and join lines, then a
 * line a handler; `'too-large'` for a graph past a limit (§2.5); none for an
 * empty graph. Every line is masked, and trimmed of trailing spaces.
 */
export function flowLines(graph: FlowGraph, glyphs: FlowGlyphs = GLYPHS): string[] | 'too-large' {
  if (graph.nodes.length === 0 && graph.handlers.length === 0) return [];
  const g = glyphs;
  const out: string[] = [];
  // The node each column waits for, or null for a free one; columns never shift (§2.3).
  const cols: Array<string | null> = [];
  const highest = (): number => {
    for (let c = cols.length - 1; c >= 0; c -= 1) if (cols[c] !== null) return c;
    return -1;
  };
  const free = (from: number): number => {
    for (let c = from; c < cols.length; c += 1) if (cols[c] === null) return c;
    return cols.length;
  };
  const push = (line: string): void => {
    out.push(line.trimEnd());
  };
  // A fork or join line (§2.3): `left` at `from`, `right` at `to`, `mid` at a column of `mids` between them.
  const across = (from: number, to: number, mids: ReadonlySet<number>, mid: string, right: string): string => {
    let text = '';
    for (let c = 0; c <= highest(); c += 1) {
      const open = cols[c] !== null;
      const glyph =
        c === from ? g.branch : c === to ? right : c < from || c > to ? (open ? g.lane : ' ') : mids.has(c) ? mid : open ? g.cross : g.dash;
      text += `${glyph}${c >= from && c < to ? g.dash : ' '}`;
    }
    return text;
  };
  const children = new Map<string, string[]>(graph.nodes.map((n) => [n.name, []]));
  for (const n of graph.nodes) for (const p of n.parents) children.get(p)?.push(n.name);
  for (const n of graph.nodes) {
    // 1. Join: every column waiting for the node but the leftmost is freed, after its line.
    const waiting = cols.flatMap((w, c) => (w === n.name ? [c] : []));
    const first = waiting[0];
    const last = waiting.at(-1);
    if (first !== undefined && last !== undefined && waiting.length > 1) {
      push(across(first, last, new Set(waiting), g.joinMid, g.join));
      for (const c of waiting.slice(1)) cols[c] = null;
    }
    // 2. Place: in the column that waits for it, or a root's leftmost free one.
    const at = first ?? free(0);
    cols[at] = n.name;
    let lanes = '';
    for (let c = 0; c <= highest(); c += 1) lanes += `${c === at ? g.node : cols[c] !== null ? g.lane : ' '} `;
    const state = n.state === undefined ? '' : `${masked(n.state)} `;
    const marks = n.marks.map((m) => ` ${masked(m)}`).join('');
    // The name takes what the line leaves it, the state mark counting 2 (§2.5).
    const room = FLOW_WIDTH - width(lanes) - (n.state === undefined ? 0 : 3) - width(marks);
    push(`${lanes}${state}${cut(masked(n.name), room)}${marks}`);
    // 3. Fork: the first child takes the node's column; each further one the leftmost free column to its right, or a new one.
    const kids = children.get(n.name) ?? [];
    const [own, ...further] = kids;
    if (own === undefined) {
      cols[at] = null;
      continue;
    }
    cols[at] = own;
    const given = further.map((k) => {
      const c = free(at + 1);
      cols[c] = k;
      return c;
    });
    const right = given.at(-1);
    if (right !== undefined) push(across(at, right, new Set(given), g.forkMid, g.fork));
  }
  return out;
}
```

- [ ] **Step 1.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/flow-lines.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Tests  18 passed (18)`; the typecheck is clean; unit `Tests  3859 passed (3859)`, eighteen new.

- [ ] **Step 1.5: Commit.**

```bash
git add src/kanban/flow.ts tests/flow-lines.test.ts
git commit -m "Draw a workflow's steps as a text flow diagram, in columns with fork and join lines, each step's marks and state beside its name"
```

- [ ] **Step 1.6: Check a passing lane is drawn as one.** With `open ? g.cross : g.dash` in `across` replaced by `g.dash`, so a lane crossed reads as a free column, `npx vitest run tests/flow-lines.test.ts` gives `Tests  3 failed | 15 passed (18)`: the fork crossing an open column, the join crossing one, and the ASCII table. Undo it with `git checkout src/kanban/flow.ts`.

### Task 2: The handlers' lines

**Files:**

- Create: `tests/flow-handlers.test.ts`
- Modify: `src/kanban/flow.ts`

§2.2's handler lines, under the flow, one each, in the plan's order: a preview's `↪ <name> ◀ <steps>`, `show`'s `↪ <name> ◀ from <step>` once routed to and `· <name> ◀ <steps>` before. The name is cut first, to `FLOW_HANDLER_NAME` (20), then the step after `from`, or the list, takes what the line leaves, the list cut at a name boundary by `listCut`. The tests are section 1's `vuln-pipeline-v1`, its shape written as a graph, exactly; `show`'s two forms; and the cuts.

- [ ] **Step 2.1: Write the failing test.**

Create `tests/flow-handlers.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { flowLines, type FlowGraph, type FlowNode } from '../src/kanban/flow.js';

/**
 * The flow diagram's handlers (flow diagram spec §2.2): a line each under the
 * flow, a preview's with the steps that route to it, `show`'s with where it was
 * last routed from or `·` before it was; the name cut first, then the rest. The
 * first picture is the spec's section 1, exactly.
 */

/** A node by name, after `parents`, with `marks`. */
const n = (name: string, parents: string[] = [], marks: string[] = []): FlowNode => ({ name, marks, parents });
const flow = (): FlowNode[] => [n('find'), n('eval', ['find'])];

describe('the handlers', () => {
  it("draws vuln-pipeline-v1's preview exactly as the spec's section 1 does", () => {
    const g: FlowGraph = {
      nodes: [
        n('find'),
        n('eval', ['find']),
        n('gate', ['eval'], ['?']),
        n('impact', ['gate'], ['?']),
        n('submit-direct', ['gate'], ['×≤50']),
        n('submit-reviewed', ['impact'], ['×≤50']),
        n('audit', ['submit-direct', 'submit-reviewed']),
      ],
      handlers: [{ name: 'recover', from: ['find', 'eval', 'gate', 'impact'] }],
    };
    expect(flowLines(g)).toEqual([
      '● find',
      '● eval',
      '● gate ?',
      '├─╮',
      '● │ impact ?',
      '│ ● submit-direct ×≤50',
      '● │ submit-reviewed ×≤50',
      '├─╯',
      '● audit',
      '↪ recover ◀ find, eval, gate, impact',
    ]);
  });

  it("draws show's forms: routed to, from its last step; never routed to, with ·", () => {
    const g: FlowGraph = {
      nodes: flow(),
      handlers: [
        { name: 'recover', from: ['find', 'eval'], routed: 'eval' },
        { name: 'escalate', from: ['eval'], routed: null },
      ],
    };
    expect(flowLines(g)).toEqual(['● find', '● eval', '↪ recover ◀ from eval', '· escalate ◀ eval']);
  });

  it('cuts the name to 20 first, then the list at a name boundary, or to … alone, and the step after from', () => {
    const g: FlowGraph = {
      nodes: flow(),
      handlers: [
        { name: 'a-handler-with-a-long-name', from: ['find', 'evaluate-the-findings', 'gate'] },
        { name: 'short', from: ['a-step-whose-name-takes-the-whole-line'] },
        { name: 'routed-with-a-long-name-too', from: ['find'], routed: 'a-step-whose-name-is-long' },
      ],
    };
    expect(flowLines(g)).toEqual([
      '● find',
      '● eval',
      '↪ a-handler-with-a-lo… ◀ find, …',
      '↪ short ◀ …',
      '↪ routed-with-a-long-… ◀ from a-step-wh…',
    ]);
  });
});
```

- [ ] **Step 2.2: Run it and see it fail.**

```bash
npx vitest run tests/flow-handlers.test.ts
```

Expected: `Tests  3 failed (3)`, each drawing its nodes and no handler line: the first, `expected [ Array(9) ] to deeply equal [ Array(10) ]`.

- [ ] **Step 2.3: Draw them.**

In `src/kanban/flow.ts`, replace:

```ts
export const FLOW_LINES = 60;
```

with:

```ts
export const FLOW_LINES = 60;
/** A handler's name on its line, at most (§2.2). */
export const FLOW_HANDLER_NAME = 20;
```

In `src/kanban/flow.ts`, replace:

```ts
/** The first `max` code points at most, the last of them `…` when anything was cut. */
function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, Math.max(0, max - 1)).join('')}…`;
}
```

with:

```ts
/** The first `max` code points at most, the last of them `…` when anything was cut. */
function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/** A list of steps in `max` characters at most, cut at a name boundary as `a, b, …`, or `…` alone when no name fits (§2.2). */
function listCut(names: readonly string[], max: number): string {
  for (let kept = names.length; kept > 0; kept -= 1) {
    const text = kept === names.length ? names.join(', ') : `${names.slice(0, kept).join(', ')}, …`;
    if (width(text) <= max) return text;
  }
  return names.length === 0 ? '' : '…';
}
```

In `src/kanban/flow.ts`, replace:

```ts
    if (right !== undefined) push(across(at, right, new Set(given), g.forkMid, g.fork));
  }
  return out;
}
```

with:

```ts
    if (right !== undefined) push(across(at, right, new Set(given), g.forkMid, g.fork));
  }
  for (const h of graph.handlers) {
    // The name cut first, to 20; the step it was routed from, or the list, takes what is left (§2.2).
    const head = `${h.routed === null ? '·' : '↪'} ${cut(masked(h.name), FLOW_HANDLER_NAME)} ◀ `;
    const room = FLOW_WIDTH - width(head);
    const rest = typeof h.routed === 'string' ? `from ${cut(masked(h.routed), room - 5)}` : listCut(h.from.map(masked), room);
    push(`${head}${rest}`);
  }
  return out;
}
```

- [ ] **Step 2.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/flow-handlers.test.ts tests/flow-lines.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Tests  21 passed (21)`; the typecheck is clean; unit `Tests  3862 passed (3862)`, three new.

- [ ] **Step 2.5: Commit.**

```bash
git add src/kanban/flow.ts tests/flow-handlers.test.ts
git commit -m "Draw a workflow's handlers under its flow diagram, with the steps that route to them or the step each was last routed from"
```

- [ ] **Step 2.6: Check the name is cut first.** With `cut(masked(h.name), FLOW_HANDLER_NAME)` replaced by `masked(h.name)`, `npx vitest run tests/flow-handlers.test.ts` gives `Tests  1 failed | 2 passed (3)`: the long names take the line, and the list and the step after `from` are cut to nothing but `…`. Undo it with `git checkout src/kanban/flow.ts`.

### Task 3: The limits and the fallback

**Files:**

- Create: `tests/flow-limits.test.ts`
- Modify: `src/kanban/flow.ts`

§2.5. `flowLines` gives `'too-large'` for a graph with more than `FLOW_COLUMNS` (6) columns open at any line it draws, more than `FLOW_LINES` (60) lines with its fork, join and handler lines, or a step's line leaving its name fewer than `FLOW_NAME_MIN` (10) characters, which a line whose marks alone pass 40 does too. `FLOW_TOO_LARGE` is the line the callers (Tasks 6, 7) say in its place.

- [ ] **Step 3.1: Write the failing test.**

Create `tests/flow-limits.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { FLOW_LINES, flowLines, type FlowGraph, type FlowNode } from '../src/kanban/flow.js';

/**
 * The flow diagram's limits (flow diagram spec §2.5): past 6 columns open at
 * once, past 60 lines, or with a line leaving its name fewer than 10
 * characters, the graph is not drawn.
 */

/** A node by name, after `parents`, with `marks`. */
const n = (name: string, parents: string[] = [], marks: string[] = []): FlowNode => ({ name, marks, parents });
const graph = (...nodes: FlowNode[]): FlowGraph => ({ nodes, handlers: [] });

describe('the limits', () => {
  it('is too large past 6 columns open at once', () => {
    const fan = (k: number): FlowGraph => graph(n('A'), ...Array.from({ length: k }, (_, i) => n(`B${i}`, ['A'])));
    expect(flowLines(fan(6))).toEqual(['● A', '├─┬─┬─┬─┬─╮', '● │ │ │ │ │ B0', '  ● │ │ │ │ B1', '    ● │ │ │ B2', '      ● │ │ B3', '        ● │ B4', '          ● B5']);
    expect(flowLines(fan(7))).toBe('too-large');
  });

  it('is too large past 60 lines, fork, join and handler lines counted', () => {
    const chain = (k: number): FlowNode[] => Array.from({ length: k }, (_, i) => n(`s${i}`, i === 0 ? [] : [`s${i - 1}`]));
    expect(flowLines(graph(...chain(FLOW_LINES)))).toHaveLength(60);
    expect(flowLines(graph(...chain(FLOW_LINES + 1)))).toBe('too-large');
    expect(flowLines({ nodes: chain(FLOW_LINES - 1), handlers: [{ name: 'h', from: ['s0'] }] })).toHaveLength(60);
    expect(flowLines({ nodes: chain(FLOW_LINES - 1), handlers: [{ name: 'h', from: ['s0'] }, { name: 'i', from: ['s1'] }] })).toBe('too-large');
  });

  it('is too large when a line leaves its name fewer than 10 characters', () => {
    const marks = ['×≤1000', '1000/1000', '?'];
    // 6 columns, 12 characters, and the state mark's 3: 15 and the marks' 19 leave the name 6.
    const deep: FlowGraph = graph(
      { name: 'A', marks: [], parents: [], state: '▶' },
      ...Array.from({ length: 5 }, (_, i): FlowNode => ({ name: `B${i}`, marks: [], parents: ['A'], state: '⏳' })),
      { name: 'last-one', marks, parents: ['A'], state: '▶' },
    );
    expect(flowLines(deep)).toBe('too-large');
    // Five columns, 10 characters: the name has 8; four columns: 10, the least it may have.
    expect(flowLines(graph(n('A'), ...Array.from({ length: 4 }, (_, i) => n(`B${i}`, ['A'])), { name: 'last-one', marks, parents: ['A'], state: '▶' }))).toBe('too-large');
    expect(flowLines(graph(n('A'), ...Array.from({ length: 3 }, (_, i) => n(`B${i}`, ['A'])), { name: 'last-one-is-long', marks, parents: ['A'], state: '▶' }))).toContain(
      '      ● ▶ last-one-… ×≤1000 1000/1000 ?',
    );
  });

  it('is too large when the marks alone pass 40 characters', () => {
    expect(flowLines(graph(n('A', [], ['×≤1000000', '1000000/1000000', '?', '?', '?', '?', '?'])))).toBe('too-large');
  });
});
```

- [ ] **Step 3.2: Run it and see it fail.**

```bash
npx vitest run tests/flow-limits.test.ts
```

Expected: `Tests  4 failed (4)`, each graph drawn whole: the first, `expected [ '● A', '├─┬─┬─┬─┬─┬─╮', …(7) ] to be 'too-large' // Object.is equality`.

- [ ] **Step 3.3: Check the limits.**

In `src/kanban/flow.ts`, replace:

```ts
/** A handler's name on its line, at most (§2.2). */
export const FLOW_HANDLER_NAME = 20;
```

with:

```ts
/** The fewest characters a line may leave its name; a graph with a line leaving fewer is not drawn (§2.5). */
export const FLOW_NAME_MIN = 10;
/** A handler's name on its line, at most (§2.2). */
export const FLOW_HANDLER_NAME = 20;
/** What is drawn in place of a graph past a limit (§2.5). */
export const FLOW_TOO_LARGE = '(too large to draw; the steps are listed below)';
```

In `src/kanban/flow.ts`, replace:

```ts
  const push = (line: string): void => {
    out.push(line.trimEnd());
  };
```

with:

```ts
  // Measured as it is drawn: "the highest open column" is read at that moment (§2.3).
  let over = false;
  const push = (line: string): void => {
    if (highest() + 1 > FLOW_COLUMNS) over = true;
    out.push(line.trimEnd());
  };
```

In `src/kanban/flow.ts`, replace:

```ts
    const room = FLOW_WIDTH - width(lanes) - (n.state === undefined ? 0 : 3) - width(marks);
    push(`${lanes}${state}${cut(masked(n.name), room)}${marks}`);
```

with:

```ts
    const room = FLOW_WIDTH - width(lanes) - (n.state === undefined ? 0 : 3) - width(marks);
    if (room < FLOW_NAME_MIN) return 'too-large';
    push(`${lanes}${state}${cut(masked(n.name), room)}${marks}`);
```

In `src/kanban/flow.ts`, replace:

```ts
    push(`${head}${rest}`);
  }
  return out;
}
```

with:

```ts
    push(`${head}${rest}`);
  }
  return over || out.length > FLOW_LINES ? 'too-large' : out;
}
```

- [ ] **Step 3.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/flow-limits.test.ts tests/flow-handlers.test.ts tests/flow-lines.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Tests  25 passed (25)`; the typecheck is clean; unit `Tests  3866 passed (3866)`, four new.

- [ ] **Step 3.5: Commit.**

```bash
git add src/kanban/flow.ts tests/flow-limits.test.ts
git commit -m "Leave a flow diagram undrawn past 6 columns, 60 lines or a line with no room for its step's name"
```

- [ ] **Step 3.6: Check each limit holds by its own check.** With `if (highest() + 1 > FLOW_COLUMNS) over = true;` removed, `npx vitest run tests/flow-limits.test.ts` gives `Tests  1 failed | 3 passed (4)`, the columns' test; with `if (room < FLOW_NAME_MIN) return 'too-large';` removed instead, `Tests  2 failed | 2 passed (4)`, the name's two tests. Undo each with `git checkout src/kanban/flow.ts`.

---

## Phase 2: the adapters

Tasks 4 and 5. The step lines `show` gives gain what the diagram reads of them, and the two adapters build a graph from a plan or a DAG, with `flowFor` choosing. Still nothing draws a command's diagram. Phase 2 ends green.

---

### Task 4: The step lines' `done` and `from`

**Files:**

- Modify: `src/kanban/routing.ts`, `tests/routing-show.test.ts`

§3.2. `StepLine` gains `done`, a fan-out's items done or stood in for once its items are made, else null, and `from`, a routed handler's last step, else null, so `show`'s diagram need not read a line's text. `stepLines` counts the items done once, before its branches, where its running line counted them. `show --json` picks its fields one by one, and is unchanged (Task 6 checks it). The one test that writes whole step lines gains the two fields; a new one reads them from the vi instance `routing-show.test.ts` stages.

- [ ] **Step 4.1: Write the failing test.**

In `tests/routing-show.test.ts`, replace:

```ts
  it('names the stand-in that won by its task, not a helper routed from the step before it', async () => {
```

with:

```ts
  it("gives a fan-out's items done and a routed handler's last step, and null on every other line", async () => {
    const id = await staged();
    const r = service.instance(id);
    if (!r.ok) throw new Error(r.message);
    expect(r.view.steps?.map((l) => [l.step, l.items, l.done, l.from])).toEqual([
      ['intake', null, null, null],
      ['va', null, null, null],
      ['escalate', null, null, 'va'],
      ['verify', null, null, null],
      ['exposure', 3, 1, null],
      ['registry', null, null, null],
      ['report', null, null, null],
      ['patch', null, null, null],
    ]);
  });

  it('names the stand-in that won by its task, not a helper routed from the step before it', async () => {
```

In `tests/routing-show.test.ts`, replace:

```ts
      { step: 'a', mark: '▶', text: 'a: running', state: 'running', why: null, items: null, routes: 0 },
      { step: 'b', mark: '⏳', text: 'b: waiting for a', state: 'waiting', why: null, items: null, routes: 0 },
```

with:

```ts
      { step: 'a', mark: '▶', text: 'a: running', state: 'running', why: null, items: null, done: null, from: null, routes: 0 },
      { step: 'b', mark: '⏳', text: 'b: waiting for a', state: 'waiting', why: null, items: null, done: null, from: null, routes: 0 },
```

- [ ] **Step 4.2: Run it and see it fail.**

```bash
npx vitest run tests/routing-show.test.ts
```

Expected: `Tests  2 failed | 5 passed (7)`: the new test, `expected [ [ 'intake', null, …(2) ], …(7) ] to deeply equal [ Array(8) ]`, its lines with no `done` or `from`, and the whole lines' test, `expected [ Array(2) ] to deeply equal [ Array(2) ]`, missing the same.

- [ ] **Step 4.3: Give the step lines the two fields.**

In `src/kanban/routing.ts`, replace:

```ts
  /** A fan-out's items, once made. */
  items: number | null;
  /** A handler's routes made; a step's, the routes made from its tasks. */
  routes: number;
}
```

with:

```ts
  /** A fan-out's items, once made. */
  items: number | null;
  /** A fan-out's items done, once made; null for any other step (flow diagram spec §3.2). */
  done: number | null;
  /** A routed handler's step it was last routed from; null for any other line (flow diagram spec §3.2). */
  from: string | null;
  /** A handler's routes made; a step's, the routes made from its tasks. */
  routes: number;
}
```

In `src/kanban/routing.ts`, replace:

```ts
      out.push({ step: s.step, mark: '↪', text: `${s.step}: routed from ${last.fromStep} (${last.words})${standing}`, state: 'routed', why: last.words, items: null, routes: routed.length });
```

with:

```ts
      out.push({ step: s.step, mark: '↪', text: `${s.step}: routed from ${last.fromStep} (${last.words})${standing}`, state: 'routed', why: last.words, items: null, done: null, from: last.fromStep, routes: routed.length });
```

In `src/kanban/routing.ts`, replace:

```ts
    const items = s.for_each === undefined || mine.length === 0 ? null : mine.length;
```

with:

```ts
    const items = s.for_each === undefined || mine.length === 0 ? null : mine.length;
    const doneItems = settled.filter((x) => x.step === s.step && x.ref !== s.step && (x.how === 'done' || x.how === 'stood_in')).length;
    const done = items === null ? null : doneItems;
```

In `src/kanban/routing.ts`, replace:

```ts
      out.push({ step: s.step, mark: '✓', text, state: row.how, why: null, items, routes: made(s.step) });
```

with:

```ts
      out.push({ step: s.step, mark: '✓', text, state: row.how, why: null, items, done, from: null, routes: made(s.step) });
```

In `src/kanban/routing.ts`, replace:

```ts
      out.push({ step: s.step, mark: '⏭', text, state: row?.how === 'archived' ? 'archived' : 'skipped', why, items, routes: made(s.step) });
```

with:

```ts
      out.push({ step: s.step, mark: '⏭', text, state: row?.how === 'archived' ? 'archived' : 'skipped', why, items, done, from: null, routes: made(s.step) });
```

In `src/kanban/routing.ts`, replace:

```ts
      out.push({ step: s.step, mark: '⏳', text: `${s.step}: waiting for ${reads(s).join(', ')}`, state: 'waiting', why: null, items: null, routes: 0 });
```

with:

```ts
      out.push({ step: s.step, mark: '⏳', text: `${s.step}: waiting for ${reads(s).join(', ')}`, state: 'waiting', why: null, items: null, done: null, from: null, routes: 0 });
```

In `src/kanban/routing.ts`, replace:

```ts
      out.push({ step: s.step, mark: '⛔', text: `${s.step}: blocked`, state: 'blocked', why: null, items, routes: made(s.step) });
      continue;
    }
    const doneItems = settled.filter((x) => x.step === s.step && x.ref !== s.step && (x.how === 'done' || x.how === 'stood_in')).length;
    const text = items === null ? `${s.step}: running` : `${s.step}: ${items} item${items === 1 ? '' : 's'}, ${doneItems} done`;
    out.push({ step: s.step, mark: '▶', text, state: 'running', why: null, items, routes: made(s.step) });
```

with:

```ts
      out.push({ step: s.step, mark: '⛔', text: `${s.step}: blocked`, state: 'blocked', why: null, items, done, from: null, routes: made(s.step) });
      continue;
    }
    const text = items === null ? `${s.step}: running` : `${s.step}: ${items} item${items === 1 ? '' : 's'}, ${doneItems} done`;
    out.push({ step: s.step, mark: '▶', text, state: 'running', why: null, items, done, from: null, routes: made(s.step) });
```

- [ ] **Step 4.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/routing-show.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Tests  7 passed (7)`; the typecheck is clean; unit `Tests  3867 passed (3867)`, one new.

- [ ] **Step 4.5: Commit.**

```bash
git add src/kanban/routing.ts tests/routing-show.test.ts
git commit -m "Give each of show's step lines a fan-out's items done and a routed handler's last step, so a drawing need not read its text"
```

### Task 5: The adapters, and `flowFor`

**Files:**

- Create: `tests/flow-graph.test.ts`
- Modify: `src/kanban/flow.ts`

§3.2, §2.4 and §3.1's `flowFor`. `planGraph` takes a routed workflow's steps, not handlers, as nodes in the plan's order: `?` for a `when` of either kind, `×≤N` for a fan-out over a step's list (`fanOutMax`), `×N` for one over a list param (`templates.length`), and its handlers with the steps that route to them (`routedFrom`). Given `show`'s step lines (`FlowStepLine`, the fields of `StepLine` it reads), each node takes its line's mark, a running fan-out its `done/items`, and each handler `routed`, its line's `from`, or `null` with no line. `dagGraph` groups a plain DAG's tasks by `step`, a step's parents the steps of its tasks' parents but itself, `×N` for a step of more than one task or of a task with an item, ordered by Kahn's algorithm taking at each turn the ready step whose first task comes first; a grouping that leaves a cycle draws the tasks one node each, by ref. Given the board statuses by ref, `statusMark` gives each node its mark (§2.4), and a running grouped step its tasks done. `flowFor` draws one or the other.

- [ ] **Step 5.1: Write the failing test.**

Create `tests/flow-graph.test.ts`:

```ts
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

  it('maps a grouped step: blocked first, then all archived, all finished, any working, else waiting', () => {
    expect(statusMark(['running', 'blocked', 'archived'])).toBe('⛔');
    expect(statusMark(['archived', 'archived'])).toBe('⏭');
    expect(statusMark(['done', 'archived'])).toBe('✓');
    expect(statusMark(['done', 'review'])).toBe('▶');
    expect(statusMark(['done', 'ready'])).toBe('⏳');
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
```

- [ ] **Step 5.2: Run it and see it fail.**

```bash
npx vitest run tests/flow-graph.test.ts
```

Expected: `Tests  9 failed (9)`, none of the four functions there: the first, `TypeError: (0 , planGraph) is not a function`.

- [ ] **Step 5.3: Write the adapters.**

In `src/kanban/flow.ts`, replace:

```ts
import { stripControl } from '../text.js';
```

with:

```ts
import { stripControl } from '../text.js';
import { fanOutMax, routedFrom, type Plan } from './routing.js';
```

In `src/kanban/flow.ts`, replace:

```ts
  return over || out.length > FLOW_LINES ? 'too-large' : out;
}
```

with:

```ts
  return over || out.length > FLOW_LINES ? 'too-large' : out;
}

// ---------------------------------------------------------------------------
// The adapters (§3.2)
// ---------------------------------------------------------------------------

/** A step's line in `show` as the diagram reads it (§3.2): `StepLine`'s fields it needs. */
export interface FlowStepLine {
  step: string;
  mark: string;
  state: string;
  items: number | null;
  done: number | null;
  from: string | null;
}

/** A plain DAG's task as the diagram reads it (§3.2). */
export interface FlowTask {
  ref: string;
  parents: readonly string[];
  step: string;
  item: string | null;
}

/**
 * A routed workflow's graph (§3.2): its steps, not handlers, as nodes, in the
 * plan's order, `?` for a `when`, `×≤N` for a fan-out over a step's list and
 * `×N` for one over a list param; its handlers, with the steps that route to
 * them. With `lines`, `show`'s: each step's state mark, a running fan-out's
 * items done, and where each handler was last routed from.
 */
export function planGraph(plan: Plan, lines?: readonly FlowStepLine[]): FlowGraph {
  const steps = plan.steps.filter((s) => s.handler !== true);
  const names = new Set(steps.map((s) => s.step));
  const lineOf = (step: string): FlowStepLine | undefined => lines?.find((l) => l.step === step);
  const nodes = steps.map((s): FlowNode => {
    const line = lineOf(s.step);
    const f = s.for_each;
    const max = fanOutMax(plan, s);
    const fan = f === undefined ? [] : 'step' in f ? (max === undefined ? [] : [`×≤${max}`]) : [`×${s.templates?.length ?? 0}`];
    const progress = fan.length > 0 && line?.state === 'running' && line.items !== null ? [`${line.done ?? 0}/${line.items}`] : [];
    return {
      name: s.step,
      marks: [...(s.when === undefined ? [] : ['?']), ...fan, ...progress],
      parents: s.parents.filter((p) => names.has(p)),
      ...(lines === undefined ? {} : { state: line?.mark ?? '⏳' }),
    };
  });
  const handlers = plan.steps
    .filter((s) => s.handler === true)
    .map((s): FlowHandler => ({ name: s.step, from: routedFrom(plan.steps, s.step), ...(lines === undefined ? {} : { routed: lineOf(s.step)?.from ?? null }) }));
  return { nodes, handlers };
}

/** The board statuses a task is running or in review in (§2.4). */
const WORKING = new Set(['running', 'review', 'reviewing']);

/**
 * The state mark of a plain step's tasks, by their board statuses (§2.4): `⛔`
 * if any is blocked, else `⏭` if all are archived, else `✓` if all are done or
 * archived, else `▶` if any is running or in review, else `⏳`. A task alone is
 * a step of one: `done` `✓`, running or in review `▶`, `blocked` `⛔`, `todo`
 * or `ready` `⏳`, `archived` `⏭`.
 */
export function statusMark(statuses: readonly string[]): string {
  if (statuses.includes('blocked')) return '⛔';
  if (statuses.every((s) => s === 'archived')) return '⏭';
  if (statuses.every((s) => s === 'done' || s === 'archived')) return '✓';
  if (statuses.some((s) => WORKING.has(s))) return '▶';
  return '⏳';
}

/**
 * A plain DAG's graph (§3.2): its tasks grouped by `step`, a step's parents the
 * steps of its tasks' parents but itself, `×N` for a step of more than one task
 * or of a task with an item, the steps in Kahn's order, each turn taking the
 * ready step whose first task comes first. Should grouping leave a cycle, as
 * only an applied DAG can, its tasks one node each, by ref. With `statuses`,
 * each task's board status by ref, `show`'s marks and a running step's tasks done.
 */
export function dagGraph(tasks: readonly FlowTask[], statuses?: ReadonlyMap<string, string>): FlowGraph {
  const stepOf = new Map(tasks.map((t) => [t.ref, t.step]));
  // In the order of each step's first task.
  const groups = new Map<string, FlowTask[]>();
  for (const t of tasks) groups.set(t.step, [...(groups.get(t.step) ?? []), t]);
  const parentsOf = (step: string, of: readonly FlowTask[]): string[] => [
    ...new Set(of.flatMap((t) => t.parents.flatMap((p) => stepOf.get(p) ?? [])).filter((p) => p !== step)),
  ];
  const statusOf = (t: FlowTask): string => statuses?.get(t.ref) ?? 'todo';
  const order: string[] = [];
  const placed = new Set<string>();
  for (;;) {
    const next = [...groups].find(([step, of]) => !placed.has(step) && parentsOf(step, of).every((p) => placed.has(p)));
    if (next === undefined) break;
    order.push(next[0]);
    placed.add(next[0]);
  }
  if (order.length < groups.size) {
    const refs = new Set(stepOf.keys());
    const nodes = tasks.map((t): FlowNode => ({
      name: t.ref,
      marks: [],
      parents: t.parents.filter((p) => refs.has(p)),
      ...(statuses === undefined ? {} : { state: statusMark([statusOf(t)]) }),
    }));
    return { nodes, handlers: [] };
  }
  const nodes = order.map((step): FlowNode => {
    const of = groups.get(step) ?? [];
    const fan = of.length > 1 || of.some((t) => t.item !== null) ? [`×${of.length}`] : [];
    const mark = statusMark(of.map(statusOf));
    const progress = statuses !== undefined && fan.length > 0 && mark === '▶' ? [`${of.filter((t) => statusOf(t) === 'done').length}/${of.length}`] : [];
    return { name: step, marks: [...fan, ...progress], parents: parentsOf(step, of), ...(statuses === undefined ? {} : { state: mark }) };
  });
  return { nodes, handlers: [] };
}

/**
 * The diagram of a workflow, as the four callers draw it (§3.3): from its plan,
 * with `show`'s step lines, or else from its DAG's tasks, with `show`'s board
 * statuses by ref.
 */
export function flowFor(
  plan: Plan | null,
  tasks: readonly FlowTask[],
  lines?: readonly FlowStepLine[],
  statuses?: ReadonlyMap<string, string>,
): string[] | 'too-large' {
  return flowLines(plan === null ? dagGraph(tasks, statuses) : planGraph(plan, lines));
}
```

- [ ] **Step 5.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/flow-graph.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Tests  9 passed (9)`; the typecheck is clean; unit `Tests  3876 passed (3876)`, nine new.

- [ ] **Step 5.5: Commit.**

```bash
git add src/kanban/flow.ts tests/flow-graph.test.ts
git commit -m "Build a flow diagram's graph from a routed workflow's plan or a plain DAG grouped by step, with show's states, and pick between them in one place"
```

- [ ] **Step 5.6: Check the steps are ordered by Kahn's algorithm.** With `parentsOf(step, of).every((p) => placed.has(p))` in `dagGraph` replaced by `true`, so the steps are taken in their first tasks' order whatever they wait for, `npx vitest run tests/flow-graph.test.ts` gives `Tests  2 failed | 7 passed (9)`: the fan-in drawn before its second parent, and the cycle no longer found. Undo it with `git checkout src/kanban/flow.ts`.

---

## Phase 3: the four callers

Tasks 6 and 7. The terminal's preview and show, then chat's, draw the diagram above today's lines, each through `flowFor`. Phase 3 ends green.

---

### Task 6: The terminal's preview and show

**Files:**

- Modify: `src/cli/plain.ts`, `src/cli/operator.ts`, `tests/mt-kanban-workflow.test.ts`, `tests/mt-terminal-people.test.ts`, `tests/routing-preview.test.ts`, `tests/routing-show.test.ts`, `tests/wake-created-via.test.ts`

§3.3. `flowText` gives the diagram's lines then a blank line, the fallback line then a blank line, or nothing for an empty graph; unindented, as drawn and masked. `previewText` takes the DAG's tasks after its plan, both required now, and the operator's preview passes `shaped.dag.tasks`. `instanceText`'s view gains `instance.plan`, `instance.dag.tasks`, and its step lines' `items`, `done` and `from`; it draws from the stored plan and the step lines, or the stored DAG and its members' statuses by ref. `--json`, `--dag` and `--plan` print no diagram, as `show`'s lines are not printed for them. The tests that pin the terminal's output gain the diagram at its top, today's lines unchanged below; `routing-show.test.ts` checks `--json`'s step fields are still the five it picked, and that `--dag` and `--plan` hold no diagram. The test view built by hand gains `plan: null` and `tasks: []`.

- [ ] **Step 6.1: Write the failing tests.**

In `tests/mt-kanban-workflow.test.ts`, replace:

```ts
    expect(plain.out.split('\n')).toEqual([
      'vendor-eval would make 4 tasks, on board default:',
```

with:

```ts
    // The flow diagram, a blank line, then the summary as before (flow diagram spec §3.3).
    expect(plain.out.split('\n')).toEqual([
      '● shortlist',
      '● evaluate ×2',
      '● recommend',
      '',
      'vendor-eval would make 4 tasks, on board default:',
```

In `tests/mt-kanban-workflow.test.ts`, replace:

```ts
    expect(shown[0]).toBe(`vendor-eval (${id}): running, 0 of 3 done, on board default`);
```

with:

```ts
    expect(shown.slice(0, 5)).toEqual(['● ⏳ shortlist', '● ⏳ evaluate ×1', '● ⏳ recommend', '', `vendor-eval (${id}): running, 0 of 3 done, on board default`]);
```

In `tests/mt-kanban-workflow.test.ts`, replace:

```ts
    expect((await mt(['show', id])).out.split('\n')[0]).toBe(`vendor-eval (${id}): archived, 3 of 3 finished, on board default`);
```

with:

```ts
    expect((await mt(['show', id])).out.split('\n')[4]).toBe(`vendor-eval (${id}): archived, 3 of 3 finished, on board default`);
```

In `tests/mt-terminal-people.test.ts`, replace:

```ts
    expect(r.out).toMatch(/^ask would make 1 task, on board default:\n {2}ask {2}Ask x {2}lark:on_bob/);
```

with:

```ts
    expect(r.out).toMatch(/^● ask\n\nask would make 1 task, on board default:\n {2}ask {2}Ask x {2}lark:on_bob/);
```

In `tests/routing-preview.test.ts`, replace:

```ts
    const r = preview();
    expect(renderPreview('vi-workflow', r.dag, (n) => n, undefined, 'default', r.plan).split('\n')).toEqual([
```

with:

```ts
    const r = preview();
    const flow = [
      '● intake',
      '├─╮',
      '● │ va ?',
      '├─┼─┬─╮',
      '● │ │ │ verify ?',
      '│ │ ● │ exposure ×≤100',
      '│ ● │ │ registry ?',
      '├─┴─┴─╯',
      '● report',
      '● patch ?',
      '↪ escalate ◀ va',
    ];
    expect(renderPreview('vi-workflow', r.dag, (n) => n, undefined, 'default', r.plan).split('\n')).toEqual([
```

In `tests/routing-preview.test.ts`, replace:

```ts
    expect(previewText('vi-workflow', 'vi', previewLines(r.dag), r.plan)).toEqual([
      'vi-workflow would make 1 task now, and up to 108 more as results come, on board vi:',
```

with:

```ts
    expect(previewText('vi-workflow', 'vi', previewLines(r.dag), r.plan, r.dag.tasks)).toEqual([
      ...flow,
      '',
      'vi-workflow would make 1 task now, and up to 108 more as results come, on board vi:',
```

In `tests/routing-show.test.ts`, replace:

```ts
    expect(anon(plain.out)).toContain('↪ escalate: routed from va (gave up), standing in\n  k_… escalate:1 done · role vi-coordinator');
    const json = JSON.parse((await mt(id, '--json')).out) as { steps: unknown[] };
```

with:

```ts
    expect(anon(plain.out).split('\n').slice(0, 13)).toEqual([
      '● ✓ intake',
      '├─╮',
      '● │ ✓ va ?',
      '├─┼─┬─╮',
      '● │ │ │ ⏭ verify ?',
      '│ │ ● │ ▶ exposure ×≤100 1/3',
      '│ ● │ │ ⏭ registry ?',
      '├─┴─┴─╯',
      '● ⏳ report',
      '● ⏭ patch ?',
      '↪ escalate ◀ from va',
      '',
      'vi-workflow (w_…): running, 6 of 10 done, on board vi',
    ]);
    expect(anon(plain.out)).toContain('↪ escalate: routed from va (gave up), standing in\n  k_… escalate:1 done · role vi-coordinator');
    const json = JSON.parse((await mt(id, '--json')).out) as { steps: object[] };
    // --json picks its fields one by one: the step lines' done and from are not among them.
    for (const s of json.steps) expect(Object.keys(s)).toEqual(['step', 'state', 'why', 'items', 'routes']);
```

In `tests/routing-show.test.ts`, replace:

```ts
    expect(JSON.parse(dag.out)).toMatchObject({ workflow: 'vi-workflow', tasks: [{ ref: 'intake' }] });
```

with:

```ts
    expect(JSON.parse(dag.out)).toMatchObject({ workflow: 'vi-workflow', tasks: [{ ref: 'intake' }] });
    expect(`${dag.out}${plan.out}`).not.toContain('●');
```

In `tests/wake-created-via.test.ts`, replace:

```ts
    instance: { instanceId: 'wf_one', name: 'flow', board: 'default', createdBy: ALICE, createdVia: { kind }, createdAt: 0, dag: { params: {} } },
```

with:

```ts
    instance: { instanceId: 'wf_one', name: 'flow', board: 'default', createdBy: ALICE, createdVia: { kind }, createdAt: 0, plan: null, dag: { params: {}, tasks: [] } },
```

- [ ] **Step 6.2: Run them and see them fail.**

```bash
npx vitest run tests/mt-kanban-workflow.test.ts tests/mt-terminal-people.test.ts tests/routing-preview.test.ts tests/routing-show.test.ts tests/wake-created-via.test.ts
```

Expected: `Test Files  4 failed | 1 passed (5)`, `Tests  5 failed | 34 passed (39)`, each output with no diagram above it: the routed file's `previewText`, `expected [ …(10) ] to deeply equal [ Array(22) ]` (its `renderPreview` half still passes); the person's preview, `expected 'ask would make 1 task, on board defau…' to match /^● ask\n\nask would make 1 task, on b…/`; the routed instance's `mt` show, `expected [ …(13) ] to deeply equal [ '● ✓ intake', '├─╮', …(11) ]`; and `mt`'s plain preview and show, `expected [ …(6) ] to deeply equal [ Array(10) ]` and `expected [ …(5) ] to deeply equal [ '● ⏳ shortlist', …(4) ]`. `wake-created-via.test.ts` passes: its change is to the view's type.

- [ ] **Step 6.3: Draw the diagram at the terminal.**

In `src/cli/plain.ts`, replace:

```ts
import { laterCount, laterLines, type Plan } from '../kanban/routing.js';
```

with:

```ts
import { FLOW_TOO_LARGE, flowFor, type FlowTask } from '../kanban/flow.js';
import { laterCount, laterLines, type Plan } from '../kanban/routing.js';
```

In `src/cli/plain.ts`, replace:

```ts
/**
 * `mt kanban workflow preview` (workflows spec §6): what a start would make, as chat's
 * preview says it, a line a task with its ref, its title, its assignee, its
 * parents' refs and how many gates it has, and that nothing was made.
 */
export function previewText(name: string, board: string, lines: readonly PreviewLine[], plan: Plan | null = null): string[] {
```

with:

```ts
/**
 * A workflow's flow diagram as the terminal prints it (flow diagram spec §3.3):
 * its lines, or the line said in place of a graph too large to draw, then a
 * blank line; nothing for an empty graph. Masked as it was drawn, unescaped.
 */
function flowText(flow: string[] | 'too-large'): string[] {
  if (flow === 'too-large') return [FLOW_TOO_LARGE, ''];
  return flow.length === 0 ? [] : [...flow, ''];
}

/**
 * `mt kanban workflow preview` (workflows spec §6): what a start would make, as chat's
 * preview says it, a line a task with its ref, its title, its assignee, its
 * parents' refs and how many gates it has, and that nothing was made; above
 * them, the flow diagram of its plan, or of its DAG's tasks (flow diagram spec §3.3).
 */
export function previewText(name: string, board: string, lines: readonly PreviewLine[], plan: Plan | null, tasks: readonly FlowTask[]): string[] {
```

In `src/cli/plain.ts`, replace:

```ts
  return [
    `${line(name, 80)} would make ${plan === null ? `${n} task${n === 1 ? '' : 's'}` : laterCount(plan, n)}, on board ${line(board, 80)}:`,
```

with:

```ts
  return [
    ...flowText(flowFor(plan, tasks)),
    `${line(name, 80)} would make ${plan === null ? `${n} task${n === 1 ? '' : 's'}` : laterCount(plan, n)}, on board ${line(board, 80)}:`,
```

In `src/cli/plain.ts`, replace:

```ts
/** `mt kanban workflow show` (workflows spec §10): the instance, every member by step, and its related tasks apart, uncut. */
export function instanceText(view: {
  instance: { instanceId: string; name: string | null; board: string; createdBy: string; createdVia: { kind: string }; createdAt: number; dag: { params: Readonly<Record<string, string | readonly string[]>> } };
```

with:

```ts
/**
 * `mt kanban workflow show` (workflows spec §10): the instance, every member by step, and its related tasks apart, uncut;
 * above them, the flow diagram of its stored plan and step lines, or of its stored DAG and its members' statuses (flow diagram spec §3.3).
 */
export function instanceText(view: {
  instance: {
    instanceId: string;
    name: string | null;
    board: string;
    createdBy: string;
    createdVia: { kind: string };
    createdAt: number;
    plan: Plan | null;
    dag: { params: Readonly<Record<string, string | readonly string[]>>; tasks: readonly FlowTask[] };
  };
```

In `src/cli/plain.ts`, replace:

```ts
  /** A routed instance's step lines (workflow routing spec §12.1). */
  steps?: readonly { step: string; mark: string; text: string; state: string }[];
  routingFailed?: { at: number; error: string };
}): string[] {
  const { instance } = view;
```

with:

```ts
  /** A routed instance's step lines (workflow routing spec §12.1). */
  steps?: readonly { step: string; mark: string; text: string; state: string; items: number | null; done: number | null; from: string | null }[];
  routingFailed?: { at: number; error: string };
}): string[] {
  const { instance } = view;
  const statuses = new Map(view.members.flatMap((m) => (m.ref === undefined ? [] : [[m.ref, m.status] as const])));
```

In `src/cli/plain.ts`, replace:

```ts
  const out = [
    `${line(instance.name ?? '(no workflow)', 80)} (${instance.instanceId}): ${view.status === 'blocked' ? `blocked (${view.blocked})` : view.status}, ${membersDone(view)}, on board ${line(instance.board, 80)}`,
```

with:

```ts
  const out = [
    ...flowText(flowFor(instance.plan, instance.dag.tasks, view.steps ?? [], statuses)),
    `${line(instance.name ?? '(no workflow)', 80)} (${instance.instanceId}): ${view.status === 'blocked' ? `blocked (${view.blocked})` : view.status}, ${membersDone(view)}, on board ${line(instance.board, 80)}`,
```

In `src/cli/operator.ts`, replace:

```ts
  else for (const l of previewText(name, boardName, previewLines(shaped.dag), expanded.plan)) io.out(l);
```

with:

```ts
  else for (const l of previewText(name, boardName, previewLines(shaped.dag), expanded.plan, shaped.dag.tasks)) io.out(l);
```

- [ ] **Step 6.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/mt-kanban-workflow.test.ts tests/mt-terminal-people.test.ts tests/routing-preview.test.ts tests/routing-show.test.ts tests/wake-created-via.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Test Files  5 passed (5)`, `Tests  39 passed (39)`; the typecheck is clean; unit `Tests  3876 passed (3876)`, none new.

- [ ] **Step 6.5: Commit.**

```bash
git add src/cli/plain.ts src/cli/operator.ts tests/mt-kanban-workflow.test.ts tests/mt-terminal-people.test.ts tests/routing-preview.test.ts tests/routing-show.test.ts tests/wake-created-via.test.ts
git commit -m "Print a workflow's flow diagram above mt kanban workflow preview and show, from its plan or its DAG and its tasks' statuses"
```

- [ ] **Step 6.6: Check a plain instance's show draws its states.** With `flowFor(instance.plan, instance.dag.tasks, view.steps ?? [], statuses)` in `instanceText` replaced by `flowFor(instance.plan, instance.dag.tasks, view.steps ?? [])`, `npx vitest run tests/mt-kanban-workflow.test.ts` gives `Tests  1 failed | 13 passed (14)`: the plain instance's show drawn as a preview, with no state marks. Undo it with `git checkout src/cli/plain.ts`.

### Task 7: Chat's preview and show

**Files:**

- Create: `tests/flow-replies.test.ts`
- Modify: `src/kanban/chat-render.ts`, `tests/kanban-workflow-chat.test.ts`, `tests/kanban-workflow-board-fronts.test.ts`, `tests/routing-preview.test.ts`, `tests/routing-show.test.ts`, `tests/routing-gateway.e2e.ts`

§3.3 and §4. `flowHead` gives the diagram as a reply opens with it: `` ``` ``, its lines, `` ``` ``, then a blank line; the fallback line, plain, then a blank line; or nothing. The lines are `flowLines`' own, masked with `stripControl` and `redactKnownSecrets` and never escaped: no `label`, no `forDisplay`. `flowFitted` keeps that head unless the reply with no list line kept, its head, its "more" line and its tail, is already `WORKFLOW_REPLY_MAX` long or more, when the fallback line takes its place. `renderPreview`'s DAG task type gains `step` and `item` (`FlowTask`), and its head goes through `fitted` with the diagram before it; `renderInstance`'s view is widened as `instanceText`'s was, and its own loop keeps the diagram whole while it cuts the list. `chat.ts` passes the service's `r.dag` and `r.view`, which have every field already, so its two call sites are unchanged. The tests that pin chat's replies gain the code block at their top; `routing-preview.test.ts`'s plan past the cap, whose `va` has seven children, gets the fallback line, plain; the end-to-end test of the vi instance checks the block reaches the chat whole; the new test checks the reply's size, both ways.

- [ ] **Step 7.1: Write the failing tests.**

Create `tests/flow-replies.test.ts`:

````ts
import { describe, expect, it } from 'vitest';
import { WORKFLOW_REPLY_MAX, renderInstance } from '../src/kanban/chat-render.js';
import { FLOW_TOO_LARGE, flowFor } from '../src/kanban/flow.js';
import type { Plan } from '../src/kanban/routing.js';
import { NOW } from './helpers/kanban.js';

/**
 * The flow diagram in a chat reply's head (flow diagram spec §3.3): kept whole
 * while the step list is cut, and replaced by the fallback line when the reply
 * with no list line kept would already be too long, so a reply never ends
 * inside an open code block.
 */

/** Fifty steps in a chain, each name long enough to fill its line. */
const NAMES = Array.from({ length: 50 }, (_, i) => `step-${String(i).padStart(2, '0')}-${'x'.repeat(40)}`);
const PLAN: Plan = {
  format: 1,
  steps: NAMES.map((step, i) => ({ step, made: 'start', parents: i === 0 ? [] : [NAMES[i - 1] ?? ''], outputs: {}, on_blocked: 'wait', on_gave_up: 'wait' })),
};
const STEPS = NAMES.map((step) => ({ step, mark: '✓', text: `${step}: done`, state: 'done', items: null, done: null, from: null }));

function view(params: Record<string, string>, routingFailed?: { at: number; error: string }) {
  return {
    instance: { instanceId: 'w_1', name: 'long', board: 'default', createdBy: 'operator:me', createdVia: { kind: 'operator' }, createdAt: NOW, plan: PLAN, dag: { params, tasks: [] } },
    description: 'd'.repeat(400),
    members: [],
    related: [],
    relatedInstances: [],
    status: 'done',
    done: 50,
    total: 50,
    blocked: 0,
    steps: STEPS,
    ...(routingFailed === undefined ? {} : { routingFailed }),
  };
}

describe("the diagram in a reply's head", () => {
  it('is kept whole in its code block while the step list is cut', () => {
    const text = renderInstance(view({}), 'default', () => 'nobody', () => undefined);
    const lines = text.split('\n');
    expect(lines[0]).toBe('```');
    expect(lines[1]).toBe(`● ✓ step-00-${'x'.repeat(26)}…`);
    expect(lines[51]).toBe('```');
    expect(lines.filter((l) => l === '```')).toHaveLength(2);
    expect(text.length).toBeLessThan(WORKFLOW_REPLY_MAX);
    expect(lines.at(-1)).toMatch(/^… and \d+ more lines: `mt kanban workflow show w_1` at the terminal gives every one\.$/);
  });

  it('is replaced by the fallback line, plain, when the reply with no list line kept would pass the limit', () => {
    const params = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`param-${String(n).padStart(2, '0')}-${'p'.repeat(30)}`, 'v'.repeat(300)]));
    // The graph itself is drawn: it is the reply's size that puts the fallback line in its place.
    expect(flowFor(PLAN, [], STEPS)).toHaveLength(50);
    const text = renderInstance(view(params, { at: NOW, error: 'e'.repeat(600) }), 'default', () => 'nobody', () => undefined);
    const lines = text.split('\n');
    expect(lines.slice(0, 3)).toEqual([FLOW_TOO_LARGE, '', '**long** `w_1`: done, 50 of 50 done']);
    expect(text).not.toContain('```');
    expect(text.length).toBeLessThan(WORKFLOW_REPLY_MAX);
  });
});
````

In `tests/kanban-workflow-chat.test.ts`, replace:

```ts
    expect(r).toEqual({
      text: [
        'vendor-eval would make 3 tasks:',
```

with:

````ts
    expect(r).toEqual({
      text: [
        '```',
        '● shortlist',
        '● evaluate ×1',
        '● recommend',
        '```',
        '',
        'vendor-eval would make 3 tasks:',
````

In `tests/kanban-workflow-chat.test.ts`, replace:

```ts
      instance: { instanceId: 'w_1', name: 'big', board: 'default', createdBy: 'operator:me', createdVia: { kind: 'operator' }, createdAt: NOW, dag: { params } },
```

with:

```ts
      instance: { instanceId: 'w_1', name: 'big', board: 'default', createdBy: 'operator:me', createdVia: { kind: 'operator' }, createdAt: NOW, plan: null, dag: { params, tasks: [] } },
```

In `tests/kanban-workflow-chat.test.ts`, replace:

```ts
    const few = renderInstance({ ...view, instance: { ...view.instance, dag: { params: { topic: 'logs' } } } }, 'default', () => 'nobody', () => undefined);
```

with:

```ts
    const few = renderInstance({ ...view, instance: { ...view.instance, dag: { params: { topic: 'logs' }, tasks: [] } } }, 'default', () => 'nobody', () => undefined);
```

In `tests/kanban-workflow-chat.test.ts`, replace:

```ts
    expect(shown[0]).toBe(`**vendor-eval** \`${id}\`: running, 0 of 4 done`);
```

with:

````ts
    expect(shown.slice(0, 7)).toEqual(['```', '● ⏳ shortlist', '● ⏳ evaluate ×2', '● ⏳ recommend', '```', '', `**vendor-eval** \`${id}\`: running, 0 of 4 done`]);
````

In `tests/kanban-workflow-chat.test.ts`, replace:

```ts
    expect((await chat.run(`workflow show ${id}`, message(TEAM), TEAM)).text.split('\n')[0]).toBe(`**vendor-eval** \`${id}\`: archived, 4 of 4 finished`);
```

with:

````ts
    expect((await chat.run(`workflow show ${id}`, message(TEAM), TEAM)).text.split('\n').slice(0, 7)).toEqual([
      '```',
      '● ⏭ shortlist',
      '● ⏭ evaluate ×2',
      '● ⏭ recommend',
      '```',
      '',
      `**vendor-eval** \`${id}\`: archived, 4 of 4 finished`,
    ]);
````

In `tests/kanban-workflow-chat.test.ts`, replace:

```ts
    expect((await chat.run(`workflow show ${id}`, message(TEAM), TEAM)).text.split('\n')[0]).toBe(
      `**vendor-eval** \`${id}\`: running, 0 of 4 done · board: **research**`,
```

with:

```ts
    expect((await chat.run(`workflow show ${id}`, message(TEAM), TEAM)).text.split('\n')[6]).toBe(
      `**vendor-eval** \`${id}\`: running, 0 of 4 done · board: **research**`,
```

In `tests/kanban-workflow-board-fronts.test.ts`, replace:

```ts
    expect((await say('workflow preview vi-sync')).split('\n')[0]).toBe('vi-sync would make 1 task, on board **vi**:');
    expect((await say('workflow preview plain')).split('\n')[0]).toBe('plain would make 1 task:');
```

with:

```ts
    // Below the flow diagram's code block and its blank line (flow diagram spec §3.3).
    expect((await say('workflow preview vi-sync')).split('\n')[4]).toBe('vi-sync would make 1 task, on board **vi**:');
    expect((await say('workflow preview plain')).split('\n')[4]).toBe('plain would make 1 task:');
```

In `tests/routing-preview.test.ts`, replace:

```ts
    expect(renderPreview('vi-workflow', r.dag, (n) => n, undefined, 'default', r.plan).split('\n')).toEqual([
      'vi-workflow would make 1 task now, and up to 108 more as results come, on board **vi**:',
```

with:

````ts
    expect(renderPreview('vi-workflow', r.dag, (n) => n, undefined, 'default', r.plan).split('\n')).toEqual([
      '```',
      ...flow,
      '```',
      '',
      'vi-workflow would make 1 task now, and up to 108 more as results come, on board **vi**:',
````

In `tests/routing-preview.test.ts`, replace:

```ts
    expect(renderPreview('vi-workflow', r.dag, (n) => n, undefined, 'vi', more).split('\n')[0]).toBe('vi-workflow would make 1 task now, and up to 508 more as results come, at most 500 in all, on board **vi**:');
```

with:

```ts
    // va's seven children take more than 6 columns: the diagram's place says so, plainly, not in a code block (flow diagram spec §2.5).
    expect(renderPreview('vi-workflow', r.dag, (n) => n, undefined, 'vi', more).split('\n').slice(0, 3)).toEqual([
      '(too large to draw; the steps are listed below)',
      '',
      'vi-workflow would make 1 task now, and up to 508 more as results come, at most 500 in all, on board **vi**:',
    ]);
```

In `tests/routing-show.test.ts`, replace:

```ts
    // Chat's markdown escapes the parentheses, as every label does.
    expect(anon(text).split('\n').slice(3)).toEqual([
```

with:

````ts
    // The flow diagram first, in a code block, unescaped (flow diagram spec §3.3).
    expect(anon(text).split('\n').slice(0, 14)).toEqual([
      '```',
      '● ✓ intake',
      '├─╮',
      '● │ ✓ va ?',
      '├─┼─┬─╮',
      '● │ │ │ ⏭ verify ?',
      '│ │ ● │ ▶ exposure ×≤100 1/3',
      '│ ● │ │ ⏭ registry ?',
      '├─┴─┴─╯',
      '● ⏳ report',
      '● ⏭ patch ?',
      '↪ escalate ◀ from va',
      '```',
      '',
    ]);
    // Chat's markdown escapes the parentheses, as every label does.
    expect(anon(text).split('\n').slice(17)).toEqual([
````

In `tests/routing-show.test.ts`, replace:

```ts
    expect(anon(text).split('\n')[0]).toBe('**vi-workflow** `w_…`: running, 6 of 10 done · board: **vi**');
```

with:

```ts
    expect(anon(text).split('\n')[14]).toBe('**vi-workflow** `w_…`: running, 6 of 10 done · board: **vi**');
```

In `tests/routing-gateway.e2e.ts`, replace:

```ts
    expect(lark.texts.at(-1)?.text.split('\n')[0]).toBe(`**vi-workflow** \`${id}\`: done, 10 of 10 done`);
```

with:

````ts
    // The flow diagram reaches the chat whole, in its code block, above the reply's head (flow diagram spec §3.3).
    expect(lark.texts.at(-1)?.text.split('\n').slice(0, 15)).toEqual([
      '```',
      '● ✓ intake',
      '├─┬─╮',
      '● │ │ ✓ va ?',
      '├─┼─┼─╮',
      '● │ │ │ ⏭ verify ?',
      '│ ● │ │ ✓ exposure ×≤100',
      '│ │ ● │ ⏭ registry ?',
      '├─┴─┴─╯',
      '● ✓ report',
      '● ⏭ patch ?',
      '↪ escalate ◀ from va',
      '```',
      '',
      `**vi-workflow** \`${id}\`: done, 10 of 10 done`,
    ]);
````

- [ ] **Step 7.2: Run them and see them fail.**

```bash
npx vitest run tests/flow-replies.test.ts tests/kanban-workflow-chat.test.ts tests/kanban-workflow-board-fronts.test.ts tests/routing-preview.test.ts tests/routing-show.test.ts
npx vitest run --project e2e tests/routing-gateway.e2e.ts
```

Expected: unit `Test Files  5 failed (5)`, `Tests  9 failed | 47 passed (56)`, each reply with no code block: the two reply-size tests (``expected '**long** `w_1`: done, 50 of 50 done' to be '```' // Object.is equality``, and `expected [ …(3) ] to deeply equal [ …(3) ]`), the routed preview and the preview past the cap, chat's preview, its two shows of a plain instance and its show of the vi instance, and the preview's board line (`expected undefined to be 'vi-sync would make 1 task, on board *…' // Object.is equality`); e2e `Tests  1 failed (1)`, ``expected [ …(15) ] to deeply equal [ '```', '● ✓ intake', '├─┬─╮', …(12) ]``.

- [ ] **Step 7.3: Draw the diagram in chat.**

In `src/kanban/chat-render.ts`, replace:

```ts
import { laterCount, laterLines, type Plan } from './routing.js';
```

with:

```ts
import { FLOW_TOO_LARGE, flowFor, type FlowTask } from './flow.js';
import { laterCount, laterLines, type Plan } from './routing.js';
```

In `src/kanban/chat-render.ts`, replace:

```ts
/** A DAG's name as a reply says it: its workflow's, or "(no workflow)" for one with none (workflows spec §10). */
```

with:

````ts
/**
 * The flow diagram as a reply opens with it (flow diagram spec §3.3): in a code
 * block, its lines masked as they were drawn and never escaped, since a code
 * block takes none, then a blank line; for a graph too large to draw, the line
 * said in its place, plain; nothing for an empty graph.
 */
function flowHead(flow: string[] | 'too-large'): string[] {
  if (flow === 'too-large') return [FLOW_TOO_LARGE, ''];
  return flow.length === 0 ? [] : ['```', ...flow, '```', ''];
}

/**
 * The diagram's head, or the fallback line's when the reply with no list line
 * kept, `bare` its render from a head, is already `WORKFLOW_REPLY_MAX` long or
 * more: the head is kept whole, so a reply never ends inside an open code block
 * (flow diagram spec §3.3).
 */
function flowFitted(flow: string[] | 'too-large', bare: (top: readonly string[]) => string): string[] {
  const drawn = flowHead(flow);
  return bare(drawn).length < WORKFLOW_REPLY_MAX ? drawn : flowHead('too-large');
}

/** A DAG's name as a reply says it: its workflow's, or "(no workflow)" for one with none (workflows spec §10). */
````

In `src/kanban/chat-render.ts`, replace:

```ts
 * for a routed file (workflow routing spec §12.3), then each step made later, in the words of a check, and how many it could make.
 */
export function renderPreview(
  name: string,
  dag: { board: string | null; tasks: readonly { ref: string; title: string; assignee: string | null; parents: readonly string[]; gates: readonly unknown[] }[] },
```

with:

```ts
 * for a routed file (workflow routing spec §12.3), then each step made later, in the words of a check, and how many it could make;
 * above them, the flow diagram of its plan, or of its DAG's tasks (flow diagram spec §3.3).
 */
export function renderPreview(
  name: string,
  dag: { board: string | null; tasks: readonly (FlowTask & { title: string; assignee: string | null; gates: readonly unknown[] })[] },
```

In `src/kanban/chat-render.ts`, replace:

```ts
  return fitted(
    [`${label(name)} would make ${counted}${board}:`],
    [...lines, ...later],
    [`Nothing was made: \`/kanban workflow start ${label(name)}\`, with these params, makes it.`],
    (more) => `… and ${more} more.`,
  );
}
```

with:

```ts
  const head = [`${label(name)} would make ${counted}${board}:`];
  const listed = [...lines, ...later];
  const tail = [`Nothing was made: \`/kanban workflow start ${label(name)}\`, with these params, makes it.`];
  const more = (left: number): string => `… and ${left} more.`;
  const top = flowFitted(flowFor(plan ?? null, dag.tasks), (t) => fitted([...t, ...head], [], tail, more, listed.length));
  return fitted([...top, ...head], listed, tail, more);
}
```

In `src/kanban/chat-render.ts`, replace:

```ts
/** `/kanban workflow show` (workflows spec §10): the instance, its steps' tasks in position order, its related tasks apart, cut to fit. */
export function renderInstance(
  view: {
    instance: { instanceId: string; name: string | null; board: string; createdBy: string; createdVia: { kind: string }; createdAt: number; dag: { params: Readonly<Record<string, string | readonly string[]>> } };
```

with:

```ts
/**
 * `/kanban workflow show` (workflows spec §10): the instance, its steps' tasks in position order, its related tasks apart, cut to fit;
 * above them, the flow diagram of its stored plan and step lines, or of its stored DAG and its members' statuses (flow diagram spec §3.3).
 */
export function renderInstance(
  view: {
    instance: {
      instanceId: string;
      name: string | null;
      board: string;
      createdBy: string;
      createdVia: { kind: string };
      createdAt: number;
      plan: Plan | null;
      dag: { params: Readonly<Record<string, string | readonly string[]>>; tasks: readonly FlowTask[] };
    };
```

In `src/kanban/chat-render.ts`, replace:

```ts
    /** A routed instance's step lines (workflow routing spec §12.1). */
    steps?: readonly { step: string; mark: string; text: string; state: string }[];
    routingFailed?: { at: number; error: string };
  },
  chatBoard: string,
```

with:

```ts
    /** A routed instance's step lines (workflow routing spec §12.1). */
    steps?: readonly { step: string; mark: string; text: string; state: string; items: number | null; done: number | null; from: string | null }[];
    routingFailed?: { at: number; error: string };
  },
  chatBoard: string,
```

In `src/kanban/chat-render.ts`, replace:

```ts
  // Every line counts here, not only the tasks': as many as fit, then what was cut.
  let kept = lines.length;
  const render = (n: number): string =>
    [...head, ...lines.slice(0, n), ...(n < lines.length ? [`… and ${lines.length - n} more lines: \`mt kanban workflow show ${instance.instanceId}\` at the terminal gives every one.`] : [])].join('\n');
  while (kept > 0 && render(kept).length >= WORKFLOW_REPLY_MAX) kept -= 1;
  return render(kept);
}
```

with:

```ts
  // Every line counts here, not only the tasks': as many as fit, then what was cut, the diagram's head kept whole.
  const draw = (top: readonly string[], n: number): string =>
    [...top, ...head, ...lines.slice(0, n), ...(n < lines.length ? [`… and ${lines.length - n} more lines: \`mt kanban workflow show ${instance.instanceId}\` at the terminal gives every one.`] : [])].join('\n');
  const statuses = new Map(view.members.flatMap((m) => (m.ref === undefined ? [] : [[m.ref, m.status] as const])));
  const top = flowFitted(flowFor(instance.plan, instance.dag.tasks, view.steps ?? [], statuses), (t) => draw(t, 0));
  let kept = lines.length;
  while (kept > 0 && draw(top, kept).length >= WORKFLOW_REPLY_MAX) kept -= 1;
  return draw(top, kept);
}
```

- [ ] **Step 7.4: Run them and see them pass, then everything.**

```bash
npx vitest run tests/flow-replies.test.ts tests/kanban-workflow-chat.test.ts tests/kanban-workflow-board-fronts.test.ts tests/routing-preview.test.ts tests/routing-show.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
npx vitest run --project e2e
```

Expected: `Test Files  5 passed (5)`, `Tests  56 passed (56)`; the typecheck is clean; unit `Tests  3878 passed (3878)`, two new; e2e `Tests  236 passed (236)`.

- [ ] **Step 7.5: Commit.**

```bash
git add src/kanban/chat-render.ts tests/flow-replies.test.ts tests/kanban-workflow-chat.test.ts tests/kanban-workflow-board-fronts.test.ts tests/routing-preview.test.ts tests/routing-show.test.ts tests/routing-gateway.e2e.ts
git commit -m "Open chat's workflow preview and show with the flow diagram in a code block, kept whole as the list is cut, or one line when the reply has no room"
```

- [ ] **Step 7.6: Check the reply's size decides.** With `bare(drawn).length < WORKFLOW_REPLY_MAX ? drawn : flowHead('too-large')` in `flowFitted` replaced by `drawn`, `npx vitest run tests/flow-replies.test.ts` gives `Tests  1 failed | 1 passed (2)`: the long head keeps its code block. Undo it with `git checkout src/kanban/chat-render.ts`.

---

## Phase 4: the guide and the checks

Tasks 8 and 9. The guide says what the diagram draws, and the whole branch is checked, by the tests, by a real Lark chat, and by the final review. Phase 4 ends green, and the branch merges.

---

### Task 8: The guide

**Files:**

- Create: `tests/docs-flow.test.ts`
- Modify: `docs/kanban-guide.md`

§7. A new `### The flow diagram`, the last section of `## 12. Workflows`, after `### Routing on results` and its aggregate step, before `## 13. Recipes: graphs of tasks`. Its example is the preview's diagram of the vi file that section gives, marked `<!-- example: flow vi-workflow -->`, and the test draws it from the code; then the lanes, the fork and join lines and `┼`; the marks `?`, `×≤N`, `×N` (a list-param fan-out one node) and `D/T`; the handlers' `↪` and `·`; the state marks; the 40-character line and the fallback line; and that the list below it has the words. The test reads the section as `tests/docs-routing.test.ts` reads the guide, and checks it has no long dash.

- [ ] **Step 8.1: Write the failing test.**

Create `tests/docs-flow.test.ts`:

````ts
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FLOW_TOO_LARGE, flowFor } from '../src/kanban/flow.js';
import { testDb, type TestDb } from './helpers/db.js';
import { ALICE, VIA } from './helpers/kanban.js';
import { viBoard } from './helpers/routing.js';

/**
 * The flow diagram in the guide (flow diagram spec §7): its example, the
 * preview of the guide's own vi file as the code draws it, and every mark the
 * diagram has, said in the section on it.
 */

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

function example(doc: string, marker: string): string[] {
  const lines = read(doc).split('\n');
  const at = lines.findIndex((l) => l.trim() === `<!-- example: ${marker} -->`);
  if (at === -1) throw new Error(`${doc} has no example ${marker}`);
  const end = lines.findIndex((l, i) => i > at + 1 && l.trim() === '```');
  return lines.slice(at + 2, end);
}

function section(doc: string, heading: string): string {
  const lines = read(doc).split('\n');
  const at = lines.indexOf(heading);
  if (at === -1) throw new Error(`${doc} has no ${heading}`);
  const end = lines.findIndex((l, i) => i > at && /^#{1,3} /.test(l));
  return lines.slice(at, end === -1 ? undefined : end).join('\n');
}

let h: TestDb;
beforeEach(() => {
  h = testDb();
});
afterEach(() => h.close());

describe('the flow diagram in the guide', () => {
  it("draws the guide's vi file as its preview does", () => {
    const r = viBoard(h).service.previewWorkflow({ workflow: 'vi-workflow', params: { from: 'json', params: { case: 'CVE-1' } }, createdBy: ALICE, createdVia: VIA, board: 'vi' });
    if (!r.ok) throw new Error(r.message);
    expect(example('docs/kanban-guide.md', 'flow vi-workflow')).toEqual(flowFor(r.plan, r.dag.tasks));
  });

  it('says every mark, the passing lane, the list-param fan-out, the fallback line, and that the list has the words', () => {
    const text = section('docs/kanban-guide.md', '### The flow diagram');
    for (const said of [
      '`?`',
      '`×≤N`',
      '`×N`: a fan-out over a list param, one node',
      '`D/T`',
      '`↪ escalate ◀ va`',
      '`↪ escalate ◀ from va`',
      '`· escalate ◀ va`',
      '`✓` done or stood in for',
      '`▶` running',
      '`⏳` waiting',
      '`⏭` skipped or archived',
      '`⛔` blocked',
      'A `┼` is a lane passing across a fork or join line, not meeting it',
      `\`${FLOW_TOO_LARGE}\``,
      'the list below it',
    ]) {
      expect(text.replace(/\s*\n\s*/g, ' ')).toContain(said);
    }
    expect(text.includes('\u2014')).toBe(false);
  });
});
````

- [ ] **Step 8.2: Run it and see it fail.**

```bash
npx vitest run tests/docs-flow.test.ts
```

Expected: `Tests  2 failed (2)`: `Error: docs/kanban-guide.md has no example flow vi-workflow`, and `Error: docs/kanban-guide.md has no ### The flow diagram`.

- [ ] **Step 8.3: Write the section.**

In `docs/kanban-guide.md`, replace:

```md
fan-out and the join: [docs/specs/2026-11-26-workflow-routing-design.md](specs/2026-11-26-workflow-routing-design.md).

## 13. Recipes: graphs of tasks
```

with:

````md
fan-out and the join: [docs/specs/2026-11-26-workflow-routing-design.md](specs/2026-11-26-workflow-routing-design.md).

### The flow diagram

A preview and a `show`, in chat and at the terminal, draw the workflow as a small text diagram
above their list of steps, in a code block in chat. The preview of the vi file above draws:

<!-- example: flow vi-workflow -->
```
● intake
├─╮
● │ va ?
├─┼─┬─╮
● │ │ │ verify ?
│ │ ● │ exposure ×≤100
│ ● │ │ registry ?
├─┴─┴─╯
● report
● patch ?
↪ escalate ◀ va
```

Each step is a `●` on a line of its own, below the steps it comes after, and a lane, `│`, runs
down from a step to the next that needs it. A fork line, `├─╮`, opens a lane for each further
step after the one above it; a join line, `├─╯`, closes the lanes of a step with several parents.
A `┼` is a lane passing across a fork or join line, not meeting it: above, registry's lane
passes va's fork. After a name:

- `?`: the step has a `when`, so it may be skipped;
- `×≤N`: a fan-out over a step's list, of at most N items;
- `×N`: a fan-out over a list param, one node for all its N tasks; in a workflow that does not
  route on results, a step of more than one task, or of a task with an item;
- `D/T`, in `show`: a running fan-out's items done, of its items, as `exposure ×≤100 1/3`.

Under the flow, a line a handler: `↪ escalate ◀ va` in a preview, with the steps that route to
it; in `show`, `↪ escalate ◀ from va` once it was routed to, from the step it was last routed
from, and `· escalate ◀ va` while it has not been.

In `show`, each step's state goes between its lanes and its name: `✓` done or stood in for,
`▶` running, `⏳` waiting, `⏭` skipped or archived, `⛔` blocked. A workflow that does not route on
results takes them from its tasks' statuses.

A line is at most 40 characters, so it fits a phone, a long name cut with `…`. A workflow with
more than 6 lanes open at once, more than 60 lines, or a line leaving a name fewer than 10
characters is not drawn; nor is a diagram a chat reply has no room for. In its place is one line,
`(too large to draw; the steps are listed below)`. The diagram has no words: the list below it
says each step's conditions, fan-out and routes, and in `show` its tasks. `--json`, `--dag` and
`--plan` print no diagram.

## 13. Recipes: graphs of tasks
````

- [ ] **Step 8.4: Run it and see it pass, then everything.**

```bash
npx vitest run tests/docs-flow.test.ts tests/docs-routing.test.ts tests/docs-examples.test.ts
npx tsc --noEmit -p .
npx vitest run --project unit
```

Expected: `Test Files  3 passed (3)`, `Tests  39 passed (39)`; the typecheck is clean; unit `Tests  3880 passed (3880)`, two new.

- [ ] **Step 8.5: Commit.**

```bash
git add docs/kanban-guide.md tests/docs-flow.test.ts
git commit -m "Say in the guide what a workflow's flow diagram draws: its lanes and marks, its handlers and states, and the line in its place when it is too large"
```

### Task 9: The full checks, the real Lark check, and the final review

**Files:** none changed, unless Step 9.3 switches the table.

- [ ] **Step 9.1: Run every check.**

```bash
export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH
npx tsc --noEmit -p .
npx vitest run --project unit
npx vitest run --project e2e
git status --short
```

Expected: the typecheck is clean; unit `Tests  3880 passed (3880)`, 39 more than the baseline; e2e `Tests  236 passed (236)`, as many as the baseline, one of them changed; `git status` shows only `?? node_modules`. Check the branch's text too: `git diff c06b405 | grep '^+' | grep -c "$(printf '\342\200\224')"` (the long dash) and `git diff c06b405 | grep '^+' | grep -ic 'p''gw'` both print `0`.

- [ ] **Step 9.2: The real Lark check (for the controller, by hand; not in a throwaway copy, and not by an agent working this plan).**

The spec asks (§6) for one real preview and one real `show` sent to a Lark chat before merging, to see the code block in a monospace font with its box glyphs lined up, on a desktop and on a phone, a phone set to Chinese among them. It sends real messages, so it is done by the person or controller who may, with a scratch home, never `~/.manus-team`, and never the live gateway:

1. In the worktree, on the finished branch: `export PATH=~/.nvm/versions/node/v22.15.0/bin:$PATH`.
2. Make the two replies from the branch's own code, with no gateway: a scratch script in the worktree, not committed, `tests/zz-flow-lark.test.ts`, that builds a board as `tests/routing-show.test.ts` does (`mtFixture`, `VI_ROLES`, `VI_WORKFLOW`, `staged()`), and writes to a file outside the repository `renderPreview('vi-workflow', p.dag, (n) => n, undefined, 'vi', p.plan)` for a preview of `VI_WORKFLOW` (`p = service.previewWorkflow(…)`, as `tests/routing-preview.test.ts` calls it) and ``renderInstance(r.view, 'vi', (a) => (a === null ? 'nobody' : `role ${a.name}`), () => undefined)`` for the staged instance's `show` (`r = service.instance(id)`). The replies are the code's own: write them as they come, and send them unchanged. Run it alone: `npx vitest run tests/zz-flow-lark.test.ts`.
   Write them to `/tmp/flow-lark/preview.md` and `/tmp/flow-lark/show.md`.
3. **Ask the user first, and send only to the chat the user names**: a direct chat with the bot, or
   a group the user made that is not bound to any board, so the live gateway has nothing to act
   on. Nothing is sent until the user has said which chat and said yes. Then send each text as the
   gateway sends a reply, a post with one markdown element (`lark-cli` with the bot's identity), to
   that chat. If the user would rather send them, give the user the two files and stop here until
   the user reports what was seen.
4. Look at both messages on a desktop client and on a phone, and on a phone set to Chinese. Confirm, on each:
   - the diagram is in a code block, in a monospace font, with no backslash or escape showing;
   - every lane `│` lines up under the `●` or the fork glyph above it, and the fork and join lines (`├─┼─┬─╮`, `├─┴─┴─╯`) meet their lanes;
   - the state marks after the lanes (`✓`, `▶`, `⏳`, `⏭`, `⛔`) may be wide, but the lanes to their left stay lined up;
   - the step list below is as before.
5. If the box glyphs are out of line on any of them (two cells wide in a Chinese font), switch the table to ASCII as Step 9.3 says, and send both again.
6. Clean up: delete the scratch test and `/tmp/flow-lark` (`git status --short` shows only `?? node_modules`), and delete the two messages from the chat, with the user's agreement.

- [ ] **Step 9.3: Only if Step 9.2 found the box glyphs out of line: switch the table to ASCII.**

In `src/kanban/flow.ts`, replace:

```ts
export const GLYPHS: FlowGlyphs = BOX_GLYPHS;
```

with:

```ts
export const GLYPHS: FlowGlyphs = ASCII_GLYPHS;
```

The rules are the same (§2.3); only the glyphs change, by the table: `●` `*`, `│` `|`, `├` `|`, `─` `-`, `╮` `\`, `╯` `/`, `┬` `+`, `┴` `+`, `┼` `|`. The tests that draw with the default table then fail, each naming its line: `tests/flow-lines.test.ts`, `tests/flow-handlers.test.ts`, `tests/flow-limits.test.ts`, `tests/flow-graph.test.ts`, `tests/flow-replies.test.ts`, `tests/routing-preview.test.ts`, `tests/routing-show.test.ts`, `tests/mt-kanban-workflow.test.ts`, `tests/mt-terminal-people.test.ts`, `tests/kanban-workflow-chat.test.ts`, `tests/routing-gateway.e2e.ts` and `tests/docs-flow.test.ts`. In each, map every expected diagram line through the table above (in a single-quoted string, `\` is written `\\`), leaving `flow-lines.test.ts`'s ASCII test as it is; in `docs/kanban-guide.md`'s section, do the same to the example and to the glyphs the text names (`├─╮` is `|-\`, `├─╯` is `|-/`, `┼` is `|`, `│` is `|`, `●` is `*`). Run Step 9.1 again, then commit: `git add` the changed files by name, and `git commit -m "Draw the flow diagram in ASCII, which lines up in every font the real check used"`.

- [ ] **Step 9.4: What the final review looks at.**

- **The layout** (`src/kanban/flow.ts`, `flowLines`): the three steps of §2.3 in their order for each node, the join line drawn before its columns are freed and the fork line after its columns are given, `highest()` read when each line is drawn; columns never shifted (`free` reuses a freed column, a new one only at the right end); a further child's column searched only to the right of its parent's; trailing spaces trimmed; the appendix's pictures in `tests/flow-lines.test.ts` exactly the spec's.
- **The marks and cuts**: the state mark counting 2 and its space 1; marks never cut; a handler's name cut to 20 before the rest is measured; the list cut at a name boundary.
- **The limits**: the column check at every line, the name's room at each step's line, the line count with handler lines; `'too-large'` for each, and `[]` only for an empty graph.
- **The adapters**: `planGraph` leaving handlers out of the nodes and naming them under the flow; `×≤N` from `fanOutMax`, `×N` from `templates.length`; `D/T` only while running; `dagGraph`'s Kahn order and its cycle fallback; `statusMark` in §2.4's order; `flowFor` the only place the choice is made, in all four callers.
- **The callers** (`src/cli/plain.ts`, `src/kanban/chat-render.ts`): the diagram above today's lines, which are byte for byte as before; the blank line after it; the code block only in chat; the fallback line plain; `flowFitted` measuring the reply with no list line kept, its "more" line and tail included, so a reply never ends inside an open block; `--json`, `--dag` and `--plan` unchanged.
- **Safety** (§4): diagram text masked with `stripControl` and `redactKnownSecrets` in `flowLines`, and never passed through `label`, `forDisplay` or `escapeMd`; nothing in a name that can close the block.
- **The tests**: the mutation checks of Steps 1.6, 2.6, 3.6, 5.6, 6.6 and 7.6 still fail as stated.
- **The docs**: no long dash, no plan letter, and the guide's example the code's own drawing.
