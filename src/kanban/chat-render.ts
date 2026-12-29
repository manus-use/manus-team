import { forDisplay, forMarkdown } from '../channel/escape.js';
import type { CardButton, CardView } from '../channel/types.js';
import { boardCardNonce } from '../core/ids.js';
import { formatWall, processZone } from '../cron/schedule.js';
import type { BoardEntry, BoardSummary, ReviewRequest, TaskView } from '../db/kanban-read.js';
import { toolGroupsCounted, type ToolLine } from '../channel/render.js';
import { redactKnownSecrets, withholdSecretPrefix } from '../secrets.js';
import { BIDI, stripControl } from '../text.js';
import { table } from '../table.js';
import { LIST_FILTERS, USAGE } from './chat-parse.js';
import { describeReported } from './commit.js';
import { FLOW_TOO_LARGE, flowFor, type FlowTask } from './flow.js';
import { laterCount, laterLines, type Plan } from './routing.js';
import { statsText, type BoardStats } from './stats.js';
import type { DisplayStatus } from './status.js';
import { DEFAULT_BOARD, REPORTED_OUTCOMES, type Assignee, type DeferredState, type DeferredWhy, type FailedGate, type GateRow, type KanbanEvent, type RunOutcome, type RunRow, type TaskRow, type TodoStatus, type Waiting } from './types.js';

/**
 * What `/kanban` says in chat (spec §9.3), and the notices a subscription hears
 * (spec §9.4). Pure, given the secret set.
 *
 * All task text is untrusted -- an agent wrote some of it, and a body can be
 * pasted from anywhere. A body, a summary, a comment and an agent's output keep
 * their markdown through `forMarkdown`, which neutralizes Feishu's tags; titles,
 * names, reasons and errors go through `forDisplay`, which escapes everything.
 * Inside fenced tables, `codeCell` neutralizes tags and closing fences.
 * A piece is masked and cut before it is escaped, so a cut cannot leave the
 * start of a secret showing, nor split an escape. Gate commands are shown
 * masked too: a secret may have become known after the gate was defined (spec
 * §7.7). The router masks each whole reply once more.
 */

/**
 * Control characters stripped and known secrets masked: the first thing done to
 * any piece, before it is reshaped -- spaces collapsed, trimmed, cut -- since a
 * reshaped secret no longer matches. Then a CRLF or a lone CR becomes a newline,
 * which `stripControl` keeps: a body from the worker CLI, a summary, an output or
 * a comment can hold one, and quoting splits lines on newlines only. A secret
 * split by a character that shows nothing (a zero-width or bidi character, a
 * direction mark) is masked whole, since masking reads past them; elsewhere they
 * are kept, as a joined emoji and right-to-left text need them.
 */
function masked(text: string): string {
  return redactKnownSecrets(stripControl(text)).replace(/\r\n?/g, '\n');
}

const HIGH_SURROGATE = /[\uD800-\uDBFF]$/;
const LOW_SURROGATE = /^[\uDC00-\uDFFF]/;

/**
 * The first `max` UTF-16 units at most, with `marker` when anything was cut: cut
 * on a character boundary, so an emoji at the cut is dropped whole, not halved.
 */
function head(text: string, max: number, marker: string): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, Math.max(0, max - marker.length));
  return kept.replace(HIGH_SURROGATE, '') + marker;
}

/** The last `max` UTF-16 units, cut on a character boundary as `head` is. */
function end(text: string, max: number): string {
  return text.slice(-max).replace(LOW_SURROGATE, '');
}

/** A label: masked, then one line, cut with a one-line marker, and every markdown character escaped. */
export function label(text: string, max = 200): string {
  return forDisplay(head(masked(text).replace(/\s+/g, ' ').trim(), max, '…'));
}

/**
 * Free text that keeps its markdown, quoted under its label so none of its lines
 * starts a heading or a list. A line opening a code fence -- three or more
 * backticks or tildes -- has its first one escaped, so the text cannot open or
 * close a fence around what follows it.
 */
function quoted(text: string): string {
  return forMarkdown(text)
    .split('\n')
    .map((line) => `> ${line.replace(/^(\s*)([`~]{3,})/, (_all, space: string, run: string) => `${space}\\${run}`)}`)
    .join('\n');
}

/** Free text from its start: masked, then cut to `max` characters, then quoted. */
function block(text: string, max: number): string {
  return quoted(head(masked(text).trim(), max, '\n… (truncated)'));
}

/**
 * Free text from its end, as an agent's output is read: masked whole first, so
 * the cut cannot leave part of a secret, then its last `max` characters, marked.
 */
function tail(text: string, max: number): string {
  const whole = masked(text).trim();
  return quoted(whole.length <= max ? whole : `… (earlier output cut)\n${end(whole, max).trimStart()}`);
}

/**
 * Who a principal is, by name, where the gateway knows one: what chat calls a
 * person. The gateway's is the people directory's `chatName`, which tells apart
 * two people of one name (spec §9.3).
 */
export type NameOf = (principal: string) => string | undefined;

/** Resolve only the groups in this report. Keep counts separate even if two
 * people have the same name, and never fall back to their raw identifiers. */
export function statsNames(stats: BoardStats, nameOf: NameOf): BoardStats {
  const person = (principal: string) => {
    const safe = named(masked(nameOf(principal) ?? ''), () => 'person').replace(/\s+/g, ' ').trim();
    return head(safe, 60, '…') || 'person';
  };
  const assignees = stats.by_assignee.map(({ assignee, counts }) => ({
    assignee: assignee?.kind === 'human' ? { ...assignee, name: person(assignee.name) } : assignee,
    counts,
  }));
  const requesters = stats.by_requester?.map(({ requester, counts }) => ({
    requester: requester.startsWith('lark:') ? person(requester) : requester, counts,
  }));
  return { ...stats, by_assignee: assignees, ...(requesters && { by_requester: requesters }) };
}

/** Page the sections in display order, repeating the complete totals. */
export function chatStats(stats: BoardStats, offset: number, nameOf: NameOf) {
  const { by_assignee, by_workflow, by_requester } = stats;
  const afterWorkflows = by_assignee.length + by_workflow.length;
  const count = afterWorkflows + (by_requester?.length ?? 0);
  const end = offset + 12;
  const page = <T>(rows: T[], start: number) => rows.slice(Math.max(0, offset - start), Math.max(0, end - start));
  const display = statsNames({
    ...stats,
    by_assignee: page(by_assignee, 0),
    by_workflow: page(by_workflow, by_assignee.length),
    ...(by_requester && { by_requester: page(by_requester, afterWorkflows) }),
  }, nameOf);
  return { ...display, count, next_offset: end < count ? end : null };
}

/** How long a person's name may be in chat: a label's cut. */
const NAME_MAX = 80;

/** How long a shared name is kept before its tag, so the tag always shows within `NAME_MAX`. */
const SHARED_NAME_MAX = 60;

/**
 * A name another person in the people table shares (spec §9.3), as text before
 * it is escaped: the name, masked and cut first, then the start of the union_id
 * in parentheses, "Hemanth (on_8ba3…)", so the two can be told apart. The start
 * is seven characters, longer where another of the name's union_ids starts the
 * same way, and the whole id, unmarked, where nothing shorter tells them apart.
 */
export function sharedName(name: string, unionId: string, others: readonly string[]): string {
  let n = Math.min(7, unionId.length);
  while (n < unionId.length && others.some((o) => o.startsWith(unionId.slice(0, n)))) n += 1;
  const tag = n >= unionId.length ? unionId : `${unionId.slice(0, n)}…`;
  return `${head(masked(name).replace(/\s+/g, ' ').trim(), SHARED_NAME_MAX, '…')} (${tag})`;
}

/**
 * A principal as chat names it (spec §9.3): a person by the name `nameOf`
 * gives, else as recorded -- a principal, an operator's login, a run -- masked,
 * cut and escaped as a label, and never as a mention.
 */
export function personText(principal: string, nameOf: NameOf | undefined): string {
  return label(personName(principal, nameOf), NAME_MAX);
}

/** `personText` before it is labelled: for a piece that is labelled whole, as a block's reason is. */
function personName(principal: string, nameOf: NameOf | undefined): string {
  const name = principal.startsWith('lark:') ? nameOf?.(principal) : undefined;
  return name === undefined || name.trim() === '' ? principal : name;
}

/** A person's principal as a token in task text: `lark:` and a union_id. */
const PRINCIPAL_TOKEN = /lark:[A-Za-z0-9_-]+/g;

/**
 * Task text with each `lark:<union_id>` in it shown by chat name (spec §9.3),
 * falling back to the token: at render time, in chat only, so what is stored,
 * hashed and shown at the terminal stays as the start made it.
 */
export function named(text: string, nameOf: NameOf | undefined): string {
  if (nameOf === undefined) return text;
  return text.replace(PRINCIPAL_TOKEN, (token) => {
    const name = nameOf(token);
    return name === undefined || name.trim() === '' ? token : name;
  });
}

/** The worker needs the bound value in its instructions. Chat readers do not.
 * Use the creator recorded at start, even if the workflow was edited or deleted. */
export function chatTaskBody(task: TaskRow): string {
  if (task.createdVia.kind !== 'chat' || !task.createdVia.senderParams?.length || !task.createdBy.startsWith('lark:on_')) {
    return task.body;
  }
  return redactKnownSecrets(task.body).replaceAll(task.createdBy.slice('lark:'.length), '[Lark sender]');
}

/** A task's title as chat labels it: its principals by name (`named`), then masked, cut and escaped. */
export function titleText(title: string, nameOf: NameOf | undefined, max = 200): string {
  return label(named(title, nameOf), max);
}

/** Nobody, a role as a role, or a person by name (`personText`). */
function who(a: Assignee | null, nameOf?: NameOf): string {
  if (a === null) return 'nobody';
  return a.kind === 'role' ? `role ${label(a.name)}` : personText(a.name, nameOf);
}

function id(taskId: string): string {
  return `\`${taskId}\``;
}

const LIST_MAX = 30;

/** Plain text for a single chat table cell, masked before clipping. */
export function tableCell(text: string, max = NAME_MAX): string {
  return head(masked(text).replace(BIDI, '').replace(/\s+/g, ' ').trim(), max, '…');
}

