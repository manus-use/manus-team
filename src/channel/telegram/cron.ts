import { isoWithOffset } from '../../cron/schedule.js';
import type { CronService } from '../../cron/service.js';
import type { CronStatus } from '../../db/cron.js';
import type { BindingKey, InboundMessage } from '../../types.js';
import { forPlainText } from '../escape.js';

const PAGE = 10;
const HELP = 'Cron is read-only here. Use /cron list, /cron status or /cron show JOB_ID.';
const DENIED = { ok: false, code: 'unauthorized', message: 'Cron status is available only in the owner’s private chat.' } as const;
const INVALID = { ok: false, code: 'invalid', message: HELP } as const;

function status(job: CronStatus) {
  const time = (at: number | null) => at === null ? null : isoWithOffset(job.tz, at);
  return {
    job_id: job.job_id, state: job.state, schedule: forPlainText(job.schedule), tz: forPlainText(job.tz),
    next_run_at: time(job.next_run_at), running: job.started_at !== null, started_at: time(job.started_at),
    run_requested_at: time(job.run_requested_at), latest_outcome: job.latest_outcome,
    latest_ended_at: time(job.latest_ended_at),
  };
}

/** One projection for /cron and the agent socket. No caller-supplied scope. */
export class TelegramCron {
  constructor(
    private readonly service: Pick<CronService, 'statusPage'>,
    private readonly appId: string,
    private readonly owner: string,
  ) {}

  allows(key: BindingKey): boolean {
    return key.channel === 'telegram' && key.appId === this.appId && key.conversationId === this.owner;
  }

  query(key: BindingKey, command: string, input: Record<string, unknown>) {
    if (!this.allows(key)) return DENIED;
    if (!['list', 'status', 'show'].includes(command)) return INVALID;
    const id = input.job_id;
    if (Object.keys(input).some((k) => k !== 'job_id' && k !== 'offset') ||
        (command === 'list' && id !== undefined) || (command === 'show' && id === undefined) ||
        (id !== undefined && (typeof id !== 'string' || !/^c_[a-z0-9]+$/.test(id) || input.offset !== undefined))) return INVALID;
    const offset = input.offset === undefined ? 0 : input.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return INVALID;
    const jobs = this.service.statusPage(id, offset, PAGE + 1);
    if (id !== undefined && !jobs.length) {
      return { ok: false, code: 'not_found', message: 'No such job is visible here.' } as const;
    }
    return {
      ok: true, scope: 'gateway', jobs: jobs.slice(0, PAGE).map(status),
      next_offset: jobs.length > PAGE ? offset + PAGE : null,
    } as const;
  }

  async run(arg: string, message: InboundMessage, key: BindingKey): Promise<string> {
    if (message.chatType !== 'p2p' || message.chatId !== this.owner ||
        message.sender.openId !== 'telegram:' + this.owner || !this.allows(key)) return DENIED.message;
    const [verb = '', value, extra] = arg.trim().split(/\s+/);
    const command = verb.toLowerCase();
    if (extra !== undefined || command === '' || command === 'help') return HELP;
    const answer = this.query(key, command, value === undefined ? {} :
      command === 'list' && /^\d+$/.test(value) ? { offset: Number(value) } : { job_id: value });
    if (!answer.ok) return answer.message;
    const lines = ['Gateway cron jobs'];
    if (!answer.jobs.length) lines.push('No visible jobs on this page.');
    for (const job of answer.jobs) {
      const activity = job.running ? 'running since ' + job.started_at : job.run_requested_at ? 'run requested' : 'idle';
      lines.push(`${job.job_id} · ${job.state} · ${activity}\n${job.schedule} (${job.tz}) · next ${job.next_run_at ?? 'none'}`);
      if (job.latest_outcome) lines.push(`Latest outcome · ${job.latest_outcome} at ${job.latest_ended_at}`);
    }
    if (answer.next_offset !== null) lines.push('Next page with /cron list ' + answer.next_offset);
    return lines.join('\n');
  }
}
