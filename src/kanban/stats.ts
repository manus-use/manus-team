import { parseArgs } from 'node:util';
import { instanceNames, memberPhases, taskStatusCounts, unmadeSteps } from '../db/kanban-read.js';
import type { Db } from '../db/open.js';
import { nameProblem } from '../names.js';
import type { DisplayStatus } from './status.js';
import type { Assignee } from './types.js';
import { instanceStatus, type InstanceStatus } from './workflow.js';

type Counts = Record<DisplayStatus, number>;
type WorkflowCounts = Record<InstanceStatus, number>;
type AssigneeRow = { assignee: Assignee | null; counts: Counts };
type WorkflowRow = { name: string | null; counts: WorkflowCounts };

function zeros(): Counts {
  return { todo: 0, ready: 0, running: 0, review: 0, reviewing: 0, blocked: 0, done: 0, archived: 0 };
}

/** Names and counts only. LIMIT -1 means all instances, including those older
 * than the newest 200 returned by workflow instances. */
export function boardStats(db: Db, board: string, workflow?: string) {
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
  const instances = instanceNames(db, board, workflow);
  const phases = memberPhases(db, board, -1, workflow);
  const pending = unmadeSteps(db, board, -1, workflow);
  for (const { id, name } of instances) {
    const row = workflows.get(name) ?? { name, counts: { running: 0, blocked: 0, done: 0, archived: 0 } };
    const { status } = instanceStatus(phases.get(id) ?? [], pending.get(id));
    row.counts[status]++;
    workflows.set(name, row);
  }
  return {
    board, workflow: workflow ?? null, total_tasks, total_instances: instances.length, by_status,
    by_assignee: [...assignees.values()], by_workflow: [...workflows.values()],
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

export function statsText(stats: BoardStats & { next_offset?: number | null }, label = (s: string) => s): string[] {
  const brief = (counts: Record<string, number>) => Object.entries(counts)
    .filter(([, n]) => n > 0).map(([status, n]) => status + '=' + n).join(', ');
  const section = (title: string, rows: [string, string][]) => {
    const width = rows.reduce((max, [key]) => Math.max(max, key.length), 0);
    return ['', title + ':', ...(rows.length ? rows.map(([key, value]) => '  ' + key.padEnd(width) + '  ' + value) : ['  (none)'])];
  };
  const scope = '--board ' + label(stats.board) + (stats.workflow ? ' --workflow ' + label(stats.workflow) : '');
  const lines = [
    'Board: ' + label(stats.board) + (stats.workflow ? ' · Workflow: ' + label(stats.workflow) : ''),
    'Tasks: ' + stats.total_tasks + ' · Workflow instances: ' + stats.total_instances,
    ...section('By status', Object.entries(stats.by_status).map(([key, n]) => [key, String(n)])),
  ];
  if (stats.by_assignee.length || !stats.total_tasks) {
    lines.push(...section('By assignee', stats.by_assignee.map(({ assignee, counts }) =>
      [assignee ? label(assignee.name) : '(unassigned)', brief(counts)])));
  }
  if (stats.by_workflow.length || !stats.total_instances) {
    lines.push(...section('By workflow', stats.by_workflow.map(({ name, counts }) =>
      [name ? label(name) : '(unnamed DAG)', brief(counts)])));
  }
  if (stats.next_offset != null) lines.push('', 'Next page: /kanban stats ' + scope + ' --offset ' + stats.next_offset);
  return lines;
}