/** Keep Lark tags inert and prevent user text from closing the code block. */
function codeCell(text: string, max = NAME_MAX): string {
  return forMarkdown(tableCell(text, max)).replace(/`{3,}/g, (ticks) => 'ˋ'.repeat(ticks.length));
}

export function renderStats(stats: ReturnType<typeof chatStats>): string {
  return ['```', ...statsText(stats, codeCell), '```'].join('\n');
}

/** Measure the completed message including any headers, fences and continuation
 * hint. Never cut through a row or leave a Markdown fence open. */
export function fitTable(
  columns: string[], rows: string[][], render: (lines: string[], kept: number) => string,
  right: number[] = [],
): string {
  const lines = table([columns, ...rows], { rule: true, right });
  let kept = rows.length;
  let text = render(lines, kept);
  while (kept > 0 && text.length >= WORKFLOW_REPLY_MAX) {
    kept--;
    text = render(lines.slice(0, kept + 2), kept);
  }
  return text;
}

/** The statuses `/kanban task list` shows with no filter: everything someone may still act on. */
const ACTIVE: readonly DisplayStatus[] = ['running', 'reviewing', 'review', 'ready', 'todo', 'blocked'];

/** A task too deep in woken turns to wake (wake spec §3.4): the note of a wake's answer, and its notice. */
export function tooDeepLine(taskId: string, depth: number): string {
  return `${id(taskId)} is ${depth} tasks deep in woken turns, so it stays notice-only`;
}

/** `/kanban help`: every command, with the tier it needs (spec §9.1). */
export function renderHelp(): string {
  const operate = 'operator';
  const talk = 'anyone allowed';
  const assignee = "the task's assignee";
  const reviewer = 'its reviewer, or an operator';
  const lines: Array<[string, string]> = [
    [USAGE.help, talk],
    [USAGE.stats, talk],
    [USAGE.new, operate],
    [USAGE.list, talk],
    [USAGE.show, talk],
    [USAGE.assign, operate],
    [USAGE.link, operate],
    [USAGE.workspace, operate],
    [USAGE.comment, talk],
    [USAGE.unblock, operate],
    [USAGE.wake, talk],
    [USAGE.stop, operate],
    [USAGE.archive, operate],
    [USAGE['gate add'], operate],
    [USAGE['gate list'], talk],
    [USAGE['gate remove'], operate],
    [USAGE.done, assignee],
    [USAGE.block, assignee],
    [USAGE.review, assignee],
    [USAGE.approve, reviewer],
    [USAGE.changes, reviewer],
    [USAGE['board list'], talk],
    [USAGE['board create'], operate],
    [USAGE['board use'], operate],
    [USAGE['board set'], operate],
    [USAGE['board archive'], operate],
    [USAGE['workflow list'], talk],
    [USAGE['workflow instances'], talk],
    [USAGE['workflow show'], talk],
    [USAGE['workflow preview'], talk],
    [USAGE['workflow start'], operate],
    [USAGE['workflow archive'], operate],
  ];
  return [
    '**The task board.** A task is any work -- research, a document, an operation in Lark, a chore, a change to code -- given to a role, whose agent runs it in a workspace, or to a person.',
    ...lines.map(([usage, tier]) => `\`${usage}\` (${tier})`),
    "Name a person with an @-mention: they are sent the task as a card, in the task's thread when they are in its group, else by direct message, with Done and Block, or a review with Approve and Request changes. A person named may comment on, and report on, their own task.",
    "A task with a `reviewer:` is reviewed before it is done: its assignee's done, or its agent's, goes to the reviewer. An operator may answer any review, ending a reviewer role's run.",
    'The chat a task is created in hears when it is done, needs review, has changes requested, blocks, is retried after a failure, gives up, or is stranded, and who a person was given it.',
    "A board is a queue of tasks of its own. Each chat is on one, `default` until `/kanban board use` moves it, and its `/kanban task new` and `/kanban task list` act on that board, though `/kanban task list --board <name>` lists another; a task's follow-ups and parents are on its board.",
    "A workflow is a graph of tasks written once, in a file the operator keeps; a start makes all of its tasks at once, on the board its file names, else on this chat's board, and this chat hears each of them.",
  ].join('\n');
}

/**
 * The tasks `list` shows, in chat or at a terminal (spec §9.1): the active ones,
 * grouped by status in that order, unless a filter is given; with one, those of
 * that status, or every one for `all`, in the board's order.
 */
export function listed(entries: readonly BoardEntry[], filter: DisplayStatus | 'all' | undefined): BoardEntry[] {
  const shown = entries.filter((e) =>
    filter === undefined ? ACTIVE.includes(e.status) : filter === 'all' || e.status === filter,
  );
  return filter === undefined ? ACTIVE.flatMap((status) => shown.filter((e) => e.status === status)) : shown;
}

/**
 * `/kanban task list` (spec §9.1): a board by derived status, the active tasks unless a
 * filter is given. A board other than `default` is named (spec §16).
 */
export function renderList(
  entries: readonly BoardEntry[],
  filter: DisplayStatus | 'all' | undefined,
  board: string = DEFAULT_BOARD,
  nameOf?: NameOf,
  selection?: { archived: boolean },
): string {
  // A board named by `--board` is always named, `default` too, and its hints carry it (workflows spec §19.5).
  const on = board === DEFAULT_BOARD && selection === undefined ? '' : ` on board ${label(board)}`;
  const also = selection === undefined ? '' : ` --board ${board}`;
  const header = selection?.archived === true ? [`Board **${label(board)}** is archived: nothing is added to it.`] : [];
  const ordered = listed(entries, filter);
  if (ordered.length === 0) {
    const empty =
      filter === undefined
        ? `No open tasks${on}. \`/kanban task list all${also}\` shows done and archived ones too.`
        : `No ${filter === 'all' ? '' : `${filter} `}tasks${on}.`;
    return [...header, empty].join('\n');
  }
  if (!header.length && on !== '') header.push(`Board **${label(board)}**:`);
  const rows = ordered.slice(0, LIST_MAX).map(({ task, status }) => {
    const a = task.assignee;
    const assignee = !a ? 'nobody' : a.kind === 'role' ? 'role ' + a.name : personName(a.name, nameOf);
    return [task.taskId, status, codeCell(assignee), codeCell(named(task.title, nameOf), 120)];
  });
  return fitTable(['task', 'status', 'assignee', 'title'], rows, (lines, kept) => {
    const more = ordered.length - kept;
    const tail = more ? [`… and ${more} more. \`/kanban task list <${LIST_FILTERS.join('|')}>${also}\` narrows it.`] : [];
    return [...header, '```', ...lines, '```', ...tail].join('\n');
  });
}

/** How many of a board's tasks are where, leaving out what is none: chat's and the terminal's board list. */
export function counted(s: BoardSummary): string {
  const parts = (
    [
      [s.counts.open, 'open'],
      [s.counts.review, 'in review'],
      [s.counts.blocked, 'blocked'],
      [s.counts.done, 'done'],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}`);
  return parts.length === 0 ? 'no tasks' : parts.join(', ');
}

/**
 * `/kanban board list` (spec §16): each board, its tasks by phase, its own
 * max_running and workspace where it sets them, and which one this chat is on.
 */
export function renderBoards(summaries: readonly BoardSummary[], current: string): string {
  const lines = summaries.map((s) => {
    const b = s.board;
    const settings = [
      ...(b.maxRunning === null ? [] : [`max\\_running ${b.maxRunning}`]),
      ...(b.workspace === null ? [] : [`workspace ${label(b.workspace)}`]),
    ];
    const marks = [...(b.archivedAt === null ? [] : ['archived']), ...(b.name === current ? ['this chat'] : [])];
    return (
      `**${label(b.name)}**${marks.length === 0 ? '' : ` (${marks.join(', ')})`}: ${counted(s)}` +
      settings.map((x) => ` · ${x}`).join('')
    );
  });
  return [
    ...lines,
    `\`/kanban board use <name>\` moves this chat to another board; \`/kanban board create <name>\` makes one.`,
  ].join('\n');
}

/** A run's outcome, or `working` while it is open and undecided, or `undecided` once closed without one. */
export function runState(run: RunRow): string {
  return run.outcome === null ? (run.endedAt === null ? 'working' : 'undecided') : run.outcome;
}

function runLine(run: RunRow, nameOf: NameOf | undefined): string {
  const outcome = runState(run);
  const head = `#${run.attempt} ${run.kind} · ${who(run.assignee, nameOf)} · ${forDisplay(outcome)}`;
  const said = run.summary ?? run.error;
  return said === null || said === '' ? head : `${head}: ${label(said, 300)}`;
}

/**
 * Why the dispatcher skips a claimable task (spec §6.2, §6.3, §16):
 * `/kanban task show` and `mt kanban task show` say so, in the same words, one
 * line for each reason. `escape` is a label's, and `taskId` a task id's, as the
 * line is shown.
 */
export function waitingLine(
  w: Waiting,
  escape: (text: string) => string = (t) => t,
  taskId: (id: string) => string = (t) => t,
): string {
  if (w.kind === 'workspace') {
    return `waiting: workspace ${escape(w.workspace)} is busy with task ${taskId(w.taskId)}'s agent run; it is claimed when that run ends`;
  }
  const runs = `${w.maxRunning} agent run${w.maxRunning === 1 ? '' : 's'} at once; it is claimed when one of them ends`;
  if (w.kind === 'gateway') return `waiting: the gateway is at its ${escape('kanban.max_running')}, ${runs}`;
  const whose = w.kind === 'board' ? `board ${escape(w.board)}` : `role ${escape(w.role)}`;
  return `waiting: ${whose} is at its ${escape('max_running')}, ${runs}`;
}

/** What a Wake line needs of the gateway (wake spec §10): its switch, its zone, and now, for the day. */
export interface WakeShow {
  enabled: boolean;
  /** `cron.tz`, else the process's. */
  zone: string;
  now: number;
}

/** A Wake line when the caller says nothing of the gateway: wakes on, in the process's zone, now. */
export function defaultWakeShow(): WakeShow {
  return { enabled: true, zone: processZone(), now: Date.now() };
}

/**
 * `task show`'s Wake line (wake spec §10), chat's and the terminal's in the same
 * words, the setter named as the caller names people: off; on, by whom and at
 * what depth, with the time of the task's last delivered wake, HH:MM in the
 * zone, MM-DD HH:MM on another day; or on, but wakes off on the gateway.
 */
