import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGateway, loadStartup, type Gateway } from '../src/index.js';
import { LarkAdapter } from '../src/channel/lark/adapter.js';
import { LarkInbound } from '../src/channel/lark/inbound.js';
import { resolveBinding } from '../src/db/bindings.js';
import { addJob, firesOf, getJob, listJobs } from '../src/db/cron.js';
import { getApproval } from '../src/db/approvals.js';
import { clearSecrets, redactKnownSecrets } from '../src/secrets.js';
import { newTask } from './helpers/kanban.js';

const token = '12345:TelegramTokenForLocalTestingOnly';
const bot = { id: 12345, is_bot: true, username: 'ManusTestBot' };
const human = (id = 7) => ({ id, is_bot: false, first_name: 'Me' });
const key = { appId: 'telegram:12345', channel: 'telegram', conversationId: '7', threadId: '' };
const chat = { id: 7, type: 'private' };
const group = { id: -123, type: 'supergroup' };

function msg(number: number, text: string, extra: object = {}) {
  return { message: { message_id: number, from: human(), chat, text, date: 1800000000, ...extra } };
}

interface Call {
  method: string;
  id: number;
  chat_id?: string;
  message_id?: number;
  message_thread_id?: number;
  offset?: number;
  text?: string;
  entities?: Array<{ type: string; offset: number; length: number }>;
  reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> };
}

let home: string;
let gw: Gateway | undefined;
let calls: Call[];
let push: ((payload: object[]) => void) | undefined;
let seq: number;
const wait = (until: () => boolean) => vi.waitFor(() => expect(until()).toBe(true), { timeout: 7000, interval: 25 });
const heard = (text: string) => calls.some((c) => c.text?.includes(text));
const prompts = () => readFileSync(join(home, 'agent.log'), 'utf8').split('\n').filter((line) => line.includes('session/prompt'));

async function send(...updates: object[]) {
  await wait(() => !!push);
  const deliver = push!;
  push = undefined;
  deliver(updates.map((update) => ({ ...update, update_id: ++seq })));
  await wait(() => !!push);
}

beforeEach(() => {
  clearSecrets();
  home = mkdtempSync(join(tmpdir(), 'mt-tg-'));
  mkdirSync(join(home, 'workspaces/default'), { recursive: true });
  calls = [];
  push = undefined;
  seq = 0;
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    const method = url.split('/').at(-1);
    const params = JSON.parse(String(opts.body));
    const id = calls.length + 100;
    calls.push({ method, ...params, id });
    const result = method === 'getMe' ? bot : method === 'sendMessage' ? { message_id: id } :
      method === 'getUpdates' ? await new Promise<object[]>((resolve, reject) => {
        push = resolve;
        opts.signal?.addEventListener('abort', () => { push = undefined; reject(new Error('aborted')); }, { once: true });
      }) : true;
    return Response.json({ ok: true, result });
  });
});

