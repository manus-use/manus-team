import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindSession, revokeBindingsAt } from '../src/db/bindings.js';
import { commentsOf, eventsOf, getInstance, getTask, subscriptionsOf } from '../src/db/kanban-read.js';
import { createSession } from '../src/db/sessions.js';
import { createTurn, endTurn, setTurnState } from '../src/db/turns.js';
import { CHAT_DISPATCH, ChatDispatchApi } from '../src/kanban/chat-dispatch.js';
import { ChatReadApi } from '../src/kanban/chat-read-api.js';
import { ChatReadTokens } from '../src/kanban/chat-read-tokens.js';
import { WORKER_LIMITS } from '../src/kanban/limits.js';
import { KanbanService } from '../src/kanban/service.js';
import { SocketHandler } from '../src/kanban/socket.js';
import { clearSecrets } from '../src/secrets.js';
import type { InboundMessage } from '../src/types.js';
import { testDb, type TestDb } from './helpers/db.js';
import { role } from './helpers/dispatch.js';
import { ALICE, NOW, newTask } from './helpers/kanban.js';

const session = 's_dispatch';
const key = { channel: 'lark', appId: 'cli_app', conversationId: 'oc_group', threadId: 'thread' };
const sender = { openId: 'ou_op', unionId: 'on_op', displayName: 'Operator' };
const message: InboundMessage = { ...key, sender, chatId: key.conversationId, chatType: 'group', rootId: 'root',
  messageId: 'm1', senderIsBot: false, text: 'do it', mentionedBot: true, mentionAll: false, attachments: [], createTime: NOW };
const origin = { kind: 'chat', ...key, rootId: 'root', chatType: 'group',
  dispatch: { role: 'lead', sessionId: session, turnId: 't_1' } };
const make = ['Draft', '--assignee', 'worker'];
let t: TestDb;
let service: KanbanService;
let tokens: ChatReadTokens;
let api: ChatDispatchApi;
let token: string;
let retire: () => void;
let operate: boolean;
let passes: number;
const lead = role('lead', { kanbanPermission: 'dispatch' });
const roles = new Map([lead, role('worker'), role('reviewer')].map((r) => [r.name, r]));

function send(verb: string, ...args: string[]) {
  return api.handle({ chat_dispatch: verb, token, args: ['--turn', 't_1', ...args] });
}
function start(turnId: string, turnKey: string) {
  createTurn(t.db, { sessionId: session, turnId, generation: 0, idempotencyKey: turnKey }, NOW);
  setTurnState(t.db, session, turnId, 'running');
  return tokens.begin(session, turnKey, key, sender, api.offer(session, key, message));
}
function total() {
  return t.db.prepare('SELECT total_changes()').pluck().get();
}

beforeEach(() => {
  t = testDb();
  const db = t.db;
  const dir = join(t.dir, 'workflows');
  mkdirSync(dir);
  const yaml = 'params: { topic: { required: true } }\nsteps:\n  draft: { title: "Write about {{topic}}", assignee: worker }\n';
  writeFileSync(join(dir, 'open.yaml'), yaml);
  writeFileSync(join(dir, 'pinned.yaml'), 'board: other\n' + yaml);
  roles.set('lead', lead);
  service = new KanbanService({ db, roles, workflowsDir: dir, workspaces: new Set(['default']), supervisedRoles: true });
  expect(service.createBoard('other', ALICE)).toMatchObject({ ok: true });
  createSession(db, { id: session, agentId: 'lead', workspaceId: 'default', ownerPrincipal: ALICE }, NOW);
  bindSession(db, key, session, NOW);
  tokens = new ChatReadTokens({ db });
  token = tokens.envFor(session, key)?.['MT_KANBAN_CHAT_TOKEN'] ?? '';
  operate = true;
  passes = 0;
  api = new ChatDispatchApi({ db, roles, service, tokens, canOperate: (p) => operate && p.openId === sender.openId,
    changed: () => { passes++; } });
  retire = start('t_1', 'msg1');
});
afterEach(() => { t.close(); clearSecrets(); vi.restoreAllMocks(); });