export function wakeLine(task: TaskRow, lastWoke: number | undefined, show: WakeShow, setter: string): string {
  if (task.wakeBy === null) return 'Wake: off';
  // A role as its target (wake spec §10, §19).
  const role = task.wakeRole === null ? '' : `, for role ${task.wakeRole}`;
  if (!show.enabled) return `Wake: on, set by ${setter}${role}, but wakes are off on this gateway`;
  const head = `Wake: on, set by ${setter}${role}, depth ${task.wakeDepth}`;
  if (lastWoke === undefined) return head;
  const at = formatWall(show.zone, lastWoke);
  const day = at.slice(0, 10) === formatWall(show.zone, show.now).slice(0, 10);
  return `${head}; last woke ${day ? at.slice(11) : at.slice(5)}`;
}

/** Reaction tasks a show names (wake spec §19.9): at most five, the rest counted. */
export const REACTIONS_SHOWN = 5;

/**
 * `task show`'s lines of a wake's reaction tasks (wake spec §19.9), chat's and
 * the terminal's in the same words: for a source task, `Reactions:` and the
 * reaction tasks its outcomes made, newest first, at most five, each with its
 * display status, then how many more and where they are listed; for a reaction
 * task, the tasks its wake carried, its role and its setter.
 */
export function reactionLines(view: TaskView, setter: (principal: string) => string, code: (taskId: string) => string, list: string): string[] {
  const out: string[] = [];
  const shown = view.reactions?.slice(0, REACTIONS_SHOWN) ?? [];
  if (shown.length > 0) {
    const more = (view.reactions?.length ?? 0) - shown.length;
    out.push(`Reactions: ${shown.map((r) => `${code(r.taskId)} (${r.status})`).join(', ')}${more > 0 ? `, and ${more} more: ${list}` : ''}`);
  }
  if (view.reactsTo !== undefined) {
    const r = view.reactsTo;
    out.push(`Made by a wake of ${r.tasks.map(code).join(', ')}, for role ${r.role}, set by ${setter(r.principal)}.`);
  }
  return out;
}

/**
 * `/kanban task show` (spec §9.1): the task, its contract, gates, runs, latest output
 * and comments. Its board is named once anything is on a board but `default`:
 * the task's, or the chat's it is shown in (spec §16).
 */
export function renderShow(view: TaskView, gates: readonly GateRow[], chatBoard: string = DEFAULT_BOARD, nameOf?: NameOf, wake: WakeShow = defaultWakeShow()): string {
  const { task } = view;
  const board = task.board === DEFAULT_BOARD && chatBoard === DEFAULT_BOARD ? '' : ` · board: ${label(task.board)}`;
  const out: string[] = [
    `**${titleText(task.title, nameOf)}** ${id(task.taskId)}: ${view.status}`,
    `assignee: ${who(task.assignee, nameOf)} · reviewer: ${who(task.reviewer, nameOf)} · workspace: ${task.workspace === null ? 'not yet fixed' : label(task.workspace)}${board}`,
    wakeLine(task, view.lastWoke, wake, task.wakeBy === null ? '' : personText(task.wakeBy, nameOf)),
    ...reactionLines(view, (p) => personText(p, nameOf), id, '/kanban task list'),
  ];
  if (view.member !== undefined) out.push(memberLine(view.member, label, id));
  for (const w of view.waiting ?? []) out.push(waitingLine(w, label, id));
  if (task.phase === 'blocked' && task.blockKind !== null) {
    out.push(`blocked (${forDisplay(task.blockKind)}): ${label(task.blockReason ?? '', 500)}`);
  }
  if (view.parents.length > 0) {
    out.push(`parents: ${view.parents.map((p) => `${id(p.taskId)} (${view.statuses.get(p.taskId) ?? p.phase})`).join(', ')}`);
  }
  if (view.children.length > 0) {
    out.push(`children: ${view.children.map((c) => `${id(c.taskId)} (${view.statuses.get(c.taskId) ?? c.phase})`).join(', ')}`);
  }
  if (view.workdir !== undefined) out.push(workdirLine(view.workdir, label));
  if (task.body.trim() !== '') out.push(block(named(chatTaskBody(task), nameOf), 1500));
  const contract = Object.entries(task.contract).filter(([, v]) => v !== undefined && v.trim() !== '');
  if (contract.length > 0) {
    out.push('**Contract**');
    for (const [field, value] of contract) out.push(`${forDisplay(field)}: ${label(value ?? '', 400)}`);
  }
  if (gates.length > 0) {
    out.push('**Gates**');
    for (const g of gates) out.push(`${g.id}. ${label(g.command, 300)} (${g.timeoutS} s)`);
  }
  if (view.runs.length > 0) {
    out.push('**Runs**');
    for (const run of view.runs.slice(-5)) out.push(runLine(run, nameOf));
    const last = view.runs.at(-1);
    const output = last?.lastOutput ?? null;
    if (output !== null && output.trim() !== '') out.push('Latest output:', tail(output, 800));
  }
  if (view.comments.length > 0) {
    const shown = view.comments.slice(-5);
    out.push(`**Comments** (${shown.length} of ${view.comments.length})`);
    for (const c of shown) out.push(`${personText(c.author, nameOf)}:`, block(c.body, 400));
  }
  return out.join('\n');
}

/**
 * A member's line in `task show` (workflows spec §10): its instance, its step and its
 * item, in chat and at the terminal in the same words.
 */
export function memberLine(
  m: { instanceId: string; name: string | null; step: string; item: string | null },
  escape: (text: string) => string = (t) => t,
  code: (id: string) => string = (t) => t,
): string {
  return `workflow: ${code(m.instanceId)} ${escape(m.name ?? '(no workflow)')}, step ${escape(m.step)}${m.item === null ? '' : `, item ${escape(m.item)}`}`;
}

/**
 * Where a task with a directory of its own works (spec §18): `/kanban task show`
 * and `mt kanban task show` say so, in the same words.
 */
export function workdirLine(
  w: { path: string | null; branch: string | null; first?: true },
  escape: (text: string) => string = (t) => t,
): string {
  if (w.path === null) return `directory: its own, not made yet: ${whenMade(w)}`;
  return `directory: ${escape(w.path)}${w.branch === null ? '' : ` · branch ${escape(w.branch)}`}`;
}

/** When a task's own directory that is not made yet will be: at the agent claim that gives it one, or the next. */
export function whenMade(w: { first?: true }): string {
  return `it is made when an agent ${w.first === true ? 'first' : 'next'} takes the task up`;
}

/** `/kanban gate list` (spec §7.7): each gate's command masked, with its timeout and who defined it. */
export function renderGates(taskId: string, gates: readonly GateRow[], nameOf?: NameOf): string {
  if (gates.length === 0) return `Task ${id(taskId)} has no gates.`;
  return [
    `Gates of ${id(taskId)}, run in this order before it may complete or go to review:`,
    ...gates.map((g) => `${g.id}. ${label(g.command, 600)} (${g.timeoutS} s, by ${personText(g.createdBy, nameOf)})`),
  ].join('\n');
}

/**
 * A person's report refused by a gate (spec §7.7): the gate, how it ended, and
 * the end of its output, masked whole before it is cut, as a run's output is.
 */
export function renderGateFailure(gate: FailedGate): string {
  const how = gate.timedOut
    ? 'ran past its timeout'
    : gate.exitCode !== null
      ? `exited ${gate.exitCode}`
      : gate.signal === null
        ? 'could not start'
        : `was ended by ${forDisplay(gate.signal)}`;
  const head = `Not done: the gate ${label(gate.command, 300)} ${how}, so the report was not applied. Fix it, then report again.`;
  return gate.output.trim() === '' ? head : `${head}\nIts output:\n${tail(gate.output, 1500)}`;
}

/**
 * The outcomes a retry follows that are failures to tell a subscriber of (spec
 * §9.4). Not `interrupted`: a run the gateway's restart ended is retried quietly,
 * as the task did nothing wrong.
 */
const RETRIED: ReadonlySet<string> = new Set(['failed', 'crashed', 'timed_out', 'protocol_violation']);

function text(payload: Record<string, unknown>, key: string): string {
  const v = payload[key];
  return typeof v === 'string' ? v : '';
}

function blockedLine(task: TaskRow, kind: string, reason: string, recurrences: number, limit: number, nameOf: NameOf | undefined): string {
  const head = `**${titleText(task.title, nameOf)}** ${id(task.taskId)} is blocked (${forDisplay(kind)}): ${label(reason, 800)}`;
  if (recurrences >= limit) {
    return (
      `${head}\nIt keeps blocking for the same reason (${recurrences} times after an unblock); ` +
      'rewrite the task, or archive it and create a clearer one, rather than unblocking it again.'
    );
  }
  return `${head}\n\`/kanban task unblock ${task.taskId} [comment]\` once it can go on.`;
}


function payloadOf(event: KanbanEvent): Record<string, unknown> {
  return (typeof event.payload === 'object' && event.payload !== null ? event.payload : {}) as Record<string, unknown>;
}

/** How many of a fan-out's items a routing notice names; its count says the rest (workflow routing spec §12.2). */
const ROUTED_ITEMS = 20;

/** One decision of a `workflow_routed` payload as its notice's line (workflow routing spec §12.2), or undefined for one it does not know. */
function routedLine(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const d = raw as Record<string, unknown>;
  const step = label(text(d, 'step'), 64);
  const handler = label(text(d, 'handler'), 64);
  const why = label(text(d, 'why'), 300);
  const ids = Array.isArray(d['taskIds']) ? d['taskIds'].filter((x): x is string => typeof x === 'string') : [];
  const first = ids[0] === undefined ? '' : id(ids[0]);
  switch (d['outcome']) {
    case 'made':
      return `- ✓ ${step} made: ${first}`;
    case 'skipped':
      return `- ⏭ ${step} skipped: ${why}`;
    case 'fanned_out': {
      const items = Array.isArray(d['items']) ? d['items'].filter((x): x is string => typeof x === 'string').slice(0, ROUTED_ITEMS) : [];
      const count = typeof d['count'] === 'number' ? d['count'] : items.length;
      const more = count > items.length ? `, and ${count - items.length} more` : '';
      return `- ▶ ${step} fanned out, ${count} task${count === 1 ? '' : 's'}: ${items.map((i) => label(i, 80)).join(', ')}${more}`;
    }
    case 'routed':
      return `- ↪ ${handler} routed from ${step}: ${first}${d['standsIn'] === true ? ', standing in' : ''}`;
    case 'stood_in':
      return `- ✓ ${handler} stands in for ${step}${why === '' ? '' : `: ${why}`}; ${first} ${step} archived`;
    case 'over_limit':
      return `- ${first} ${step} ${why} again, and has been routed to ${handler} 3 times: it waits for a person now (/kanban task unblock ${ids[0] ?? ''} [comment])`;
    case 'over_cap':
      return `- ${first} ${step} ${why}, and is not routed to ${handler}: the instance has 500 tasks; it waits for a person (/kanban task unblock ${ids[0] ?? ''} [comment])`;
    case 'unread':
      return `- ${handler} ${first} is left open: ${why}`;
    default:
      return undefined;
  }
}

