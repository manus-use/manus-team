# A text flow diagram for workflows

## 1. Goal

`workflow preview <name>` and `workflow show <instance>` list a workflow's steps one per line, with
their parents, conditions, fan-outs and handlers in words. A workflow that branches, fans out and
joins is hard to picture from that list. Both commands, in chat and at the terminal, also draw the
workflow as a small text flow diagram, in the style of `git log --graph`, above today's output.
The example below shows the shape for `vuln-pipeline-v1`; the exact lines follow the rules of 2.3
and are fixed by tests (6).

```
● find
● eval
● gate ?
├─╮
│ ● impact ?
│ ● submit-reviewed ×≤50
● │ submit-direct ×≤50
├─╯
● audit
↪ recover ◀ find, eval, gate, impact
```

In `show`, each step's node is its state instead of `●`. Today's output is unchanged below the
diagram, and `--json` is unchanged.

## 2. What is drawn

### 2.1 The graph

The drawing takes a small graph, built by one of two adapters (3.2):

- **nodes**, each a step: its name, its marks (2.2), and its parents, as step names;
- **handlers**, each a handler step's name and the steps that route to it;
- in `show`, each node's and handler's **state** (2.4).

### 2.2 A step's line

`<lanes> <node> <name> <marks>`:

- **node**: `●` in a preview; in `show`, the step's state mark (2.4);
- **name**: the step's name, cut with `…` when the line would pass the width (2.5);
- **marks**, after the name, separated by single spaces, in this order:
  - `?` when the step has a `when`;
  - `×≤N` for a fan-out over a result's list, N its list's `max`;
  - `×N` for a fan-out over a list param, N its items;
  - in `show`, a fan-out's progress, `(D of T done)`, from the step's line (`stepLines`).

A join needs no mark: a step with several parents is where their lanes meet (2.3).

### 2.3 Layout

**Order.** Steps are drawn top to bottom in topological order: every step after all its parents.
Ties keep the plan's (or the DAG's) own order, so one file always draws the same way.

**Lanes.** Each lane is two columns, its line drawn in the first. Walking the steps in order, with
a list of open lanes, each lane waiting for one step:

1. **Join.** If more than one open lane waits for this step, a join line is drawn first: the
   leftmost of them stays, the others merge into it with `╯` (and `┴` where a merging lane passes
   another merging one), and they close. Lanes to the right of a closed lane shift left on the
   next line. The glyphs used are `│`, `├`, `─`, `╮`, `╯`, `┬`, `┴` and `┼`, all box-drawing
   characters one column wide.
