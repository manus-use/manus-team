import type { FireRow, JobRow } from '../db/cron.js';
import { redactKnownSecrets } from '../secrets.js';
import { isoWithOffset } from './schedule.js';

/** Shared by operator JSON and authorized owner reads. Only known fields leave the service. */
export function jobJson(job: JobRow) {
  return {
    job_id: job.jobId,
    name: job.name,
    schedule: job.schedule,
    tz: job.tz,
    role: job.role,
    workspace: job.workspace,
    prompt: job.prompt,
    script: job.script === null ? null : redactKnownSecrets(job.script),
    delivery: job.delivery,
    state: job.state,
    next_run_at: job.nextRunAt === null ? null : isoWithOffset(job.tz, job.nextRunAt),
    failures: job.failures,
    created_by: job.createdBy,
  };
}

export function fireJson(job: JobRow, f: FireRow) {
  return {
    fire_id: f.fireId,
    scheduled_at: isoWithOffset(job.tz, f.scheduledAt),
    trigger: f.trigger,
    outcome: f.outcome,
    delivery: f.delivery,
    error: f.error,
    result: f.result,
  };
}