/** A `workflow_routed` event's notice (workflow routing spec §12.2), from its payload alone: what the transition decided, one line a decision. */
function routedNotice(p: Record<string, unknown>, name: string): string | undefined {
  const lines = (Array.isArray(p['decisions']) ? p['decisions'] : []).flatMap((d) => {
    const line = routedLine(d);
    return line === undefined ? [] : [line];
  });
  if (lines.length === 0) return undefined;
  const after = text(p, 'after');
  const workflow = workflowName(typeof p['workflowName'] === 'string' ? p['workflowName'] : null);
  return [`After ${name}${after === '' ? '' : ` ${label(after, 80)}`}, in ${label(workflow)} ${id(text(p, 'workflow'))}:`, ...lines].join('\n');
}

/**
 * Whether the event left the task blocked, so that its notice offers Unblock
 * (spec §9.2): a block of any kind but dependency, a stop, or a run whose end
 * blocked the task.
 */
export function blocksTask(event: KanbanEvent): boolean {
  const p = payloadOf(event);
  if (event.kind === 'blocked') return text(p, 'kind') !== '' && text(p, 'kind') !== 'dependency';
  if (event.kind === 'stopped') return true;
  return event.kind === 'run_ended' && p['next'] === 'blocked';
}

/**
 * The notice a subscription hears of one event (spec §9.4), or undefined when
 * the event is none: completed, review requested, changes requested with who
 * asked and the reason, blocked with its kind and reason, retrying after a
 * failure, gave up, stranded. A dependency block is not
 * one, since nobody needs to act; a throttled run's cooldown is not either, as it
 * clears by itself, and blocks as transient at its limit, which is one. For
 * people: the one line that says who a person's card went to, when it went by
 * direct message (spec §19.5), named in plain text, never mentioned -- a card in
 * the task's thread says it itself, and a claim is no notice, as only the send
 * knows where the card went -- and a card that could not be sent. A task a
 * terminal made for a chat to follow is announced there by its "Created" line,
 * and a workflow a terminal started by its start's reply.
 */
