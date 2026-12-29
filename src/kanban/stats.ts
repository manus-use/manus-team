import { parseArgs } from 'node:util';
import { instanceNames, memberPhases, taskStatusCounts, unmadeSteps } from '../db/kanban-read.js';
import type { Db } from '../db/open.js';
import { nameProblem } from '../names.js';
import { table } from '../table.js';
import type { DisplayStatus } from './status.js';
import type { Assignee } from './types.js';
import { instanceStatus, type InstanceStatus } from './workflow.js';

type Counts = Record<DisplayStatus, number>;
type WorkflowCounts = Record<InstanceStatus, number>;
type AssigneeRow = { assignee: Assignee | null; counts: Counts };
type WorkflowRow = { name: string | null; counts: WorkflowCounts };
type RequesterRow = { requester: string; counts: WorkflowCounts & { starts: number } };

/** Only a chat start belongs to a person. A dispatched chat start records the
 * sender as creator. Do not publish operator logins, run IDs or wake IDs. */
function requesterKey(via: string, creator: string | null): string {
  if (via === 'operator') return '(operator)';
  if (via === 'run' || via === 'wake') return '(automation)';
  if (via === 'chat' && creator?.startsWith('lark:')) return creator;
  return '(unknown)';
}

function zeros(): Counts {
  return { todo: 0, ready: 0, running: 0, review: 0, reviewing: 0, blocked: 0, done: 0, archived: 0 };
}

/** Names and counts only. LIMIT -1 means all instances, including those older
 * than the newest 200 returned by workflow instances. */
export function boardStats(db: Db, board: string, workflow?: string, requesters = false) {
  const by_status = zeros();
  const assignees = new Map<string | null, AssigneeRow>();
  let total_tasks = 0;
  for (const { assignee, status, n } of taskStatusCounts(db, board, workflow)) {
    const key = assignee?.name ?? null; // Human principals have a prefix that cannot appear in a role name.
    const row = assignees.get(key) ?? { assignee, counts: zeros() };
    row.counts[status] += n;
    assignees.set(key, row);
    by_status[status] += n;
    total_tasks += n;
  }

  const workflows = new Map<string | null, WorkflowRow>();
  const starts = new Map<string, RequesterRow>();
  const instances = instanceNames(db, board, workflow, requesters);
  const phases = memberPhases(db, board, -1, workflow);
  const pending = unmadeSteps(db, board, -1, workflow);
  for (const { id, name, via, creator } of instances) {
    const row = workflows.get(name) ?? { name, counts: { running: 0, blocked: 0, done: 0, archived: 0 } };
    const { status } = instanceStatus(phases.get(id) ?? [], pending.get(id));
    row.counts[status]++;
    workflows.set(name, row);
    if (via !== null) {
      const requester = requesterKey(via, creator);
      const group = starts.get(requester) ?? {
        requester, counts: { starts: 0, running: 0, blocked: 0, done: 0, archived: 0 },
      };
      group.counts.starts++;
      group.counts[status]++;
      starts.set(requester, group);
    }
  }
  return {
    board, workflow: workflow ?? null, total_tasks, total_instances: instances.length, by_status,
    by_assignee: [...assignees.values()], by_workflow: [...workflows.values()],
    ...(requesters && { by_requester: [...starts.values()].sort((a, b) =>
      b.counts.starts - a.counts.starts || a.requester.localeCompare(b.requester)) }),
  };
}

export type BoardStats = ReturnType<typeof boardStats>;

/** Flags are identical on every surface except for JSON output and chat paging. */
export function parseStats(args: readonly string[], mode: 'operator' | 'chat' | 'agent') {
  try {
    const { values, positionals } = parseArgs({
      args: [...args], strict: true, allowPositionals: false,
      options: {
        board: { type: 'string', multiple: true }, workflow: { type: 'string', multiple: true },
        offset: { type: 'string', multiple: true }, json: { type: 'boolean' },
      },
    });
    if (positionals.length || (mode === 'operator' && values.offset) || (mode === 'chat' && values.json)) return;
    const [board, extraBoard] = values.board ?? [];
    const [workflow, extraWorkflow] = values.workflow ?? [];
    const [offset = '0', extraOffset] = values.offset ?? [];
    if (extraBoard !== undefined || extraWorkflow !== undefined || extraOffset !== undefined ||
        (board !== undefined && nameProblem('board', board)) ||
        (workflow !== undefined && nameProblem('workflow', workflow)) ||
        !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) return;
    return { board, workflow, offset: Number(offset), json: values.json === true };
  } catch {
    return;
  }
}

const formatCount = new Intl.NumberFormat('en-US').format;

function breakdown(head: string[], rows: { labels: string[]; counts: Record<string, number> }[]): string[] {
  if (!rows.length) return ['  (none)'];
  const columns = Object.keys(rows[0]!.counts).filter((key) => rows.some(({ counts }) => counts[key]! > 0));
  const headings = columns.map((key) => key[0]!.toUpperCase() + key.slice(1));
  return table([
    [...head, ...headings],
    ...rows.map(({ labels, counts }) => [...labels, ...columns.map((key) => formatCount(counts[key]!))]),
  ], { rule: true, right: columns.map((_, i) => i + head.length) }).map((row) => '  ' + row);
}

/** Human output only. Counts in the read API and --json remain numbers. */
export function statsText(stats: BoardStats & { next_offset?: number | null }, label = (s: string) => s): string[] {
  const lines = [
    'Board: ' + label(stats.board) + (stats.workflow ? ' · Workflow: ' + label(stats.workflow) : ''),
    '',
    'Tasks: ' + formatCount(stats.total_tasks),
    'Workflow instances: ' + formatCount(stats.total_instances),
    '',
    'By status:',
    ...table(Object.entries(stats.by_status).map(([key, n]) => [key, formatCount(n)]), { right: [1] }).map((row) => '  ' + row),
  ];
  if (stats.by_assignee.length || !stats.total_tasks) {
    const typed = stats.by_assignee.some(({ assignee }) => assignee?.kind === 'human');
    const rows = stats.by_assignee.map(({ assignee, counts }) => {
      const name = assignee ? label(assignee.name) : '(unassigned)';
      return { labels: typed ? [name, assignee?.kind ?? '-'] : [name], counts };
    });
    lines.push('', 'By assignee:', ...breakdown(typed ? ['Assignee', 'Type'] : ['Assignee'], rows));
  }
  if (stats.by_workflow.length || !stats.total_instances) {
    lines.push('', 'By workflow:', ...breakdown(['Workflow'], stats.by_workflow.map(({ name, counts }) =>
      ({ labels: [name ? label(name) : '(unnamed DAG)'], counts }))));
  }
  if (stats.by_requester?.length) {
    lines.push('', 'By requester:', ...breakdown(['Requester'], stats.by_requester.map(({ requester, counts }) =>
      ({ labels: [label(requester)], counts }))));
  }
  if (stats.next_offset != null) {
    const scope = '--board ' + label(stats.board) + (stats.workflow ? ' --workflow ' + label(stats.workflow) : '');
    lines.push('', 'Next page: /kanban stats ' + scope + ' --offset ' + stats.next_offset);
  }
  return lines;
}