2. **Place.** The step goes in the lane that waited for it; a step no lane waits for (a root, or
   the first of several parents' children) takes the leftmost free lane, or a new one at the right.
   Every other open lane is drawn as `│` on the step's line.
3. **Fork.** After the step, its children in order: the first continues in the step's own lane;
   each further child opens a lane to the right, drawn on one fork line with `╮` (and `┬` between
   several new lanes). A child already waited for by another open lane (it has several parents)
   gets no new lane from this step: this step's lane joins it there (step 1).

The exact glyph at each crossing is fixed by these rules and tested by exact text (6); a lane
that only passes a line is `│`, and nothing is drawn where no lane runs.

**Handlers** are not in the lanes. Under the flow, one line each, in plan order:
`↪ <handler> ◀ <steps that route to it, comma separated>`; in `show` (2.4), the handler's state
mark after `↪`, and `◀ from <step>` naming the step it was last routed from, when it was routed.

### 2.4 States in `show`

A routed instance's step lines (`stepLines` in `src/kanban/routing.ts`) already give each step a
mark and a state. The node is that mark: `✓` done (or stood in for), `▶` running, `⏳` waiting,
`⏭` skipped (or archived), `⛔` blocked, `↪` routed (a handler). A step with no line yet (a handler
never routed to) is drawn with `·`.

An instance with no plan (a plain workflow, or an applied DAG) draws its tasks from its stored DAG,
each task's node the mark of its board status: `✓` done, `▶` running or in review, `⛔` blocked,
`⏳` any other open status, `⏭` archived.

### 2.5 Limits and the fallback

- **Width.** At most 40 columns a line, so it fits a phone. Lanes take two columns each; the
  name and marks get the rest, and the name is cut with `…` to fit. Marks are never cut.
- **Lanes.** At most 6 open at once (12 columns).
- **Length.** At most 60 lines, counting fork, join and handler lines.
- A graph past any limit, one whose name would have fewer than 10 columns, or one that is not a
  DAG (a guard: workflows are checked as DAGs first), is not drawn. In its place, one line:
  `(too large to draw; the steps are listed below)`.
- An empty graph draws nothing and adds no line.

Widths are counted in code points: every glyph used is one column wide in a monospace font.

## 3. Components

### 3.1 `src/kanban/flow.ts`

A pure module, no I/O:

- `flowLines(graph: FlowGraph): string[] | 'too-large'`: the diagram's lines (2.2 to 2.4), or
  `'too-large'` (2.5), or `[]` for an empty graph;
- the types `FlowGraph`, `FlowNode`, `FlowHandler`, and the constants `FLOW_WIDTH` (40),
  `FLOW_LANES` (6), `FLOW_LINES` (60).

### 3.2 The adapters

In `src/kanban/flow.ts`, next to the drawing:

- `planGraph(plan: Plan, states?: ReadonlyMap<string, string>)`: a routed workflow's steps (not
  handlers) as nodes, with parents, `when` as `?`, `for_each` as `×≤N` (`fanOutMax`) or `×N` (the
  param's items, `templates.length`); its handlers, with the steps whose `on_blocked` or
  `on_gave_up` routes to them (`routedFrom`); in `show`, states from `stepLines`.
- `dagGraph(tasks: {ref, parents}[], states?)`: a plain DAG's tasks as nodes by their ref.

### 3.3 Where it is drawn

- **`mt kanban workflow preview`** (`previewText`, `src/cli/plain.ts`): the diagram first, then a
  blank line, then today's lines. **`mt kanban workflow show`** (`instanceText`): the same.
- **Chat**, `/kanban workflow preview` (`renderPreview`) and `/kanban workflow show`
  (`renderInstance`, `src/kanban/chat-render.ts`): the diagram in a fenced code block at the top,
  then today's lines. The code block is part of the reply's head, so `fitted` keeps it whole and
  cuts the step list as today.
- **`--json`**, `--dag`, `--plan`: unchanged, no diagram.

The preview draws a routed workflow from its plan, and a plain one from its DAG's tasks. `show`
draws a routed instance from its stored plan with its step lines' states, and a plain one from its
stored DAG with its members' statuses.

## 4. Safety

- Step names and refs are `NAME_PATTERN` names (lower case letters, digits and `-`, at most 40),
  so nothing in a diagram can close the code block or inject markdown; the diagram is still
  passed through the same escaping helper as other card text where a ref could differ, and a
  line holding a backtick is drawn with it replaced, as a guard.
- The fallback never hides information: the list is always shown.

## 5. Not in scope

An image (PNG) of the flow; a diagram in board views other than these two commands; edge labels
with conditions' words (the list has them).

## 6. Testing

- `flowLines`, by exact text: a chain; a fork; a join; a diamond; a long edge passing other
  steps; two roots; a three-way fork and join; a cut name; each fallback (lanes, width, length,
  not a DAG); an empty graph; handlers below the flow; `show`'s state marks, `·`, and a
  fan-out's progress.
- The adapters: a plan with conditions, both fan-out kinds and handlers; a plain DAG; states
  mapped as 2.4 says.
- The commands: `mt` preview and show print the diagram, a blank line and today's lines
  unchanged; the chat preview and show replies start with the code block; `--json` unchanged; a
  reply cut by `fitted` keeps the diagram whole.
- `vuln-pipeline-v1`'s shape drawn exactly, its expected lines worked out by the rules of 2.3.
- Before merging, one real preview and one real show sent to a Lark chat, to confirm the code
  block renders in a monospace font with its box glyphs, on desktop and on a phone.

## 7. Docs

`docs/kanban-guide.md`, the workflows section: an example diagram, the marks (`?`, `×≤N`, `×N`,
`↪`, the state marks), and that the list below has the words.