export function renderNotice(
  event: KanbanEvent,
  task: TaskRow,
  opts: {
    blockRecurrenceLimit: number;
    nameOf?: NameOf;
    /** A run's assignee, for an event from before its reviewer was recorded in it; undefined once the run is gone. */
    runAssignee?: (runId: string) => Assignee | undefined;
    /** Whether the notice goes to a thread with a root or to the chat, for a start's reply's words; the chat's unless given. */
    where?: 'thread' | 'chat';
  },
): string | undefined {
  const p = payloadOf(event);
  const name = `**${titleText(task.title, opts.nameOf)}** ${id(task.taskId)}`;
  // As the event recorded it, not as the task is now: a notice delivered late tells what was true then.
  const recurrences = typeof p['blockRecurrences'] === 'number' ? p['blockRecurrences'] : 0;
  switch (event.kind) {
    case 'completed': {
      const summary = text(p, 'summary');
      return summary.trim() === '' ? `Done: ${name}.` : `Done: ${name}\n${block(summary, 1200)}`;
    }
    case 'review_requested': {
      const reviewer = text(p, 'reviewer');
      const kind = p['reviewerKind'] === 'human' ? 'human' : 'role';
      return `Review requested for ${name}, from ${who(reviewer === '' ? null : { kind, name: reviewer }, opts.nameOf)}.`;
    }
    case 'card_sent': {
      // The group's one line, for a card it does not see. One with no `in`, from before threads, was told at its claim.
      if (p['in'] !== 'dm') return undefined;
      const person = who({ kind: 'human', name: text(p, 'to') }, opts.nameOf);
      return `📋 ${name}, ${p['kind'] === 'review' ? 'review ' : ''}assigned to ${person}`;
    }
    case 'card_failed': {
      const person = who({ kind: 'human', name: text(p, 'to') }, opts.nameOf);
      const how =
        p['kind'] === 'review'
          ? `\`/kanban task approve ${task.taskId}\` or \`/kanban task changes ${task.taskId} <reason>\``
          : `\`/kanban task done ${task.taskId} [summary]\` or \`/kanban task block ${task.taskId} <reason>\``;
      return (
        `Could not send ${person} the card for ${name}: ${label(text(p, 'error'), 300)}\n` +
        `They can answer from any chat with the bot: ${how}.`
      );
    }
    case 'blocked': {
      const kind = text(p, 'kind');
      if (kind === '' || kind === 'dependency') return undefined;
      return blockedLine(task, kind, text(p, 'reason'), recurrences, opts.blockRecurrenceLimit, opts.nameOf);
    }
    case 'stopped':
      // A person's stop, not the task blocking again by itself: never the suggestion to rewrite it.
      return blockedLine(task, 'needs_input', `stopped by ${head(masked(personName(event.actor, opts.nameOf)).replace(/\s+/g, ' ').trim(), NAME_MAX, '…')}`, 0, Number.POSITIVE_INFINITY, opts.nameOf);
    case 'run_ended': {
      const outcome = text(p, 'outcome');
      const error = text(p, 'error');
      if (p['next'] === 'retry' && RETRIED.has(outcome)) {
        const why = error === '' ? '' : `: ${label(error, 500)}`;
        return `Retrying ${name}. The last attempt ended ${forDisplay(outcome)}${why}.`;
      }
      if (p['next'] !== 'blocked') return undefined;
      const kind = text(p, 'blockKind');
      const reason = text(p, 'blockReason');
      if (kind === 'gave_up') {
        return `Gave up on ${name}: ${label(reason, 800)}\n\`/kanban task unblock ${task.taskId} [comment]\` gives it a fresh set of attempts.`;
      }
      return blockedLine(task, kind, reason, recurrences, opts.blockRecurrenceLimit, opts.nameOf);
    }
    case 'changes_requested': {
      // A run's reviewer as the event recorded it; a person by the name Lark last gave; anyone else as recorded.
      const reviewer = text(p, 'reviewer');
      const run = reviewer === '' && event.actor.startsWith('run:') ? opts.runAssignee?.(event.actor.slice(4)) : undefined;
      const by =
        reviewer !== ''
          ? who({ kind: p['reviewerKind'] === 'human' ? 'human' : 'role', name: reviewer }, opts.nameOf)
          : run !== undefined
            ? who(run, opts.nameOf)
            : personText(event.actor, opts.nameOf);
      return `Changes requested on ${name} by ${by}: ${label(text(p, 'reason'), 500)}`;
    }
    case 'stranded':
      return `Stranded: ${name}. Nobody can be given it: ${label(text(p, 'reason'), 500)}`;
    case 'task_created_followed': {
      // The "Created" line of a task a terminal made (kanban spec §22.1), from the task as it is now, as every notice.
      const whose = task.assignee === null ? 'nobody yet' : who(task.assignee, opts.nameOf);
      return `Created ${id(task.taskId)} **${titleText(task.title, opts.nameOf)}**, for ${whose}, by ${label(text(p, 'by'), 80)} from a terminal.`;
    }
    case 'workflow_started':
      // A terminal start's reply (workflows spec §18.2), on its first member, whole: it may run to 3,800 characters.
      return renderStarted(startedOf(p), opts.where ?? 'chat', (a) => who(a, opts.nameOf), opts.nameOf);
    case 'workflow_routed':
      return routedNotice(p, name);
    case 'workflow_route_failed': {
      // Said once a fault (workflow routing spec §9.4): only the event that set the instance's mark is a notice.
      if (p['first'] !== true) return undefined;
      const workflow = text(p, 'workflow');
      return (
        `Routing of ${label(workflowName(typeof p['workflowName'] === 'string' ? p['workflowName'] : null))} ${id(workflow)} failed after ${name}: ` +
        `${label(text(p, 'error'), 500)}. The gateway tries again; \`mt kanban workflow reconcile ${workflow}\` tries now.`
      );
    }
    case 'wake_set':
      // Only a wake refused as too deep is a notice (wake spec §3.4, §4.4): every other change is the command's answer.
      if (p['refused'] !== 'too_deep') return undefined;
      return tooDeepLine(task.taskId, typeof p['depth'] === 'number' ? p['depth'] : task.wakeDepth);
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// A person's cards (spec §9.2)
// ---------------------------------------------------------------------------

/** What a person's card shows, as read from the board when it is sent. */
export interface CardFacts {
  task: TaskRow;
  /** The person's run the card is for: its buttons report on it, and on nothing later. */
  run: RunRow;
  /** Each parent's latest completion, as its children are given it (spec §4.4). */
  parents: ReadonlyArray<{ task: TaskRow; summary: string }>;
  /** For a work run after a review asked for changes: what was asked, and by whom (spec §5.3). */
  changes?: { reason: string; actor: string };
  /** For a review run: the handoff under review, with what its report recorded of the workspace (spec §7.8). */
  handoff?: ReviewRequest;
  nameOf?: NameOf;
  /**
   * How many times the card has been redrawn live after a press it refused --
   * an empty box, a gate. Its buttons carry it, so a press of the redrawn card is
   * not the press before it: the SDK drops a press it has seen, by the card, the
   * presser and the button's value, for twelve hours, whatever the box held.
   */
  attempt?: number;
  /** Why the last press did nothing, shown under the title, already escaped. */
  note?: string;
  /**
   * The person's open_id, for a card sent in a task's thread (spec §19.2): the
   * card starts with an @-mention of them. Absent for a direct message, and for
   * every redraw, which would notify them of their own press.
   */
  mention?: string;
}

/** An open_id, as Lark gives one: the only thing a card mentions anyone by. */
const OPEN_ID = /^ou_[0-9A-Za-z]+$/;

/**
 * A card's first line, after an @-mention of its person when it has one (spec
 * §19.2), as Lark's markdown writes one. Put in after the line was escaped and
 * masked, so an `<at` in task text is still escaped, and only this one, made
 * from an id the gateway holds, mentions anyone.
 */
function mentioning(f: CardFacts, line: string): string {
  return f.mention !== undefined && OPEN_ID.test(f.mention) ? `<at id=${f.mention}></at> ${line}` : line;
}

/**
 * The buttons' value: a pointer, with the nonce that binds it to the task and the
 * run (spec §9.2). The attempt goes first: the SDK keys a press on the value's
 * first 128 characters. It is not under the nonce, and needs no checking.
 */
function act(appId: string, run: RunRow, name: string, attempt: number | undefined): Readonly<Record<string, string>> {
  return {
    ...(attempt === undefined || attempt === 0 ? {} : { try: String(attempt) }),
    kind: 'kanban',
    act: name,
    task: run.taskId,
    run: run.runId,
    nonce: boardCardNonce(appId, run.taskId, run.runId),
  };
}

/** The task's own text, as a card shows it: the body, then the contract. */
function taskText(task: TaskRow, bodyMax: number, nameOf: NameOf | undefined): string[] {
  const out: string[] = [];
  if (task.body.trim() !== '') out.push(block(named(chatTaskBody(task), nameOf), bodyMax));
  const contract = Object.entries(task.contract).filter(([, v]) => v !== undefined && v.trim() !== '');
  if (contract.length > 0) {
    out.push('**Contract**');
    for (const [field, value] of contract) out.push(`${forDisplay(field)}: ${label(value ?? '', 400)}`);
  }
  return out;
}

/**
 * A task card, sent to its assignee when it becomes ready (spec §9.2): the title,
 * the body, the contract, the parents' summaries, and Done and Block, which
 * submit what was typed in the box -- the summary, or the reason.
 */
export function renderTaskCard(f: CardFacts, appId: string): CardView {
  const { task, run } = f;
  const out = [mentioning(f, `📋 For you to do: **${titleText(task.title, f.nameOf)}** ${id(task.taskId)}`)];
  if (f.note !== undefined) out.push(f.note);
  if (f.changes !== undefined) {
    out.push(`**Changes asked** by ${personText(f.changes.actor, f.nameOf)}:`, block(f.changes.reason, 1200));
  }
  out.push(...taskText(task, 1500, f.nameOf));
  const parents = f.parents.slice(0, 5);
  if (parents.length > 0) {
    out.push('**From its parents**');
    for (const p of parents) {
      out.push(`${id(p.task.taskId)} **${titleText(p.task.title, f.nameOf, 120)}**:`, block(p.summary === '' ? '(no summary)' : p.summary, 600));
    }
    if (f.parents.length > parents.length) out.push(`… and ${f.parents.length - parents.length} more: \`/kanban task show ${task.taskId}\``);
  }
  out.push(
    `Type a summary and press **Done**, or why it is blocked and press **Block**. ` +
      `In any chat with the bot, \`/kanban task done ${task.taskId} [summary]\` and \`/kanban task block ${task.taskId} <reason>\` do the same.`,
  );
  const buttons: CardButton[] = [
    { label: 'Done', style: 'primary', value: act(appId, run, 'done', f.attempt) },
    { label: 'Block', style: 'danger', value: act(appId, run, 'block', f.attempt) },
  ];
  return {
    markdown: out.join('\n'),
    input: { placeholder: 'A summary, or why it is blocked' },
    buttons,
    ...(f.attempt === undefined || f.attempt === 0 ? {} : { attempt: f.attempt }),
  };
}

/**
 * A review card, sent to its reviewer (spec §9.2): the handoff, what to review --
 * the reported commit, when one was recorded (spec §7.8) -- the task, and Approve
 * and Request changes, which submits the reason typed in the box.
 */
export function renderReviewCard(f: CardFacts, appId: string): CardView {
  const { task, run } = f;
  const out = [mentioning(f, `🔎 For you to review: **${titleText(task.title, f.nameOf)}** ${id(task.taskId)}`)];
  if (f.note !== undefined) out.push(f.note);
  const h = f.handoff;
  if (h !== undefined) {
    // A run's report is its agent's; a person's, by name.
    const by = h.actor.startsWith('run:') ? 'its agent' : personText(h.actor, f.nameOf);
    out.push(`**The handoff**, from ${by}:`, block(h.summary === '' ? '(no summary)' : h.summary, 1500));
    const state = describeReported(h);
    if (state !== undefined) out.push(`To review: ${forDisplay(state)}.`);
  }
  out.push(...taskText(task, 1200, f.nameOf));
  out.push(
    `Press **Approve**, or type what needs changing and press **Request changes**. ` +
      `In any chat with the bot, \`/kanban task approve ${task.taskId}\` and \`/kanban task changes ${task.taskId} <reason>\` do the same.`,
  );
  const buttons: CardButton[] = [
    { label: 'Approve', style: 'primary', value: act(appId, run, 'approve', f.attempt) },
    { label: 'Request changes', style: 'danger', value: act(appId, run, 'changes', f.attempt) },
  ];
  return {
    markdown: out.join('\n'),
    input: { placeholder: 'What needs changing' },
    buttons,
    ...(f.attempt === undefined || f.attempt === 0 ? {} : { attempt: f.attempt }),
  };
}

/**
 * A card once acted on, or found out of date (spec §9.2): its title and what
 * happened, with no buttons left to press.
 */
export function renderCardOutcome(task: { taskId: string; title: string }, outcome: string, byOpenId?: string, nameOf?: NameOf): CardView {
  return {
    markdown: `**${titleText(task.title, nameOf)}** ${id(task.taskId)}\n${outcome}`,
    buttons: [],
    ...(byOpenId === undefined ? {} : { byOpenId }),
  };
}

/**
 * The line a block's notice ends with when the waker deferred its Unblock
 * button (wake spec §5.9): people have seen the block, and the agent gets the
 * first try.
 */
export const AGENT_FIRST_LINE = 'The agent is looking at it first.';

/** What a deferred block's `AGENT_FIRST_LINE` reads once its button card is sent (wake spec §5.9). */
export const AGENT_COULD_NOT_LINE = 'The agent could not lift it; the Unblock button is below.';

/** The same, when Lark took the button's card as text, so no button came: the typed command lifts it. */
export function agentCouldNotTyped(taskId: string): string {
  return `The agent could not lift it; ${typedUnblock(taskId)} lifts it.`;
}

/**
 * The line the notifier ends a deferred block's notice with, and only that: a
 * line of its own, at a notice's end, so a reason that quotes the sentence is
 * left as it is.
 */
const AGENT_FIRST_AT_END = /\nThe agent is looking at it first\.(?=\n\n|$)/;

/**
 * The card a deferred Unblock button goes in once it is due (wake spec §5.9):
 * the task by id and title, the reason not repeated, worded by why it is due.
 */
export function deferredButtonText(why: DeferredWhy, taskId: string, title: string, nameOf?: NameOf): string {
  return `${deferredButtonLine(why, taskId, title, nameOf)}\n${typedUnblock(taskId)} also lifts it.`;
}

/** The card's first line, by why (wake spec §5.9). */
function deferredButtonLine(why: DeferredWhy, taskId: string, title: string, nameOf?: NameOf): string {
  const block = `the block on ${id(taskId)} **${titleText(title, nameOf)}**`;
  switch (why) {
    case 'tried':
      return `The agent could not lift ${block}.`;
    case 'turn_failed':
      return `The agent's turn ended without lifting ${block}.`;
    case 'running':
      return `The agent is still working on ${block}; lift it here if you can answer it.`;
    case 'not_woken':
    case 'restart':
      return `The agent was not woken for ${block}; lift it here.`;
  }
}

/**
 * The typed command that lifts a block, for a card whose button may not
 * arrive: Lark can refuse a card and take its text alone.
 */
export function typedUnblock(taskId: string): string {
  return `\`/kanban task unblock ${taskId}\``;
}

/** An Unblock under a notice of a block (spec §9.2), bound to the task and the event that blocked it. */
export function unblockButton(appId: string, event: Pick<KanbanEvent, 'id' | 'taskId'>): CardButton {
  const ref = `event:${event.id}`;
  return {
    label: `Unblock ${event.taskId}`,
    style: 'primary',
    value: { kind: 'kanban', act: 'unblock', task: event.taskId, event: String(event.id), nonce: boardCardNonce(appId, event.taskId, ref) },
  };
}

/** One Unblock of a recorded message, as its redraw shows it: still a button, or lifted by someone at a time. */
export interface UnblockShown {
  taskId: string;
  blockEvent: number;
  /** `woken`: lifted by a woken turn, on its setter's authority (wake spec §9.3). */
  lift?: { kind: 'unblocked' | 'archived'; actor: string; at: number; woken?: boolean };
  /** False for a block the message told of without its button, deferred by the waker (wake spec §5.9); a button unless said. */
  hasButton?: boolean;
  /** For a row with no button: its deferred button's state, if its row was written. */
  deferred?: DeferredState;
  /** Its deferred button's card went as text: no button came. */
  deferredAsText?: boolean;
}

/**
 * A message of notices redrawn once a block it offered Unblock for has been
 * lifted (spec §9.2, amended by the unblock redraw): its text as it was sent,
 * then a line for each lifted block, "`<task>`: Unblocked by <name> at HH:MM",
 * "Unblocked by <name> (woken by the board)" for a woken turn's (wake spec §9.3),
 * or "Archived by" for a task archived while blocked, at the time `when` says,
 * the person by chat name, else as recorded; and the buttons
 * of the blocks not yet lifted, as they were.
 */
export function renderUnblockRedraw(
  appId: string,
  markdown: string,
  buttons: readonly UnblockShown[],
  when: (ms: number) => string,
  nameOf?: NameOf,
): CardView {
  const lines = buttons.flatMap((b) =>
    b.lift === undefined
      ? []
      : [
          `${id(b.taskId)}: ${b.lift.kind === 'archived' ? 'Archived' : 'Unblocked'} by ${personText(b.lift.actor, nameOf)}${b.lift.woken === true ? ' (woken by the board)' : ''} at ${when(b.lift.at)}`,
        ],
  );
  // A notice that deferred buttons (wake spec §5.9): its Nth "looking at it first"
  // is its Nth buttonless row's, in block event order, as the batch was sent in
  // event order; a row whose button card was sent reads that the button is below.
  const deferred = buttons.filter((b) => b.hasButton === false);
  const parts = markdown.split(new RegExp(AGENT_FIRST_AT_END.source, 'g'));
  const line = (b: UnblockShown | undefined): string =>
    b?.deferred !== 'sent' ? AGENT_FIRST_LINE : b.deferredAsText === true ? agentCouldNotTyped(b.taskId) : AGENT_COULD_NOT_LINE;
  const text = parts.reduce((acc, part, i) => (i === 0 ? part : `${acc}\n${line(deferred[i - 1])}${part}`), '');
  return {
    markdown: lines.length === 0 ? text : `${text}\n\n${lines.join('\n')}`,
    buttons: buttons
      .filter((b) => b.lift === undefined && b.hasButton !== false)
      .map((b) => unblockButton(appId, { id: b.blockEvent, taskId: b.taskId })),
  };
}

// ---------------------------------------------------------------------------
// Workflows (workflows spec §9, §10)
// ---------------------------------------------------------------------------

/** How long a reply about a workflow may be: under 3,800 characters, the notices' own bound, as Lark takes 4,000 in one message. */
export const WORKFLOW_REPLY_MAX = 3_800;

/** A reply lists at most 30 tasks, as `/kanban task list` lists 30 lines. */
export const WORKFLOW_REPLY_TASKS = 30;

/** A title in a reply's line, cut at 80 characters. */
const WORKFLOW_TITLE_MAX = 80;

/**
 * `head` and as many of `lines` as fit, then `more(n)` for the `n` left out,
 * then `tail`: at most `WORKFLOW_REPLY_TASKS` lines, dropped from the end until
 * the whole is under `WORKFLOW_REPLY_MAX` (workflows spec §9).
 */
export function fitted(
  head: readonly string[],
  lines: readonly string[],
  tail: readonly string[],
  more: (n: number) => string,
  total = lines.length,
): string {
  let kept = Math.min(lines.length, WORKFLOW_REPLY_TASKS);
  // `total` counts what `lines` left out already: a start's payload holds its first 30 members of more.
  const render = (n: number): string => [...head, ...lines.slice(0, n), ...(n < total ? [more(total - n)] : []), ...tail].join('\n');
  while (kept > 0 && render(kept).length >= WORKFLOW_REPLY_MAX) kept -= 1;
  return render(kept);
}

/** One task of a DAG, as a preview says it, in chat and at the terminal alike (workflows spec §6). */
export interface PreviewLine {
  ref: string;
  title: string;
  assignee: string | null;
  parents: readonly string[];
  gates: number;
}

/** A DAG's tasks, as a preview lists them: its ref, its title, its assignee, its parents' refs, and how many gates it has. */
export function previewLines(dag: { tasks: readonly { ref: string; title: string; assignee: string | null; parents: readonly string[]; gates: readonly unknown[] }[] }): PreviewLine[] {
  return dag.tasks.map((t) => ({ ref: t.ref, title: t.title, assignee: t.assignee, parents: t.parents, gates: t.gates.length }));
}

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
export function workflowName(name: string | null): string {
  return name ?? '(no workflow)';
}

/**
 * `/kanban workflow preview` (workflows spec §9): what a start would make, one line a task, and that nothing was made;
 * for a routed file (workflow routing spec §12.3), then each step made later, in the words of a check, and how many it could make;
 * above them, the flow diagram of its plan, or of its DAG's tasks (flow diagram spec §3.3).
 */
export function renderPreview(
  name: string,
  dag: { board: string | null; tasks: readonly (FlowTask & { title: string; assignee: string | null; gates: readonly unknown[] })[] },
  whom: (name: string) => string,
  nameOf?: NameOf,
  chatBoard?: string,
  plan?: Plan | null,
): string {
  // Named when not default, or not the chat's (workflows spec §19.3).
  const on = dag.board ?? DEFAULT_BOARD;
  const board = on === DEFAULT_BOARD && (chatBoard === undefined || chatBoard === on) ? '' : `, on board **${label(on)}**`;
  const n = dag.tasks.length;
  const lines = previewLines(dag).map((t) => {
    const after = t.parents.length === 0 ? '' : `, after ${t.parents.map((p) => `\`${label(p, 64)}\``).join(', ')}`;
    const gates = t.gates === 0 ? '' : `, ${t.gates} gate${t.gates === 1 ? '' : 's'}`;
    return `- \`${label(t.ref, 64)}\` ${titleText(t.title, nameOf, WORKFLOW_TITLE_MAX)}, for ${t.assignee === null ? 'nobody yet' : whom(t.assignee)}${after}${gates}`;
  });
  const later = plan === undefined || plan === null ? [] : laterLines(plan).map((l) => `- ${label(l.step, 64)}: ${label(l.words, 300)}`);
  const counted = plan === undefined || plan === null ? `${n} task${n === 1 ? '' : 's'}` : laterCount(plan, n);
  const head = [`${label(name)} would make ${counted}${board}:`];
  const listed = [...lines, ...later];
  const tail = [`Nothing was made: \`/kanban workflow start ${label(name)}\`, with these params, makes it.`];
  const more = (left: number): string => `… and ${left} more.`;
  const top = flowFitted(flowFor(plan ?? null, dag.tasks), (t) => fitted([...t, ...head], [], tail, more, listed.length));
  return fitted([...top, ...head], listed, tail, more);
}

