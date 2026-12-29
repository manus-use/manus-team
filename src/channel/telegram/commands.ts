import type { KanbanCommands } from '../../core/router.js';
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
  if ('by_status' in answer) return statsText(answer as BoardStats).join('\n');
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

export function telegramBoard(api: ChatReadApi | undefined): KanbanCommands {
  return {
    async run(arg, message, key) {
      if (!api) return { text: 'Telegram board reads are disabled.' };
      const [group, ...rest] = arg.trim().split(/\s+/);
      const verb = group === 'stats' ? group : group + ' ' + rest[0];
      const args = group === 'stats' ? rest : rest.slice(1);
      if (!CHAT_READS.some((v) => v === verb)) return { text: READ_HELP };
      return { text: format(api.command(key, message.sender, verb, args)) };
    },
    threaded() {},
    async card() { return 'Board actions are unavailable here.'; },
  };
}