afterEach(async () => {
  await gw?.stop();
  gw = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

async function start(mode = 'basic', { reads = false, dual = false, kanban = true, cron = true, ownerCron = '' } = {}) {
  if (dual && !vi.isMockFunction(LarkAdapter.prototype.connect)) {
    vi.spyOn(LarkAdapter.prototype, 'connect').mockResolvedValue();
    vi.spyOn(LarkAdapter.prototype, 'disconnect').mockResolvedValue();
    vi.spyOn(LarkInbound.prototype, 'start').mockImplementation(() => undefined);
  }
  const script = fileURLToPath(new URL('./fakes/agent.mjs', import.meta.url));
  if (ownerCron === 'dispatch') {
    const worker = join(home, 'roles/worker');
    mkdirSync(worker, { recursive: true });
    writeFileSync(join(worker, 'config.yaml'), JSON.stringify({
      agent: { driver: 'structured-cli', command: process.execPath, unsupervised: true,
        args: [fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url))] },
    }));
    writeFileSync(join(worker, '.env'), 'FAKE_CLI_MODE=cron\n', { mode: 0o600 });
  }
  const file = {
    workspace: join(home, 'workspaces/default'),
    lark: dual ? { appId: 'cli_testing' } : { enabled: false },
    ...(dual ? { auth: { owner: 'ou_owner' } } : {}),
    telegram: { enabled: true, owner: 7, talk: [8], groups: [-123], kanban: reads ? 'read' : 'off',
      ...(ownerCron && { cron: { permission: ownerCron }, operate: [8] }) },
    kanban: { enabled: kanban }, cron: { enabled: cron },
    agent: { driver: 'acp', command: process.execPath, args: [script] },
  };
  writeFileSync(join(home, 'config.yaml'), JSON.stringify(file));
  writeFileSync(join(home, '.env'), 'MT_TELEGRAM_BOT_TOKEN=' + token + '\n', { mode: 0o600 });
  const { config, team } = loadStartup({
    MT_HOME: home, MT_AGENT_ENV_FAKE_AGENT_MODE: mode, MT_AGENT_ENV_FAKE_AGENT_LOG: join(home, 'agent.log'),
    ...(dual ? { LARK_APP_SECRET: 'local-test-secret' } : {}),
  });
  expect(redactKnownSecrets(token)).not.toContain(token);
  gw = await createGateway(config, team);
  await gw.start();
  return gw;
}