/** A member as a start's reply lists it: flat, as a task row keeps it, and as `workflow_started`'s payload holds it. */
export interface StartedTask {
  taskId: string;
  title: string;
  assignee: string | null;
  assigneeKind: 'role' | 'human' | null;
}

/** What a start's reply says (workflows spec §9, §18.2): from chat's rows, or from a terminal start's `workflow_started`. */
export interface StartedReply {
  instance: { instanceId: string; name: string | null; board: string };
  /** The members in position order: all of them from chat's rows, the first 30 from a payload. */
  tasks: readonly StartedTask[];
  /** How many members the instance has. */
  count: number;
  /** Whether any member names a person, as assignee or reviewer. */
  people: boolean;
  /** Who started it at a terminal, as nobody in the chat typed it; absent for a chat's own start. */
  by?: string;
  /** How many steps wait to be made as results come (workflow routing spec §12.3). */
  waiting?: number;
}

/** A start's reply from what the start made, as chat's start builds it. */
export function startedReply(made: { instance: { instanceId: string; name: string | null; board: string }; tasks: readonly { task: TaskRow }[]; waiting?: readonly string[] }): StartedReply {
  return {
    instance: made.instance,
    tasks: made.tasks.map(({ task }) => ({ taskId: task.taskId, title: task.title, assignee: task.assignee?.name ?? null, assigneeKind: task.assignee?.kind ?? null })),
    count: made.tasks.length,
    people: made.tasks.some(({ task }) => task.assignee?.kind === 'human' || task.reviewer?.kind === 'human'),
    ...(made.waiting === undefined || made.waiting.length === 0 ? {} : { waiting: made.waiting.length }),
  };
}

/** A `workflow_started` payload as a reply, read from the payload alone: the notifier reads no workflow table (workflows spec §18.2). */
function startedOf(p: Record<string, unknown>): StartedReply {
  const tasks = (Array.isArray(p['tasks']) ? p['tasks'] : []).flatMap((raw): StartedTask[] => {
    if (typeof raw !== 'object' || raw === null) return [];
    const t = raw as Record<string, unknown>;
    const kind = t['assigneeKind'] === 'human' || t['assigneeKind'] === 'role' ? t['assigneeKind'] : null;
    return [{ taskId: text(t, 'taskId'), title: text(t, 'title'), assignee: typeof t['assignee'] === 'string' ? t['assignee'] : null, assigneeKind: kind }];
  });
  return {
    instance: { instanceId: text(p, 'workflow'), name: typeof p['workflowName'] === 'string' ? p['workflowName'] : null, board: text(p, 'board') || DEFAULT_BOARD },
    tasks,
    count: typeof p['count'] === 'number' ? p['count'] : tasks.length,
    people: p['people'] === true,
    by: text(p, 'by') || 'the operator',
    ...(typeof p['waiting'] === 'number' && p['waiting'] > 0 ? { waiting: p['waiting'] } : {}),
  };
}

/**
 * A start's reply (workflows spec §9): the instance, one line a task in position order
 * with its id, its title and its assignee, and who hears, in the words of the
 * thread or of the chat. A terminal's names who started it (§18.2).
 */
export function renderStarted(reply: StartedReply, where: 'thread' | 'chat', whom: (a: Assignee) => string, nameOf?: NameOf, chatBoard?: string): string {
  const { instance, tasks, count: n } = reply;
  // Named when not default, or not the chat's; on another board than the chat's, pointed to (workflows spec §19.3).
  const elsewhere = chatBoard !== undefined && instance.board !== chatBoard;
  const board = instance.board === DEFAULT_BOARD && !elsewhere ? '' : `, on board **${label(instance.board)}**`;
  const pointer = elsewhere ? [`Its tasks are on board **${label(instance.board)}**: \`/kanban task list --board ${instance.board}\` lists that board.`] : [];
  const lines = tasks.map((t) => {
    const assignee = t.assignee === null ? 'nobody yet' : whom({ kind: t.assigneeKind === 'human' ? 'human' : 'role', name: t.assignee });
    return `- ${id(t.taskId)} ${titleText(t.title, nameOf, WORKFLOW_TITLE_MAX)}, for ${assignee}`;
  });
  const started = `${label(workflowName(instance.name))} ${reply.by === undefined ? 'as' : 'from a terminal as'} ${id(instance.instanceId)}`;
  const head = reply.by === undefined ? `Started ${started}` : `${label(reply.by, 80)} started ${started}`;
  const cards =
    !reply.people
      ? ''
      : where === 'thread'
        ? " A person's card comes in this thread when their task is ready, or by direct message if they are not in this group."
        : ' A person is sent their card by direct message once their task is ready.';
  const w = reply.waiting ?? 0;
  const later = w === 0 ? [] : [`${w} more step${w === 1 ? ' is' : 's are'} made as results come: \`/kanban workflow show ${instance.instanceId}\` follows them.`];
  return fitted(
    [`${head}, ${n} task${n === 1 ? '' : 's'}${board}:`],
    lines,
    [
      ...later,
      ...pointer,
      `${where === 'thread' ? 'This thread' : 'This chat'} hears when each task is done, needs review, has changes requested, blocks, is retried after a failure, gives up or is stranded.${cards}`,
    ],
    (more) => `… and ${more} more: \`/kanban workflow show ${instance.instanceId}\` lists them all.`,
    n,
  );
}

/** `/kanban workflow list` (workflows spec §10): each usable workflow with its description and params, and each that is not with why. */
export function renderWorkflows(list: {
  usable: readonly { name: string; description: string | undefined; board?: string | undefined }[];
  broken: readonly { name: string; problem: string }[];
}, params: (name: string) => string): string {
  const lines = [
    ...list.usable.map((w) => ({
      name: w.name,
      line: `- **${label(w.name)}**${w.description === undefined ? '' : `: ${label(w.description, 200)}`} · params: ${label(params(w.name), 400)}${w.board === undefined ? '' : ` · board **${label(w.board)}**`}`,
    })),
    ...list.broken.map((b) => ({ name: b.name, line: `- **${label(b.name)}** is not usable: ${label(b.problem, 300)}` })),
  ]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((l) => l.line);
  if (lines.length === 0) return 'No workflows: a workflow is a file, `$MT_HOME/workflows/<name>.yaml`, which the operator writes.';
  return fitted(['**Workflows**'], lines, ['`/kanban workflow preview <name> key=value ...` shows what a start would make.'], (more) => `… and ${more} more.`);
}