describe('a role and a person must both authorize dispatch', () => {
  it('checks the session role, sender and union ID at admission and execution, including on retry', () => {
    expect(api.offer(session, key, { ...message, senderIsBot: true })).toBeUndefined();
    expect(api.offer(session, key, { ...message, text: '   ' })).toBeUndefined();
    expect(api.offer(session, key, { ...message, sender: { ...sender, unionId: null } })).toBeUndefined();
    expect(api.offer(session, key, { ...message, sender: { ...sender, openId: 'ou_talk' } })).toBeUndefined();
    expect(send('task new', ...make)).toMatchObject({ ok: true });
    const before = total();
    operate = false;
    expect(api.offer(session, key, message)).toBeUndefined();
    expect(send('task new', ...make)).toMatchObject({ code: 'unauthorized' });
    operate = true;
    for (const no of [role('lead'), role('lead', { kanbanPermission: 'read' })]) {
      roles.set('lead', no);
      expect(api.offer(session, key, message)).toBeUndefined();
      expect(send('task new', ...make, '--key', 'second')).toMatchObject({ code: 'unauthorized' });
    }
    expect(total()).toBe(before);
  });

  it('rechecks the caller under the same write lock as the mutation', () => {
    const order: string[] = [];
    const create = service.create.bind(service);
    vi.spyOn(service, 'create').mockImplementation((request) => {
      if (t.db.inTransaction) order.push('create');
      return create(request);
    });
    api = new ChatDispatchApi({ db: t.db, roles, service, tokens,
      canOperate: () => { if (t.db.inTransaction) order.push('authorize'); return true; },
      changed: () => { if (!t.db.inTransaction) order.push('dispatch'); } });
    expect(send('task new', ...make)).toMatchObject({ ok: true });
    expect(order).toEqual(['authorize', 'create', 'dispatch']);
  });

  it('never upgrades a read-only turn after a grant, never gives dispatch to an unrelated role', () => {
    operate = false;
    tokens.begin(session, 'msg1', key, sender, api.offer(session, key, message));
    operate = true;
    expect(send('task new', ...make)).toMatchObject({ code: 'unauthorized' });
    roles.set('lead', role('lead'));
    expect(api.offer(session, key, message)).toBeUndefined();
  });

  it('refuses a stale command in the next operator turn, missing grants, revoked bindings and rotated tokens', () => {
    retire();
    expect(send('task new', ...make)).toMatchObject({ code: 'unauthorized' });
    endTurn(t.db, session, 't_1', 'completed', NOW + 1);
    start('t_2', 'msg2');
    const fresh = () => api.handle({ chat_dispatch: 'task new', token, args: [...make, '--turn=t_2'] });
    expect(send('task new', ...make)).toMatchObject({ code: 'unauthorized' });
    expect(fresh()).toMatchObject({ ok: true });
    const next = tokens.envFor(session, key)?.['MT_KANBAN_CHAT_TOKEN'] ?? '';
    expect(fresh()).toMatchObject({ code: 'unauthorized' });
    token = next;
    expect(fresh()).toMatchObject({ code: 'unauthorized' });
    tokens.begin(session, 'msg2', key, sender, api.offer(session, key, message));
    revokeBindingsAt(t.db, key, NOW + 2);
    expect(fresh()).toMatchObject({ code: 'unauthorized' });
    expect(passes).toBe(1);
  });

  it('rejects mixed envelopes, duplicate flags, unknown verbs, files, human assignees and authority overrides', async () => {
    const handler = new SocketHandler({ chatDispatch: (req) => api.handle(req), nudged: () => { throw Error('unexpected'); } });
    const before = total();
    for (const extra of [{ chat_read: 'task list' }, { nudge: true }, { run: 'r' }, { wake: 'show' }, { sender }, { role: 'lead' }, { cron: 'add' }]) {
      expect(await handler.handle({ chat_dispatch: 'task new', token, args: [...make, '--turn', 't_1'], ...extra })).toMatchObject({ code: 'bad_request' });
    }
    for (const bad of [['--turn=t_1'], ['--assignee', 'reviewer'], ['--body-file', '/tmp/file'], ['--chat', 'oc_other'],
      ['--workspace', 'default'], ['--reviewer', ALICE], ['--wake-role', 'worker'], ['--key', 'a:b'], ['--board', 'all']]) {
      expect(send('task new', ...make, ...bad), bad.join(' ')).toMatchObject({ code: 'bad_request' });
    }
    expect(send('task new', 'x', '--assignee', ALICE)).toMatchObject({ code: 'bad_request' });
    expect(send('task new', 'x')).toMatchObject({ code: 'bad_request' });
    expect(send('task comment', 'k_1', 'answer', '--wake')).toMatchObject({ code: 'bad_request' });
    expect(send('workflow start', 'open', '--param', 'bad')).toMatchObject({ code: 'bad_request' });
    for (const verb of ['task assign', 'task unblock', 'board use', 'task stop', 'gate add', 'workflow apply', 'task wake', 'task archive']) {
      expect(send(verb, 'x')).toMatchObject({ code: 'bad_request' });
    }
    expect(total()).toBe(before);
  });
});

