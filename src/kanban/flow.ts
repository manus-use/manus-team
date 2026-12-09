import { redactKnownSecrets } from '../secrets.js';
import { stripControl } from '../text.js';
import { fanOutMax, routedFrom, type Plan } from './routing.js';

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
/** The fewest characters a line may leave its name; a graph with a line leaving fewer is not drawn (§2.5). */
export const FLOW_NAME_MIN = 10;
/** A handler's name on its line, at most (§2.2). */
export const FLOW_HANDLER_NAME = 20;
/** What is drawn in place of a graph past a limit (§2.5). */
export const FLOW_TOO_LARGE = '(too large to draw; the steps are listed below)';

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

/** A list of steps in `max` characters at most, cut at a name boundary as `a, b, …`, or `…` alone when no name fits (§2.2). */
function listCut(names: readonly string[], max: number): string {
  for (let kept = names.length; kept > 0; kept -= 1) {
    const text = kept === names.length ? names.join(', ') : `${names.slice(0, kept).join(', ')}, …`;
    if (width(text) <= max) return text;
  }
  return names.length === 0 ? '' : '…';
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
  // Measured as it is drawn: "the highest open column" is read at that moment (§2.3).
  let over = false;
  const push = (line: string): void => {
    if (highest() + 1 > FLOW_COLUMNS) over = true;
    out.push(line.trimEnd());
  };
  // A fork or join line (§2.3): `left` at `from`, `right` at `to`, `mid` at a column of `mids` between them.
  const glyphAt = (c: number, from: number, to: number, mids: ReadonlySet<number>, mid: string, right: string): string => {
    const open = cols[c] !== null;
    // Outside the line: a lane if open, a space if free.
    if (c < from || c > to) return open ? g.lane : ' ';
    // Its left end, then its right end.
    if (c === from) return g.branch;
    if (c === to) return right;
    // Between them: a column it meets, a lane it crosses, or a free column.
    if (mids.has(c)) return mid;
    return open ? g.cross : g.dash;
  };
  const across = (from: number, to: number, mids: ReadonlySet<number>, mid: string, right: string): string => {
    let text = '';
    for (let c = 0; c <= highest(); c += 1) text += `${glyphAt(c, from, to, mids, mid, right)}${c >= from && c < to ? g.dash : ' '}`;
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
    if (room < FLOW_NAME_MIN) return 'too-large';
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
  for (const h of graph.handlers) {
    // The name cut first, to 20; the step it was routed from, or the list, takes what is left (§2.2).
    const head = `${h.routed === null ? '·' : '↪'} ${cut(masked(h.name), FLOW_HANDLER_NAME)} ◀ `;
    const room = FLOW_WIDTH - width(head);
    const rest = typeof h.routed === 'string' ? `from ${cut(masked(h.routed), room - 5)}` : listCut(h.from.map(masked), room);
    push(`${head}${rest}`);
  }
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
 * archived, else `▶` if any is running or in review, or done, so a step part
 * done is in progress, else `⏳`. A task alone is a step of one: `done` `✓`,
 * running or in review `▶`, `blocked` `⛔`, `todo` or `ready` `⏳`, `archived` `⏭`.
 */
export function statusMark(statuses: readonly string[]): string {
  if (statuses.includes('blocked')) return '⛔';
  if (statuses.every((s) => s === 'archived')) return '⏭';
  if (statuses.every((s) => s === 'done' || s === 'archived')) return '✓';
  if (statuses.some((s) => WORKING.has(s) || s === 'done')) return '▶';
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