/** A time as a reply says it, to the minute, in UTC. */
export function whenText(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Who made an instance, as a reply names them: a person by the name Lark last gave, the operator by login, a run by its id. */
export function makerText(createdBy: string, nameOf: NameOf): string {
  if (createdBy.startsWith('operator:')) return `the operator ${label(createdBy.slice('operator:'.length), 80)}`;
  if (createdBy.startsWith('run:')) return `run ${id(createdBy.slice('run:'.length))}`;
  return personText(createdBy, nameOf);
}

/**
 * An instance's members done of its total (workflows spec §10), as chat and the terminal
 * say it. An archived member counts as finished, so an archived instance's are
 * "finished", never "done", which its members are not.
 */
export function membersDone(s: { status: string; done: number; total: number }): string {
  return `${s.done} of ${s.total} ${s.status === 'archived' ? 'finished' : 'done'}`;
}

/** `/kanban workflow instances [all] [--board <name>]` (workflows spec §10, §19.5): the board's instances, newest first, at most 30 rows. */
export function renderInstances(
  summaries: readonly { instance: { instanceId: string; name: string | null; createdBy: string; createdAt: number }; status: string; done: number; total: number; blocked: number }[],
  opts: {
    board: string;
    all: boolean;
    total: number;
    read: number;
    nameOf: (principal: string) => string | undefined;
    /** Named by `--board`: the board is always said, and the hint carries it, so it works as typed. */
    named?: boolean;
  },
): string {
  const on = opts.board === DEFAULT_BOARD && opts.named !== true ? '' : ` on board **${label(opts.board)}**`;
  const again = opts.named === true ? ` --board ${opts.board}` : '';
  const past = opts.total > opts.read ? [`Only the ${opts.read} newest are read; an older instance is shown by its id, with \`/kanban workflow show\`.`] : [];
  if (summaries.length === 0) {
    return [
      opts.all
        ? `No workflow instances${on}.`
        : `No running or blocked workflow instances${on}. \`/kanban workflow instances all${again}\` shows done and archived ones too.`,
      ...past,
    ].join('\n');
  }
  const rows = summaries.slice(0, LIST_MAX).map((s) => [
    s.instance.instanceId, codeCell(workflowName(s.instance.name)),
    s.status === 'blocked' ? `blocked (${s.blocked})` : s.status, membersDone(s),
    codeCell(personName(s.instance.createdBy, opts.nameOf)), whenText(s.instance.createdAt),
  ]);
  return fitTable(['instance', 'workflow', 'status', 'members', 'by', 'when'], rows, (lines, kept) => [
    `Workflow instances${on}:`, '```', ...lines, '```',
    ...(kept < summaries.length ? [`… and ${summaries.length - kept} more.`] : []), ...past,
  ].join('\n'), [3]);
}

/** How an instance was made, as `show` says it: in chat, at the terminal, by a wake (wake spec §19.12), or by a run, by its task. */
function howMade(via: { kind: string }, fromTask: string | null): string {
  if (via.kind === 'chat') return 'in chat';
  if (via.kind === 'operator') return 'at the terminal';
  if (via.kind === 'wake') return fromTask === null ? 'by a wake' : `by a wake of ${id(fromTask)}`;
  return fromTask === null ? 'by a run' : `by a run of ${id(fromTask)}`;
}

/** A param's value, as `show` says it: a list's items joined, a person's principal by name (spec §9.3). */
function paramText(value: string | readonly string[], nameOf: NameOf | undefined): string {
  return (typeof value === 'string' ? [value] : value).map((v) => personName(v, nameOf)).join(', ');
}

/** How long `show`'s Params line may be, as a whole: with the head's other lines, a reply keeps room for its tasks. */
const PARAMS_LINE_MAX = 1_200;

/** `show`'s Params line: each param, as many as fit in PARAMS_LINE_MAX, then how many were left out. */
function paramsLine(params: ReadonlyArray<readonly [string, string | readonly string[]]>, nameOf: NameOf | undefined): string {
  const parts = params.map(([k, v]) => `${label(k, 40)}: ${label(paramText(v, nameOf), 200)}`);
  const more = (n: number): string => ` · … and ${n} more param${n === 1 ? '' : 's'}`;
  let line = 'Params:';
  for (const [n, part] of parts.entries()) {
    const next = `${line}${n === 0 ? ' ' : ' · '}${part}`;
    const left = parts.length - n - 1;
    // Room is kept for the count of those left out, unless this is the last.
    if (next.length + (left > 0 ? more(left).length : 0) > PARAMS_LINE_MAX) return `${line}${n === 0 ? ' …' : ''}${more(parts.length - n)}`;
    line = next;
  }
  return line;
}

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
      createdVia: { kind: string; senderParams?: readonly string[] };
      createdAt: number;
      plan: Plan | null;
      dag: { params: Readonly<Record<string, string | readonly string[]>>; tasks: readonly FlowTask[] };
    };
    description: string | undefined;
    members: readonly { step: string; item: string | null; ref?: string; task: TaskRow; status: DisplayStatus }[];
    related: readonly { task: TaskRow; status: DisplayStatus }[];
    relatedInstances: readonly { instanceId: string; name: string | null; tasks: number }[];
    status: string;
    done: number;
    total: number;
    blocked: number;
    /** A routed instance's step lines (workflow routing spec §12.1). */
    steps?: readonly { step: string; mark: string; text: string; state: string; items: number | null; done: number | null; from: string | null }[];
    routingFailed?: { at: number; error: string };
  },
  chatBoard: string,
  whom: (a: Assignee | null) => string,
  nameOf: (principal: string) => string | undefined,
): string {
  const { instance } = view;
  const board = instance.board === chatBoard && chatBoard === DEFAULT_BOARD ? '' : ` · board: **${label(instance.board)}**`;
  const status = view.status === 'blocked' ? `blocked (${view.blocked})` : view.status;
  const head = [
    `**${label(workflowName(instance.name))}** ${id(instance.instanceId)}: ${status}, ${membersDone(view)}${board}`,
    ...(view.description === undefined ? [] : [label(view.description, 300)]),
    `Started by ${makerText(instance.createdBy, nameOf)}, ${howMade(instance.createdVia, view.members[0]?.task.createdFromTask ?? null)}, ${whenText(instance.createdAt)}`,
  ];
  const bound = instance.createdVia.kind === 'chat' ? instance.createdVia.senderParams : undefined;
  const params = Object.entries(instance.dag.params).filter(([key]) => !bound?.includes(key));
  if (params.length > 0) head.push(paramsLine(params, nameOf));
  if (view.routingFailed !== undefined) {
    const at = new Date(view.routingFailed.at).toISOString().slice(11, 16);
    head.push(`Routing failed at ${at} UTC: ${label(view.routingFailed.error, 500)}. The gateway tries again; \`mt kanban workflow reconcile ${instance.instanceId}\` tries now.`);
  }
  const lines: string[] = [];
  const member = (m: (typeof view.members)[number], handler: boolean): string => {
    const ref = handler && m.ref !== undefined ? ` ${label(m.ref, 64)}` : '';
    const item = m.item === null ? '' : ` ${label(m.item, 80)}:`;
    const why = m.task.phase === 'blocked' && m.task.blockKind !== null ? ` (${forDisplay(m.task.blockKind)}): ${label(m.task.blockReason ?? '', 200)}` : '';
    return `- ${id(m.task.taskId)}${ref}${item} ${m.status}${why} · ${whom(m.task.assignee)}`;
  };
  if (view.steps !== undefined) {
    // Every step, real or pending, in the plan's order, its tasks under it (workflow routing spec §12.1).
    for (const s of view.steps) {
      lines.push(`${s.mark} ${label(s.text, 300)}`);
      for (const m of view.members) if (m.step === s.step) lines.push(member(m, s.state === 'routed'));
    }
  } else {
    let step: string | undefined;
    for (const m of view.members) {
      if (m.step !== step) {
        step = m.step;
        lines.push(`**${label(m.step, 64)}**`);
      }
      lines.push(member(m, false));
    }
  }
  if (view.related.length > 0 || view.relatedInstances.length > 0) {
    lines.push('**Related**, not members:');
    for (const r of view.related) lines.push(`- ${id(r.task.taskId)} ${titleText(r.task.title, nameOf, WORKFLOW_TITLE_MAX)}: ${r.status}`);
    for (const o of view.relatedInstances) {
      lines.push(`- ${id(o.instanceId)} ${label(workflowName(o.name))}, ${o.tasks} task${o.tasks === 1 ? '' : 's'}: \`/kanban workflow show ${o.instanceId}\``);
    }
  }
  // Every line counts here, not only the tasks': as many as fit, then what was cut, the diagram's head kept whole.
  const draw = (top: readonly string[], n: number): string =>
    [...top, ...head, ...lines.slice(0, n), ...(n < lines.length ? [`… and ${lines.length - n} more lines: \`mt kanban workflow show ${instance.instanceId}\` at the terminal gives every one.`] : [])].join('\n');
  const statuses = new Map(view.members.flatMap((m) => (m.ref === undefined ? [] : [[m.ref, m.status] as const])));
  const top = flowFitted(flowFor(instance.plan, instance.dag.tasks, view.steps ?? [], statuses), (t) => draw(t, 0));
  let kept = lines.length;
  while (kept > 0 && draw(top, kept).length >= WORKFLOW_REPLY_MAX) kept -= 1;
  return draw(top, kept);
}

// ---------------------------------------------------------------------------
// Progress cards (progress cards spec §5.3, §6)
// ---------------------------------------------------------------------------

/** A tool's title on a progress card, cut before the calls are grouped (spec §6.2). */
export const PROGRESS_TITLE_CHARS = 80;
/** The tool line's most, cut from its front (spec §6.2). */
export const PROGRESS_TOOLS_CHARS = 1_500;
/** The tail of the agent's text, at most (spec §6.3). */
export const PROGRESS_TAIL_CHARS = 600;
/** Where in the tail's first characters a line break or a space is looked for to cut at (spec §6.3). */
const PROGRESS_TAIL_SEEK = 200;
/** The checklist's lines, at most, a `+N more` among them (hook nudges spec §3.6). */
export const PROGRESS_TODO_LINES = 8;
/** Each todo item's mark; a `cancelled` item is not drawn. */
const TODO_MARKS: Readonly<Record<TodoStatus, string>> = { completed: '☑', in_progress: '▶', pending: '☐', cancelled: '' };