describe('Telegram through the gateway', () => {
  it('starts with just a bot and no Lark, board or scheduler', async () => {
    await start('basic', { kanban: false, cron: false });
    await send(msg(1, '/start'), msg(2, '/status'));
    expect(heard('Manus Team')).toBe(true);
    expect(heard('No session here yet.')).toBe(true);
  });

  it('routes private prompts once, edits the reply, and keeps the binding and claim on restart', async () => {
    const first = await start();
    await send(msg(1, 'first'), msg(1, 'first'));
    await wait(() => heard('world (first)'));
    const session = resolveBinding(first.db, key)!;
    expect(session).toBeDefined();
    expect(prompts()).toHaveLength(1);
    expect(calls.at(-1)?.method).toBe('editMessageText');
    expect(calls.find((c) => c.offset === 3)).toBeDefined();
    await first.stop();
    calls = [];
    const second = await start();
    await send(msg(1, 'first'), msg(2, '/status'));
    expect(resolveBinding(second.db, key)?.sessionId).toBe(session.sessionId);
    expect(heard(session.sessionId)).toBe(true);
    expect(prompts()).toHaveLength(1);
  }, 15000);

  it('isolates unlisted groups, users, DMs, topic sessions and Lark on one gateway', async () => {
    const connect = vi.spyOn(LarkAdapter.prototype, 'connect').mockResolvedValue();
    vi.spyOn(LarkAdapter.prototype, 'disconnect').mockResolvedValue();
    vi.spyOn(LarkInbound.prototype, 'start').mockImplementation(() => undefined);
    const gateway = await start('basic', { dual: true });
    expect(connect).toHaveBeenCalledOnce();
    await send(msg(1, 'unauthorized', { from: human(9), chat: { id: 9, type: 'private' } }),
      msg(1, '@ManusTestBot ignored', { chat: { ...group, id: -222 } }),
      msg(1, 'silent', { chat: group }), msg(1, '/help@OtherBot', { chat: group }));
    expect(calls.some((c) => c.method === 'sendMessage')).toBe(false);
    const topic = (id: number) => ({ chat: group, is_topic_message: true, message_thread_id: id });
    await send(msg(1, 'DM'), msg(1, '@ManusTestBot Topic', topic(22)), msg(2, '/new@ManusTestBot', topic(23)));
    expect(calls.map((c) => c.text).join(' ')).not.toContain('/attach');
    const bound = (threadId: string) => resolveBinding(gateway.db, { ...key, threadId, conversationId: '-123' })?.sessionId;
    const sessions = [bound('22'), bound('23'), resolveBinding(gateway.db, key)?.sessionId];
    expect(sessions.every(Boolean)).toBe(true);
    expect(new Set(sessions).size).toBe(3);
    expect(resolveBinding(gateway.db, { ...key, appId: 'cli_testing', channel: 'lark' })).toBeUndefined();
    expect(calls.some((c) => c.chat_id === '-123' && c.message_thread_id === 23)).toBe(true);
    await wait(() => heard('world (DM)'));
    await send(msg(3, '/attach ' + bound('22')), msg(4, '/kanban board list'));
    expect(calls.map((c) => c.text).join(' ')).toContain('stay in their original chat');
    expect(heard('reads are disabled')).toBe(true);
  }, 15000);

  it('preserves the operator check, original card and topic, then resolves once and removes buttons', async () => {
    const gateway = await start('permission');
    const topic = { chat: group, is_topic_message: true, message_thread_id: 11 };
    await send(msg(1, '@ManusTestBot Do work', topic));
    await wait(() => calls.some((c) => !!c.reply_markup?.inline_keyboard.length));
    const card = calls.find((c) => c.reply_markup?.inline_keyboard.length)!;
    const data = card.reply_markup!.inline_keyboard[0]![0]!.callback_data;
    const approval = () => getApproval(gateway.db, data.split('.')[0]!)!;
    const press = (user: number, override = {}, payload = data) => ({
      callback_query: { id: String(++seq), from: human(user), data: payload,
        message: { from: bot, message_id: card.id, ...topic, ...override } },
    });
    await send(press(8), press(7, { message_thread_id: 12 }), press(7, { message_id: 999 }),
      press(7, {}, data.replace('.0.', '.99.')), press(7, {}, data.slice(0, -2) + 'zz'));
    expect(approval().state).toBe('pending');
    await send(press(7), press(7));
    expect(approval()).toMatchObject({ state: 'resolved', resolvedBy: 'telegram:7', optionId: 'allow', resolvedVia: 'telegram' });
    expect(calls.filter((c) => c.method === 'answerCallbackQuery')).toHaveLength(7);
    expect(calls.some((c) => c.message_id === card.id && !c.reply_markup?.inline_keyboard.length)).toBe(true);
    await wait(() => heard('picked:allow'));
  }, 15000);

  it('paginates preformatted task lists at whole rows, preserving the board and filter', async () => {
    const gateway = await start('basic', { reads: true });
    const ids = Array.from({ length: 31 }, (_, i) => newTask(gateway.db, {
      title: '任务 👩‍💻 ' + i + ' ' + 'x'.repeat(130), assignee: null,
    }).taskId);
    await send(msg(1, '/kanban task list all --board default'));
    const first = calls.find((c) => c.text?.includes('Next page: /kanban task list'))!;
    expect(first.text!.length).toBeLessThan(3800);
    expect(first.entities).toEqual([{ type: 'pre', offset: 0, length: first.text!.length }]);
    expect(first.text).toMatch(/task +status +assignee +title\n/);
    const next = first.text!.match(/Next page: (\/kanban task list all --board default --offset (\d+))$/)!;
    expect(Number(next[2])).toBeLessThan(30);
    expect(ids.filter((id) => first.text!.includes(id))).toHaveLength(Number(next[2]));
    await send(msg(2, next[1]!));
    const second = calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(second.text).not.toContain('Next page');
    expect(second.entities).toEqual([{ type: 'pre', offset: 0, length: second.text!.length }]);
    for (const id of ids) expect([first, second].filter((c) => c.text!.includes(id))).toHaveLength(1);
  });

  it('allows projected board reads without a write, a Lark identity, or a cron command', async () => {
    const gateway = await start('basic', { reads: true });
    await send(msg(1, '/kanban board list'), msg(2, '/kanban workflow instances'), msg(3, '/kanban task new bad'),
      msg(4, '/cron list'), msg(5, '/auth list'), msg(6, '/kanban stats --board default'),
      msg(7, '/kanban task list blocked --board default'), msg(8, '/kanban stats --board missing'),
      msg(9, '/kanban task list board:default'), msg(10, '/kanban stats board:default'));
    expect(heard('Use --board NAME')).toBe(true);
    expect(heard('By status:')).toBe(true);
    expect(heard('Tasks: 0\nWorkflow instances: 0')).toBe(true);
    const stats = calls.find((c) => c.text?.includes('By status:'))!;
    expect(stats.entities).toEqual([{ type: 'pre', offset: 0, length: stats.text!.length }]);
    expect(stats.text).not.toContain('```');
    expect(calls.find((c) => c.text?.includes('Use --board NAME'))?.entities).toBeUndefined();
    expect(heard('No board has that name')).toBe(true);
    expect(heard('Board ')).toBe(true);
    expect(heard('No matching items.')).toBe(true);
    expect(heard('read-only here')).toBe(true);
    expect(heard('Cron commands are unavailable')).toBe(true);
    expect(heard('tiers cannot')).toBe(true);
    expect(resolveBinding(gateway.db, key)).toBeUndefined();
  });

  it.each([true, false])('scopes the actual agent socket grants with Telegram reads %s', async (enabled) => {
    await start('chat-grants', { reads: enabled, dual: true });
    await send(msg(1, 'read boards'));
    await wait(() => heard('world (read boards)'));
    const log = readFileSync(join(home, 'agent.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(log).toContainEqual({
      method: 'agent-grants', channel: 'telegram', hasBotSecret: false, cron: false, wake: false, read: enabled, dispatch: false,
    });
  }, 15000);

  it('keeps the scheduler off when only the Telegram read setting is enabled', async () => {
    const gateway = await start('basic', { ownerCron: 'read', kanban: false, cron: false });
    await send(msg(1, '/cron status'));
    expect(heard('scheduler is disabled')).toBe(true);
    expect(gateway.cron).toBeUndefined();
  });

  it.each([false, true])('restricts gateway cron status to the owner DM with Kanban %s', async (reads) => {
    const gateway = await start('cron-grants', { ownerCron: 'read', kanban: reads, dual: reads, reads });
    const lark = { channel: 'lark', account: 'cli_private', chat: 'oc_private', thread: '', root: null };
    for (const [i, delivery] of [lark, null].entries()) {
      expect(addJob(gateway.db, {
        jobId: 'c_' + i, name: 'private name', schedule: 'every 1h', tz: 'UTC', role: 'private-role',
        workspace: 'private-ws', prompt: 'private prompt', script: 'private script', delivery,
        nextRunAt: Date.now() + 3_600_000, createdBy: 'lark:on_private', createdVia: {}, idempotencyKey: null,
      }, Date.now() + i).ok).toBe(true);
    }
    const other = { chat: { id: 8, type: 'private' }, from: human(8) };
    await send(msg(1, '/cron list', other), msg(2, '/cron show c_0', other),
      msg(1, '/cron@ManusTestBot status', { chat: group }), msg(2, '/cron@ManusTestBot show c_1', { chat: group }));
    expect(heard('c_0')).toBe(false);
    expect(heard('c_1')).toBe(false);
    expect(heard('owner’s private chat')).toBe(true);
    await send(msg(1, '/cron list'), msg(2, '/cron status c_0'), msg(3, '/cron pause c_0'));
    expect(heard('c_0 · active')).toBe(true);
    expect(heard('c_1 · active')).toBe(true);
    expect(heard('read-only here')).toBe(true);
    expect(resolveBinding(gateway.db, key)).toBeUndefined();
    await send(msg(4, 'check cron'), msg(3, 'other', other), msg(3, '@ManusTestBot group', { chat: group }));
    await wait(() => heard('world (check cron') && heard('world (other)') && heard('world (group)'));
    const log = readFileSync(join(home, 'agent.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const entries = log.filter((e) => e.method === 'cron-reads');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      listing: { ok: true, jobs: [{ job_id: 'c_0' }, { job_id: 'c_1' }] },
      status: { ok: true, jobs: [{ job_id: 'c_0', running: false, schedule: 'every 1h' }] },
      write: { ok: false, code: 'unauthorized' },
    });
    expect(log.filter((e) => e.method === 'agent-grants' && e.cron)).toHaveLength(1);
    expect(entries[0].listing.jobs[0]).toMatchObject({ name: 'private name', role: 'private-role' });
    expect(JSON.stringify(entries)).not.toMatch(/private prompt|private script|oc_private/);
    expect(calls.some((c) => c.chat_id !== '7' && c.text?.includes('private name'))).toBe(false);
    expect(getJob(gateway.db, 'c_0')?.state).toBe('active');
  }, 15000);

  it('dispatches through the actual mt shim, deduplicates a retry and delivers the run only to the owner', async () => {
    const gateway = await start('cron-dispatch', { kanban: false, ownerCron: 'dispatch' });
    await send(msg(1, 'schedule fixture'));
    await vi.waitFor(() => expect(heard('Fired: Check the schedule')).toBe(true), { timeout: 22000 });
    const log = readFileSync(join(home, 'agent.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const [job] = listJobs(gateway.db);
    expect(listJobs(gateway.db)).toHaveLength(1);
    expect(job).toMatchObject({ name: 'Hourly', createdBy: 'telegram:7',
      delivery: { channel: 'telegram', account: key.appId, chat: '7', thread: '' }, state: 'active' });
    expect(log.find((r) => r.method === 'owner-cron')).toMatchObject({
      hint: true, created: { ok: true, job_id: job!.jobId }, retry: { existing: true, job_id: job!.jobId },
      show: { job: { prompt: 'Check the schedule', name: 'Hourly' } }, stale: { ok: false, code: 'unauthorized' },
      pause: { state: 'paused' }, resume: { state: 'active' }, start: { run_requested: true },
    });
    expect(firesOf(gateway.db, job!.jobId)).toMatchObject([{ outcome: 'posted', delivery: 'sent' }]);
    expect(calls.filter((c) => c.text?.includes('Fired: Check the schedule')).map((c) => c.chat_id)).toEqual(['7']);
    await send(msg(2, '/cron show ' + job!.jobId), msg(3, '/cron remove ' + job!.jobId));
    expect(heard('Run history · 1')).toBe(true);
    expect(getJob(gateway.db, job!.jobId)?.state).toBe('active');
  }, 30000);

  it('limits direct dispatch to the private owner even when another user has operate permission', async () => {
    const gateway = await start('basic', { kanban: false, ownerCron: 'dispatch' });
    const add = '/cron add "every 1h" worker Check the queue';
    await send(msg(1, add, { chat: { id: 8, type: 'private' }, from: human(8) }),
      msg(1, '@ManusTestBot ' + add, { chat: group }), msg(1, add + '\nscript: echo no'));
    expect(listJobs(gateway.db)).toHaveLength(0);
    await send(msg(2, add), msg(2, add));
    expect(listJobs(gateway.db)).toHaveLength(1);
    const id = listJobs(gateway.db)[0]!.jobId;
    await send(msg(3, '/cron pause ' + id));
    expect(getJob(gateway.db, id)?.state).toBe('paused');
    await send(msg(4, '/cron resume ' + id));
    expect(getJob(gateway.db, id)?.state).toBe('active');
  });

  it('admits status outside a busy queue and reserves cancellation for operators', async () => {
    await start('hang');
    const g = { chat: group };
    await send(msg(1, '@ManusTestBot wait', g));
    await wait(() => calls.some((c) => c.method === 'sendMessage'));
    await send(msg(2, '@ManusTestBot next', g), msg(3, '/status@ManusTestBot', g),
      msg(4, '/stop@ManusTestBot', { ...g, from: human(8) }));
    expect(heard('Queued:')).toBe(true);
    expect(calls.map((c) => c.text).join(' ')).toContain('operator permission');
    expect(heard('open turn')).toBe(true);
    await wait(() => existsSync(join(home, 'agent.log')) && prompts().length === 1);
    await send(msg(5, '/stop@ManusTestBot', g));
    expect(heard('Cancelling')).toBe(true);
  }, 15000);
});