describe('delegation through KanbanService', () => {
  it('executes each dispatch example from the mt-kanban skill', () => {
    const skill = readFileSync(new URL('../skills/mt-kanban/SKILL.md', import.meta.url), 'utf8');
    const commands = skill.split('```sh\n')[1]?.split('\n```')[0]?.split('\n') ?? [];
    const taskId = newTask(t.db).taskId;
    const verbs = commands.map((line) => {
      const [mt, kanban, group, sub, ...args] = line.replace('k_1', taskId).replace('--turn T', '--turn t_1').split(' ');
      expect([mt, kanban]).toEqual(['mt', 'kanban']);
      const verb = group + ' ' + sub;
      expect(api.handle({ chat_dispatch: verb, token, args }), line).toMatchObject({ ok: true, board: 'default' });
      return verb;
    });
    expect(verbs).toEqual(CHAT_DISPATCH);
  });

  it('creates as the sender, follows the thread, records the role and makes retries idempotent', () => {
    const args = [...make, '--reviewer', 'reviewer', '--body', 'The brief', '--outcome', 'Notes', '--verify', 'Check', '--wake'];
    const made = send('task new', ...args);
    expect(made).toMatchObject({ ok: true, board: 'default', existing: false });
    const id = String(made['task_id']);
    expect(getTask(t.db, id)).toMatchObject({ createdBy: 'lark:on_op', createdVia: origin, assignee: { name: 'worker' },
      reviewer: { name: 'reviewer' }, contract: { outcome: 'Notes', verification: 'Check' }, body: 'The brief', wakeBy: 'lark:on_op' });
    expect(subscriptionsOf(t.db, id)).toMatchObject([{ threadId: 'thread', rootMessageId: 'root', chatType: 'group' }]);
    const before = total();
    expect(send('task new', ...args, '--json')).toMatchObject({ task_id: id, existing: true });
    expect(send('task new', ...make)).toMatchObject({ code: 'key_conflict' });
    expect(total()).toBe(before);
    expect(send('task new', ...make, '--parent', id, '--key', 'next')).toMatchObject({ ok: true, existing: false });
    expect(t.db.prepare("select idempotency_key from kanban_tasks where idempotency_key like '%next%'").all()).toEqual([]);
    expect(passes).toBe(2);
  });

  it('enforces the same one-line title and UTF-8 byte limits as the board before writing', () => {
    const id = newTask(t.db).taskId;
    const before = total();
    expect(send('task new', 'two\nlines', '--assignee', 'worker')).toMatchObject({ code: 'bad_request' });
    expect(send('task new', 'é'.repeat(WORKER_LIMITS.title), '--assignee', 'worker')).toMatchObject({ code: 'too_large' });
    expect(send('task new', ...make, '--body', 'x'.repeat(WORKER_LIMITS.body + 1))).toMatchObject({ code: 'too_large' });
    expect(send('task new', ...make, '--verify', 'x'.repeat(WORKER_LIMITS.contractField + 1))).toMatchObject({ code: 'too_large' });
    const parents = Array.from({ length: WORKER_LIMITS.parents + 1 }, () => ['--parent', id]).flat();
    expect(send('task new', ...make, ...parents)).toMatchObject({ code: 'too_large' });
    expect(send('task comment', id, 'x'.repeat(WORKER_LIMITS.comment + 1))).toMatchObject({ code: 'too_large' });
    expect(total()).toBe(before);
    expect(passes).toBe(0);
  });

  it('comments once with the human author and a machine audit trail', () => {
    const task = newTask(t.db);
    const args = [task.taskId, 'Please', 'review'];
    const out = send('task comment', ...args);
    expect(out).toMatchObject({ ok: true, task_id: task.taskId });
    expect(send('task comment', ...args)).toMatchObject({ ...out, existing: true });
    expect(commentsOf(t.db, task.taskId, { steering: true })).toMatchObject([{ body: 'Please review', author: 'lark:on_op' }]);
    expect(eventsOf(t.db, task.taskId).at(-1)).toMatchObject({ kind: 'commented', payload: { via: origin } });
    expect(passes).toBe(1);
  });

  it('refuses wrong-board comments, parents and selections and notices a mid-turn move', () => {
    const other = newTask(t.db, { board: 'other' });
    expect(send('task new', ...make, '--board', 'other')).toMatchObject({ code: 'other_board' });
    expect(send('task comment', other.taskId, 'stop')).toMatchObject({ ok: false });
    expect(send('task new', ...make, '--parent', other.taskId)).toMatchObject({ ok: false });
    expect(send('task new', 'Draft', '--assignee', 'unknown')).toMatchObject({ ok: false });
    expect(service.useBoard(key, 'other', ALICE).ok).toBe(true);
    expect(send('task new', ...make)).toMatchObject({ code: 'board_changed' });
    expect(service.list('default')).toHaveLength(0);
    expect(passes).toBe(0);
  });

  it('binds the current sender in preview and start, refuses agent overrides and hides the ID on readback', () => {
    const path = join(t.dir, 'workflows', 'brief.yaml');
    writeFileSync(path, [
      'board: other',
      'params: { recipient: { source: sender_union_id, required: true }, topic: { required: true } }',
      'steps:',
      '  share: { title: "Brief for {{topic}}", body: "Share with {{recipient}}", assignee: worker }',
    ].join('\n'));
    const reads = new ChatReadApi({ db: t.db, service, tokens, canTalk: () => true, nameOf: () => undefined });
    const read = (verb: string, ...args: string[]) => reads.handle({ chat_read: verb, token, args });
    const args = ['brief', '--param', 'topic=Events', '--board', 'other'];
    const before = total();
    expect(read('workflow list', '--board', 'other')).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ name: 'brief', params: [
        { name: 'recipient', source: 'sender_union_id', required: false, list: false },
        { name: 'topic', required: true, list: false },
      ] }),
    ]) });
    const preview = read('workflow preview', ...args);
    expect(preview).toMatchObject({ ok: true, items: [{ title: 'Brief for Events' }] });
    expect(JSON.stringify(preview)).not.toContain('on_op');
    for (const supplied of ['on_alice', 'on_op', '']) {
      expect(read('workflow preview', ...args, '--param', 'recipient=' + supplied)).toMatchObject({ code: 'sender_managed' });
      expect(send('workflow start', ...args, '--param', 'recipient=' + supplied)).toMatchObject({ code: 'sender_managed' });
    }
    expect(total()).toBe(before);
    const made = send('workflow start', ...args);
    expect(made).toMatchObject({ ok: true, board: 'other' });
    expect(send('workflow start', ...args)).toMatchObject({ ...made, existing: true });
    expect(getInstance(t.db, String(made['instance_id']))).toMatchObject({
      createdBy: 'lark:on_op', dag: { params: { topic: 'Events', recipient: 'on_op' } },
    });
    const task = service.list('other')[0]!.task;
    expect(task.body).toBe('Share with on_op');
    writeFileSync(path, 'steps: { changed: { title: Changed } }');
    expect(read('task show', task.taskId)).toMatchObject({ task: { body: 'Share with [Lark sender]' } });
    expect(JSON.stringify([made, read('workflow show', String(made['instance_id'])), read('task show', task.taskId)])).not.toContain('on_op');
    expect(passes).toBe(1);
  });

  it('requires a real Lark sender and never accepts an identity from terminal or worker input', () => {
    writeFileSync(join(t.dir, 'workflows', 'share.yaml'),
      'params: { recipient: { source: sender_union_id } }\nsteps: { share: { title: Share, body: "{{recipient}}", assignee: worker } }');
    const read = new ChatReadApi({ db: t.db, service, tokens, canTalk: () => true, nameOf: () => undefined });
    tokens.begin(session, 'msg1', key, { ...sender, unionId: null });
    expect(read.handle({ chat_read: 'workflow preview', token, args: ['share'] })).toMatchObject({ code: 'sender_required' });
    const before = total();
    for (const createdVia of [{ kind: 'operator' }, { kind: 'chat', ...key, channel: 'other' }] as const) {
      const req = { workflow: 'share', createdVia, createdBy: 'lark:on_op', params: { from: 'json' as const, params: { recipient: 'on_op' } } };
      expect(service.startWorkflow(req)).toMatchObject({ code: 'sender_required' });
    }
    expect(total()).toBe(before);
  });

  it('checks the workflow destination and returns one instance for repeated starts', () => {
    const args = ['--param', 'topic=brief'];
    expect(send('workflow start', 'open', '--board', 'other', ...args)).toMatchObject({ code: 'other_board' });
    expect(send('workflow start', 'pinned', ...args)).toMatchObject({ code: 'other_board' });
    const run = () => send('workflow start', 'pinned', '--board', 'other', ...args, '--wake');
    const out = run();
    expect(out).toMatchObject({ ok: true, board: 'other', existing: false });
    expect(run()).toMatchObject({ ...out, existing: true });
    expect(getInstance(t.db, String(out['instance_id']))).toMatchObject({ createdBy: 'lark:on_op', createdVia: origin });
    expect(service.list('other')).toMatchObject([{ task: { wakeBy: 'lark:on_op', createdVia: origin } }]);
    expect(service.chatBoard(key).name).toBe('default');
    expect(passes).toBe(1);
  });

  it('rolls back even a successful expansion if the file changes destination between reads', () => {
    vi.spyOn(service, 'workflowBoard').mockReturnValue({ file: 'read', board: undefined });
    expect(send('workflow start', 'pinned', '--param', 'topic=brief')).toMatchObject({ code: 'other_board' });
    expect(service.list('other')).toHaveLength(0);
    expect(service.instances('other', true).total).toBe(0);
    expect(passes).toBe(0);
  });
});