/**
 * Where a run is, as a progress card draws it (spec §5.3): undecided; decided
 * but still open, by its own report, by a stop, or by anything else; or ended,
 * closed.
 */
export type ProgressState = 'undecided' | 'reported' | 'stopping' | 'ending' | 'ended';

const REPORTED: ReadonlySet<string> = new Set(REPORTED_OUTCOMES);

export function progressState(run: RunRow): ProgressState {
  if (run.endedAt !== null) return 'ended';
  if (run.outcome === null) return 'undecided';
  if (REPORTED.has(run.outcome)) return 'reported';
  return run.outcome === 'cancelled' ? 'stopping' : 'ending';
}

/** A run's outcome as a progress card says it: a mark and a word, never the raw outcome (spec §5.3). */
export function outcomeWord(outcome: RunOutcome, runEnded?: KanbanEvent): { mark: '✓' | '✗' | '⏸'; word: string } {
  switch (outcome) {
    case 'completed':
      return { mark: '✓', word: 'completed' };
    case 'review_requested':
      return { mark: '✓', word: 'sent for review' };
    case 'changes_requested':
      return { mark: '✓', word: 'changes requested' };
    case 'blocked':
    case 'terminal_provider':
      return { mark: '⏸', word: 'blocked' };
    case 'failed':
    case 'crashed':
    case 'timed_out':
    case 'protocol_violation': {
      const p = (runEnded?.payload ?? {}) as Record<string, unknown>;
      return { mark: '✗', word: p['next'] === 'blocked' && p['blockKind'] === 'gave_up' ? 'gave up' : 'failed' };
    }
    case 'rate_limited':
      return { mark: '✗', word: 'throttled' };
    case 'cancelled':
      return { mark: '⏸', word: 'stopped' };
    case 'superseded':
      return { mark: '⏸', word: 'superseded' };
    case 'interrupted':
      return { mark: '⏸', word: 'interrupted by a restart' };
  }
}

/** What a progress card shows of its run, read by the loop from the board and the session. */
export interface ProgressFacts {
  task: TaskRow;
  run: RunRow;
  /** "Run N of M", fixed when the card's row was written (spec §5.4). */
  tryNumber: number;
  tryLimit: number;
  /** The run's tool calls, whole run, in the order first heard of. */
  tools: readonly ToolLine[];
  /** The latest turn's text, as the agent said it: masked here. */
  text: string;
  /** An approval is waiting for a person (spec §6.4). */
  approvalWaiting: boolean;
  /** The run's session has events: false draws "Starting…". */
  started: boolean;
  now: number;
  /** The run's `run_ended`, for "gave up" from "failed". */
  runEnded?: KanbanEvent;
  /** Who asked for the stop, for a stopping run: the `stopped` event's actor. */
  stoppedBy?: string;
  /** For an ended run: how long it ran, or null when no end is known (spec §5.3). */
  ranMs?: number | null;
  /** A stale press: the line "This run has ended." under the final line (spec §8.4). */
  pressedEnded?: boolean;
  /** The Stop button's try (spec §6.5); 0 or absent for none. */
  attempt?: number;
  nameOf?: NameOf;
}

/** "running 4 min", in whole minutes, so it changes once a minute (spec §6.1). */
export function runningFor(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'running under a minute';
  if (minutes < 60) return `running ${minutes} min`;
  return `running ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** "after 14 min 3 s": to the second below an hour, to the minute above (spec §6.6). */
export function ranFor(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `after ${seconds} s`;
  if (seconds < 3600) return `after ${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  const minutes = Math.floor(seconds / 60);
  return `after ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The first `max` code points, with `…` when cut: never half an emoji. */
function headChars(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

/**
 * The tool line (spec §6.2): each title masked whole, a trailing prefix of a
 * known secret withheld, then cut to 80 characters before the calls are
 * grouped, so a cut cannot leave part of a secret; then the line cut from the
 * front to 1,500 characters, whole groups dropped and counted by their calls,
 * so the latest tools stay.
 */
function progressTools(tools: readonly ToolLine[]): string {
  const title = (t: ToolLine): string => headChars(withholdSecretPrefix(redactKnownSecrets(stripControl(t.title))), PROGRESS_TITLE_CHARS);
  const groups = toolGroupsCounted(tools.map((t) => ({ title: title(t), status: t.status })));
  let from = 0;
  let dropped = 0;
  const line = (): string => `${from > 0 ? `… ${dropped} earlier · ` : ''}${groups.slice(from).map((g) => (g.count === 1 ? g.label : `${g.label} ×${g.count}`)).join(' · ')}`;
  while (from < groups.length - 1 && line().length > PROGRESS_TOOLS_CHARS) {
    dropped += groups[from]?.count ?? 0;
    from += 1;
  }
  return line();
}

/**
 * The tail of the agent's text (spec §6.3): masked whole first, a trailing
 * prefix of a known secret withheld, then its last 600 characters, cut forward
 * to a line break in their first 200, else to a space there, else at the
 * character; quoted, with a line saying what was cut.
 */
export function progressTail(text: string): string {
  const whole = redactKnownSecrets(withholdSecretPrefix(stripControl(text))).replace(/\r\n?/g, '\n').trim();
  if (whole === '') return '';
  if (whole.length <= PROGRESS_TAIL_CHARS) return quoted(whole);
  let cut = end(whole, PROGRESS_TAIL_CHARS);
  const seek = cut.slice(0, PROGRESS_TAIL_SEEK);
  const nl = seek.indexOf('\n');
  const space = seek.indexOf(' ');
  if (nl !== -1) cut = cut.slice(nl + 1);
  else if (space !== -1) cut = cut.slice(space + 1);
  return quoted(`… (earlier output cut)\n${cut.trimStart()}`);
}

/**
 * The run's todo list as a checklist (hook nudges spec §3.6): `cancelled`
 * items neither drawn nor counted; at most `PROGRESS_TODO_LINES` lines, so past
 * 8 items, 7 of them and `+N more`, the 7 every `in_progress` item first, then
 * the others in list order, drawn in the list's own order. Each item's text as
 * a tool's title: stripped, masked, a secret's trailing prefix withheld, cut
 * to 80 characters, then escaped.
 */
export function progressTodos(todos: RunRow['todos']): string[] {
  const items = (todos ?? []).map((item, at) => ({ ...item, at })).filter((item) => item.status !== 'cancelled');
  let shown = items;
  if (items.length > PROGRESS_TODO_LINES) {
    const busy = items.filter((item) => item.status === 'in_progress');
    const rest = items.filter((item) => item.status !== 'in_progress');
    const chosen = new Set([...busy, ...rest].slice(0, PROGRESS_TODO_LINES - 1).map((item) => item.at));
    shown = items.filter((item) => chosen.has(item.at));
  }
  const lines = shown.map(
    (item) => `${TODO_MARKS[item.status]} ${forDisplay(headChars(withholdSecretPrefix(redactKnownSecrets(stripControl(item.content))), PROGRESS_TITLE_CHARS))}`,
  );
  if (shown.length < items.length) lines.push(`+${items.length - shown.length} more`);
  return lines;
}

/**
 * A board run's progress card (spec §6): its header, then, while the run is
 * open, its tool line, its checklist, the tail of the agent's text, the status
 * lines and the Stop button while undecided; once ended, the final line, the
 * tool line and the checklist, with no text and no button. Every piece is
 * masked before it is cut and escaped after; the loop masks the whole once
 * more before it sends.
 */
export function renderProgressCard(f: ProgressFacts, appId: string): CardView {
  const { task, run } = f;
  const state = progressState(run);
  const role = `${label(run.assignee.name, 80)}${run.kind === 'review' ? ', reviewing' : ''}`;
  const tries = f.tryNumber > f.tryLimit ? `run ${f.tryNumber}` : `run ${f.tryNumber} of ${f.tryLimit}`;
  const attempt = run.attempt === f.tryNumber ? '' : ` (attempt #${run.attempt})`;
  const header = [`⚙️ **${titleText(task.title, f.nameOf)}** ${id(task.taskId)}`];
  const tools = f.tools.length === 0 ? undefined : progressTools(f.tools);
  const todos = progressTodos(run.todos);
  if (state === 'ended') {
    header.push(`${role} · ${tries}${attempt}`);
    const { mark, word } = run.outcome === null ? { mark: '⏸', word: 'ended' } : outcomeWord(run.outcome, f.runEnded);
    const out = [...header, `${mark} ${word}${f.ranMs === undefined || f.ranMs === null ? '' : ` ${ranFor(f.ranMs)}`}`];
    if (f.pressedEnded === true) out.push('This run has ended.');
    if (tools !== undefined) out.push(tools);
    // The last list the run had: after the tool line, or last.
    out.push(...todos);
    return { markdown: out.join('\n'), buttons: [] };
  }
  header.push(`${role} · ${tries}${attempt} · ${runningFor(f.now - run.startedAt)}`);
  const out = [...header, tools ?? (f.started ? '_Working…_' : '_Starting…_'), ...todos];
  const tail = progressTail(f.text);
  if (tail !== '') out.push(tail);
  if (f.approvalWaiting) out.push('_Waiting for an approval: see the card in this chat._');
  if (state === 'reported' || state === 'ending') {
    const { word } = outcomeWord(run.outcome ?? 'completed', f.runEnded);
    out.push(state === 'reported' ? `_Reported ${word}; finishing._` : `_Ending: ${word}._`);
  } else if (state === 'stopping') {
    out.push(`⏸ stopping, asked by ${f.stoppedBy === undefined ? 'someone' : personText(f.stoppedBy, f.nameOf)}`);
  }
  const tried = f.attempt ?? 0;
  const buttons: CardButton[] =
    state === 'undecided'
      ? [
          {
            label: 'Stop',
            style: 'danger',
            value: {
              ...(tried > 0 ? { try: String(tried) } : {}),
              kind: 'kanban',
              act: 'stop',
              task: run.taskId,
              run: run.runId,
              nonce: boardCardNonce(appId, run.taskId, run.runId),
            },
          },
        ]
      : [];
  return { markdown: out.join('\n'), buttons, ...(tried > 0 ? { attempt: tried } : {}) };
}
