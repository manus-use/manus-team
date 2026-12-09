# A text flow diagram for workflows

## 1. Goal

`workflow preview <name>` and `workflow show <instance>` list a workflow's steps one per line, with
their parents, conditions, fan-outs and handlers in words. A workflow that branches, fans out and
joins is hard to picture from that list. Both commands, in chat and at the terminal, also draw the
workflow as a small text flow diagram, in the style of `git log --graph`, above today's output.

`vuln-pipeline-v1`'s steps, in its file's order: `find`; `eval` after `find`; `gate` after `eval`,
with a `when`; `impact` after `gate`, with a `when`; `submit-direct` after `gate`, a fan-out over a
result list of at most 50; `submit-reviewed` after `impact`, a fan-out over a result list of at
most 50; `audit` after `submit-direct` and `submit-reviewed`; and the handler `recover`, routed to
from `find`, `eval`, `gate` and `impact`. By the rules of section 2, its preview draws:

```
● find
● eval
● gate ?
├─╮
● │ impact ?
│ ● submit-direct ×≤50
● │ submit-reviewed ×≤50
├─╯
● audit
↪ recover ◀ find, eval, gate, impact
```

In `show`, each step's state mark is drawn before its name (2.4). Today's output is unchanged
below the diagram, and `--json`, `--dag` and `--plan` are unchanged.

## 2. What is drawn

### 2.1 The graph

The drawing takes a small graph, built by one of two adapters (3.2):

- **nodes**, in drawing order (2.3), each with a name, its marks (2.2), its parents (names of
  earlier nodes) and, in `show`, a state mark (2.4);
- **handlers**, each with a name, the steps that route to it, and, in `show`, whether it was
  routed to and from which step.

### 2.2 Lines

The diagram is made of columns, each two characters wide: a glyph, then a space (or `─` on a fork
or join line, 2.3). Column `c` starts at character `2c`.

