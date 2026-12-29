import type { KanbanAnswer, KanbanCommands } from '../../core/router.js';
import { LIST_FILTERS } from '../../kanban/chat-parse.js';
import { fitTable, membersDone, tableCell, workflowName } from '../../kanban/chat-render.js';
import { statsText, type BoardStats } from '../../kanban/stats.js';
import { CHAT_READS, type ChatReadApi } from '../../kanban/chat-read-api.js';
import { truncate } from '../escape.js';
import { record } from './adapter.js';

const READ_HELP = [
  'Kanban is read-only here. Try /kanban stats, /kanban board list, /kanban task list, /kanban task show ID,',
  '/kanban workflow list, /kanban workflow instances or /kanban workflow show ID.',
  'Add --board NAME to choose a board for a query.',
].join(' ');

export function telegramHelp(reads: boolean, cron = false, dispatch = false): string {
  return [
    'Manus Team', 'Send a question here. In groups use /status@BotName, @BotName followed by text, or reply to the bot.',
    '/status for progress and queue position', '/sessions for this chat', '/roles for available roles',
    '/stop to cancel the running turn and /new to start over (operators)',
    ...(reads ? [READ_HELP] : []),
    ...(cron ? ['Owner in private chat only · /cron list, /cron show JOB_ID or /cron status'] : []),
    ...(cron && dispatch ? ['Owner in private chat only · /cron add, run, pause or resume. See /cron help.'] : []),
  ].join('\n');
}

function format(answer: Record<string, unknown>): string {
  if (answer.ok !== true) return String(answer.message ?? 'Board query unavailable.');
  const lines = ['Board ' + String(answer.board)];
  if (record(answer.task)) {
    const t = answer.task;
    lines.push(`${t.task_id} · ${t.status} · ${t.title}`);
    if (t.block_reason) lines.push('Blocked by ' + String(t.block_reason));
    if (record(t.latest_report)) lines.push(String(t.latest_report.summary));
    if (t.body) lines.push(String(t.body));
  }
  if (answer.instance_id) lines.push(`${answer.instance_id} · ${answer.name} · ${answer.status} · ${answer.done}/${answer.total} done`);
  if (answer.preview) lines.push('Preview of ' + String(answer.workflow));
  if (Array.isArray(answer.items)) {
    if (!answer.items.length) lines.push('No matching items.');
    for (const row of answer.items) {
      if (!record(row)) continue;
      const progress = row.instance_id ? `${row.done}/${row.total} done` : undefined;
      const counts = record(row.counts) ? Object.entries(row.counts).map(([k, n]) => k + ' ' + n).join(', ') : undefined;
      lines.push(truncate([row.instance_id ?? row.task_id ?? row.ref, row.status, row.title ?? row.name, progress, counts]
        .filter(Boolean).join(' · '), 115, '…'));
    }
    if (typeof answer.next_offset === 'number') lines.push('Next page with --offset ' + answer.next_offset);
  }
  return lines.join('\n');
}

/** Telegram's pre entity preserves spaces without parsing task text as Markdown. */
function boardReply(verb: string, args: string[], answer: Record<string, unknown>): KanbanAnswer {
  if (answer.ok && verb === 'stats') {
    return { text: statsText(answer as BoardStats, tableCell).join('\n'), preformatted: true };
  }
  if (!answer.ok || !Array.isArray(answer.items) || !answer.items.length ||
      (verb !== 'task list' && verb !== 'workflow instances')) return { text: format(answer) };

  const tasks = verb === 'task list';
  const columns = tasks ? ['task', 'status', 'assignee', 'title'] : ['instance', 'workflow', 'status', 'members'];
  const rows = answer.items.map((item) => {
    if (tasks) {
      const a = item.assignee;
      const assignee = !a ? 'nobody' : a.kind === 'role' ? 'role ' + a.name : a.name;
      return [item.task_id, item.status, tableCell(assignee), tableCell(item.title, 120)];
    }
    const status = item.status === 'blocked' ? `blocked (${item.blocked})` : item.status;
    return [item.instance_id, tableCell(workflowName(item.name)), status, membersDone(item)];
  });
  // A wide page may fit fewer rows than the JSON response. Resume at the
  // first undisplayed row, keeping both the filter and the board.
  const offset = Number(answer.next_offset ?? answer.count) - rows.length;
  const filter = args.find((arg, i) => args[i - 1] !== '--board' && LIST_FILTERS.some((f) => f === arg));
  const scope = [...(filter ? [filter] : []), '--board', answer.board];
  const text = fitTable(columns, rows, (lines, kept) => {
    const next = offset + kept;
    const more = next < Number(answer.count)
      ? ['', ['Next page: /kanban', verb, ...scope, '--offset', next].join(' ')] : [];
    return ['Board ' + String(answer.board), '', ...lines, ...more].join('\n');
  }, tasks ? [] : [3]);
  return { text, preformatted: true };
}

export function telegramBoard(api: ChatReadApi | undefined): KanbanCommands {
  return {
    async run(arg, message, key) {
      if (!api) return { text: 'Telegram board reads are disabled.' };
      const [group, ...rest] = arg.trim().split(/\s+/);
      const verb = group === 'stats' ? group : group + ' ' + rest[0];
      const args = group === 'stats' ? rest : rest.slice(1);
      if (!CHAT_READS.some((v) => v === verb)) return { text: READ_HELP };
      return boardReply(verb, args, api.command(key, message.sender, verb, args));
    },
    threaded() {},
    async card() { return 'Board actions are unavailable here.'; },
  };
}