**A step's line**: for each column from 0 to the highest open column, its glyph and a space
(`●` at the step's own column, `│` at another open column, a space at a free column), then, in
`show`, the step's state mark and a space (2.4), then the step's name, then its marks:

- `?` when the step has a `when`;
- `×≤N` for a fan-out over a result list, N its list's `max`;
- `×N` for a fan-out over a list param or a grouped plain step (3.2), N its items or tasks;
- in `show`, `D/T` after the `×` mark for a fan-out while it is running, D its items done and T
  its items (`submit-direct ×≤50 3/7`); for a grouped plain step (3.2), D its tasks done and T its
  tasks.

Marks are separated by single spaces and never cut. A join needs no mark: a step with several
parents is where their lanes meet (2.3).

**A handler's line** (under the flow, one each, in plan order):

- preview: `↪ <name> ◀ <steps that route to it, comma separated>`;
- `show`, routed to: `↪ <name> ◀ from <step it was last routed from>`;
- `show`, never routed to: `· <name> ◀ <steps that route to it>`.

A handler's name is cut first, to at most 20 characters with `…`; the step after `from`, or the
list, takes what is left, cut with `…`. The list of
steps is cut at a name boundary, as `a, b, …`, or `…` alone if no name fits; the list below the
diagram names them all.

### 2.3 Layout

**Order.** Nodes are drawn in the plan's order, or the DAG's, which is topological: a workflow file
writes every step below its parents, and a DAG lists every task after its parents. A plain DAG
grouped by step (3.2) is ordered by Kahn's algorithm, taking at each turn the ready step whose first
task comes first in the DAG.

**Columns.** Walking the nodes in order, keep a list of columns; each column is free, or open and
waiting for one node.

1. **Join.** If more than one open column waits for this node, draw its join line, then free every
   one of those columns but the leftmost, which then waits for the node.
2. **Place.** The node goes in the column that waits for it. A node no column waits for (a root)
   takes the leftmost free column, or a new one at the right end. Draw the node's line.
3. **Fork.** Each child of the node, in drawing order, is given a column: the first child the
   node's own column, each further child the leftmost free column to the right of the node's
   column, else a new one at the right end. If the node has more than one child, draw its fork
   line, after the columns are given. A node with no children frees its column after its line.

**When each line is measured.** A join line is drawn before its columns are freed; a step's line
after its join and before its fork; a fork line after its columns are given. "The highest open
column" is read at that moment.

A child given columns by several parents is waited for by all of them, and they meet only on that
child's join line. Columns never shift: a freed column is drawn as a space, and a later node or
fork may take it again. A line is drawn up to its highest open column; free columns past it are
not drawn.

**A join line**, for a node waited for by columns `W`, with `t` its leftmost and `r` its rightmost:
for each column `c` up to the highest open column, its glyph is

- `│` if `c < t` or `c > r` and `c` is open, a space if free;
- `├` at `t`; `╯` at `r`;
- between `t` and `r`: `┴` if `c` is in `W`, `┼` if `c` is open and not in `W`, `─` if free;

and the character after each glyph is `─` from `t` up to, not including, `r`, else a space.

**A fork line**, for a node at column `p` whose further children were given the columns `N` (a
free column taken again, or a new one), with `r` the rightmost of `N`: as a join line with `p` in
place of `t`: `├` at `p`, `┬` at a column of `N` left of `r`, `╮` at `r`, `┼` at an open column
crossed, `─` at a free column crossed; the character after each glyph is `─` from `p` up to, not
including, `r`, else a space.

`┼` is a lane passing across a fork or join line, not meeting it.

Trailing spaces are trimmed from every line.

A node that both joins and forks takes three lines: its join line, its own line, its fork line.

The glyphs are `●`, `│`, `├`, `─`, `╮`, `╯`, `┬`, `┴` and `┼`, kept in one table in `flow.ts`.
They are one column wide in a Western monospace font; in some Chinese fonts they are drawn two
cells wide. If the real check on a Chinese-set phone (section 6) shows the lines out of line, the
table switches to ASCII, one cell everywhere, with the same rules: `●` `*`, `│` `|`, `├` `|`,
`─` `-`, `╮` `\`, `╯` `/`, `┬` `+`, `┴` `+`, `┼` `|` (a passing lane stays a lane).

### 2.4 States in `show`

The lane node is always `●`. A state mark goes after the columns and before the name, because the
state marks are not all one column wide (`⏳` and `⛔` are wide in most fonts), and a lane to the
right of a wide mark would no longer line up.

A routed instance's step lines (`stepLines`, `src/kanban/routing.ts`) give each step its mark:
`✓` done or stood in for, `▶` running, `⏳` waiting, `⏭` skipped or archived, `⛔` blocked. (Every
step that is not a handler has a line; `·` is for a handler never routed to, 2.2.) A step line
calls a started step whose tasks have not run yet running, as `show`'s list already says, so it
is `▶` from its start.

A plain instance's steps take their mark from their tasks' board statuses, so a step is `⏳` until
one of its tasks runs: a task `done` is `✓`; `running`, `review` or `reviewing` is `▶`; `blocked`
is `⛔`; `todo` or `ready` is `⏳`; `archived` is `⏭`. A grouped step (3.2) is `⛔` if any of its
tasks is blocked, else `⏭` if all are archived, else `✓` if all are done or archived, else `▶` if
any is running or in review, or done (a step part done is in progress, so its `D/T` shows:
`● ▶ evaluate ×5 3/5`), else `⏳`.

### 2.5 Limits and the fallback

- **Width**: at most 40 characters a line, counted as code points, the state mark counting 2, so
  it fits a phone. The name is masked (section 4) and then cut with `…` to fit; marks are never
  cut.
- **Columns**: at most 6 open at once (the highest open column, plus 1).
- **Length**: at most 60 lines, counting fork, join and handler lines, not the code fence or the
  blank line around it.
- A graph past any limit, or with a line that leaves fewer than 10 characters for its name (40
  minus everything else on the line, the spaces included), is not drawn. In its place, one line:
  `(too large to draw; the steps are listed below)`, in chat a plain line, not in a code block.
- A grouped plain DAG that is not a DAG once grouped (3.2) is drawn per task instead; if that is
  past a limit, the fallback line.
- An empty graph draws nothing and adds no line.

## 3. Components

### 3.1 `src/kanban/flow.ts`

A pure module, no I/O:

- `flowLines(graph: FlowGraph): string[] | 'too-large'`: the diagram's lines (section 2), or
  `'too-large'` (2.5), or `[]` for an empty graph;
- the types `FlowGraph`, `FlowNode` and `FlowHandler`, and the constants `FLOW_WIDTH` (40),
  `FLOW_COLUMNS` (6) and `FLOW_LINES` (60);
- the adapters (3.2), and `flowFor(plan: Plan | null, tasks, lines?, statuses?)`, which picks
  `planGraph` for a plan and `dagGraph` otherwise, so the four callers (3.3) make the choice in one
  place.

### 3.2 The adapters

- `planGraph(plan: Plan, lines?: readonly StepLine[])`: a routed workflow's steps, not handlers, as
  nodes, with their parents, `?` for a `when`, `×≤N` for a `for_each` over a step's list
  (`fanOutMax`) and `×N` for one over a list param (`templates.length`); its handlers, with the
  steps whose `on_blocked` or `on_gave_up` route to them (`routedFrom`). In `show`, the states,
  progress and routed-from step come from the instance's step lines.
- `dagGraph(tasks: readonly {ref, parents, step, item}[], statuses?)`: a plain DAG's tasks grouped
  by `step` (an applied DAG's `step` defaults to its ref). A step's parents are the steps of its
  tasks' parents, other than itself. It has the mark `×N` when it has more than one task, or a task
  with an item. If grouping leaves a cycle (possible only in an applied DAG), the tasks are drawn
  one node each, by ref. In `show`, `statuses` maps each task's ref to its board status (2.4).

`StepLine` gains two fields, so `show` need not read its text: `done: number | null` (a fan-out's
items done, else null) and `from: string | null` (a routed handler's last step, else null). The
JSON of `show --json` is unchanged: it picks its fields one by one.

### 3.3 Where it is drawn

- **`mt kanban workflow preview`** (`previewText`, `src/cli/plain.ts`, from `src/cli/operator.ts`):
  the diagram, a blank line, then today's lines. `previewText` gains the DAG's tasks (`ref`,
  `parents`, `step`, `item`), passed as `shaped.dag.tasks` by the operator command, beside the
  plan it already takes.
- **`mt kanban workflow show`** (`instanceText`): the same, drawn from the instance's stored plan
  and step lines, or its stored DAG and members' statuses (`InstanceView.instance.plan`,
  `.instance.dag.tasks`, members' `ref` and `status`). Its view type is widened to carry them.
  `previewText`, `instanceText`, `renderPreview` and `renderInstance` each call `flowFor`.
- **Chat**, `/kanban workflow preview` (`renderPreview`) and `/kanban workflow show`
  (`renderInstance`, `src/kanban/chat-render.ts`): the diagram in a fenced code block at the top,
  then today's lines. `renderPreview`'s DAG task type gains `step` and `item`; `renderInstance`'s
  view gains the plan or DAG and the widened step lines (`items`, `done`, `from`).
- **The reply's size.** The code block is part of the reply's head: `renderPreview`'s `fitted` and
  `renderInstance`'s own loop keep the head whole and cut the step list. If the reply with no list
  lines kept (with its head, its "more" line and its tail) is already `WORKFLOW_REPLY_MAX` long or
  more, the diagram is replaced by the fallback line, so a reply never ends inside an open code
  block.
- **`--json`, `--dag` and `--plan`**: unchanged.

## 4. Safety

- Diagram lines are masked with `stripControl` and `redactKnownSecrets` directly, never through
  `label` or `forDisplay`, which escape markdown: a code block takes no escapes, and a backslash would show. Plan step names are
  `NAME_PATTERN` names; a plain DAG's refs and steps are `REF` names (letters of either case,
  digits, `.`, `_`, `:` and `-`). Neither can hold a backtick, `<` or `>`, so nothing in a diagram
  can close the code block or mark it up.
- If Lark refuses a post's markdown and the reply falls back to plain text, the fences show as
  text; the diagram is still readable.
- The fallback never hides information: the list is always shown.

## 5. Not in scope

An image of the flow; a diagram in other board views; conditions' words on the diagram (the list
has them).

## 6. Testing

- `flowLines`, by exact text (the pictures in the appendix): a chain; a fork; a lopsided join (one
  parent's lane runs several lines longer than the other's); a diamond; a long edge passing a step; two
  roots joining; a three-way fork and a three-way join; a column freed while one to its right stays
  open (no shift); a fork crossing an open column (`┼`); a join over a free column; a node that
  joins and forks; a cut name; each fallback (columns, width, length, a name under 10 characters);
  an empty graph; handlers, preview and `show` forms, and a cut routed-from list; `show`'s state
  marks, `·`, and `D/T`; `vuln-pipeline-v1`'s shape exactly as in section 1.
- The adapters: a plan with both kinds of `when`, both fan-out kinds and a handler; a plain DAG with
  a list-param fan-out grouped into one `×N` node; an applied DAG that groups into a cycle, drawn per
  task; the status mapping of 2.4, task by task and grouped; `StepLine`'s `done` and `from`.
- The commands: `mt` preview and show print the diagram, a blank line and today's lines unchanged;
  the chat replies start with the code block; `--json` unchanged; a reply whose head with the
  diagram would pass `WORKFLOW_REPLY_MAX` gets the fallback line instead.
- Before merging, one real preview and one real `show` sent to a Lark chat, to confirm the code
  block shows in a monospace font with its box glyphs lined up, on a desktop and on a phone,
  including a phone set to Chinese.

## 7. Docs

`docs/kanban-guide.md`, the workflows section: an example diagram; the marks (`?`, `×≤N`, `×N`,
`D/T`, `↪`, `·`, and the state marks); that `┼` is a lane passing, not meeting; that a list-param
fan-out is one node with `×N`; the fallback line; and that the list below the diagram has the
words.

## Appendix: pictures the rules give

Worked by the rules of 2.3 (trailing spaces trimmed); the tests check these exactly.

Fork, A to B and C, B a leaf:
```
● A
├─╮
● │ B
  ● C
```

Two roots joining, A and B to C:
```
● A
│ ● B
├─╯
● C
```

Diamond, A to B and C, both to D:
```
● A
├─╮
● │ B
│ ● C
├─╯
● D
```

Long edge, A to B to C and A to C:
```
● A
├─╮
● │ B
├─╯
● C
```

Three-way fork and join, A to B, C and D, all three to E:
```
● A
├─┬─╮
● │ │ B
│ ● │ C
│ │ ● D
├─┴─╯
● E
```

A column freed while one to its right stays open, A to B and C, B a leaf, C to D:
```
● A
├─╮
● │ B
  ● C
  ● D
```

A fork crossing an open column, A to B and C, B to D and E, in the order A, B, C, D, E:
```
● A
├─╮
● │ B
├─┼─╮
│ ● │ C
●   │ D
    ● E
```

A join over a free column, A to B, C and D, C a leaf, B and D to E:
```
● A
├─┬─╮
● │ │ B
│ ● │ C
│   ● D
├───╯
● E
```

A lopsided join, A to B and C, C to D to E, B and E to F, in the order A, B, C, D, E, F:
```
● A
├─╮
● │ B
│ ● C
│ ● D
│ ● E
├─╯
● F
```

A node that joins and forks, A and B to C, C to D and E:
```
● A
│ ● B
├─╯
● C
├─╮
● │ D
  ● E
```
