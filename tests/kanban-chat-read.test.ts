import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { telegramBoard } from '../src/channel/telegram/commands.js';
import { bindSession, revokeBindingsAt } from '../src/db/bindings.js';
import { createSession } from '../src/db/sessions.js';
import { createTurn, endTurn, setTurnState } from '../src/db/turns.js';
import { CHAT_READS, ChatReadApi } from '../src/kanban/chat-read-api.js';
import { ChatReadTokens } from '../src/kanban/chat-read-tokens.js';
import { KanbanService } from '../src/kanban/service.js';
import { SocketHandler } from '../src/kanban/socket.js';
import { WakeTokens } from '../src/kanban/wake-tokens.js';
import { addSecrets, clearSecrets, redactKnownSecrets } from '../src/secrets.js';
import { testDb, type TestDb } from './helpers/db.js';
import { role } from './helpers/dispatch.js';
import { ALICE, NOW, VIA, claimed, newTask } from './helpers/kanban.js';
import { VENDOR_EVAL } from './helpers/workflow.js';

const key = { channel: 'lark', appId: 'cli_app', conversationId: 'oc_chat', threadId: '' };
const sender = { openId: 'ou_reader', unionId: null, displayName: 'Reader' };
const session = 's_reader';
let t: TestDb;
let board: KanbanService;
let tokens: ChatReadTokens;
let api: ChatReadApi;
let token: string;
let retire: () => void;
let allowed: boolean;

function read(verb: string, ...args: string[]) {
  return api.handle({ chat_read: verb, token, args });
}
function changes() {
  return t.db.prepare('select total_changes() as n').get();
}

beforeEach(() => {
  clearSecrets();
  t = testDb();
  const db = t.db;
  const dir = join(t.dir, 'workflows');
  mkdirSync(dir);
  writeFileSync(join(dir, 'vendors.yaml'), VENDOR_EVAL);
  writeFileSync(join(dir, 'pinned.yaml'), 'board: second\n' + VENDOR_EVAL);
  board = new KanbanService({
    db, roles: new Map(['worker', 'reviewer'].map((name) => [name, role(name)])),
    workspaces: new Set(['default']), supervisedRoles: true, workflowsDir: dir,
  });
  expect(board.createBoard('second', ALICE).ok).toBe(true);
  createSession(db, { id: session, agentId: 'default', workspaceId: 'default', ownerPrincipal: ALICE }, NOW);
  bindSession(db, key, session, NOW);
  createTurn(db, { sessionId: session, turnId: 't_1', generation: 0, idempotencyKey: 'turn' }, NOW);
  setTurnState(db, session, 't_1', 'running');
  allowed = true;
  tokens = new ChatReadTokens({ db });
  token = tokens.envFor(session, key)?.['MT_KANBAN_CHAT_TOKEN'] ?? '';
  retire = tokens.begin(session, 'turn', key, sender);
  api = new ChatReadApi({ db, service: board, tokens, canTalk: (p) => allowed && p.openId === sender.openId, nameOf: (id) => id === ALICE ? 'Alice' : undefined });
});
afterEach(() => {
  t.close();
  clearSecrets();
});

function telegram(command: string) {
  const chat = { channel: 'telegram', appId: 'telegram:1', conversationId: '7', threadId: '' };
  return telegramBoard(api).run(command, {
    appId: chat.appId, chatId: chat.conversationId, chatType: 'p2p', threadId: '', sender,
    messageId: '1', senderIsBot: false, text: '', mentionedBot: false, mentionAll: false,
    attachments: [], createTime: NOW,
  }, chat);
}

it('shows Telegram human assignee types only on pages with people and never exposes their IDs', async () => {
  newTask(t.db, { assignee: { kind: 'human', name: ALICE } });
  newTask(t.db, { assignee: { kind: 'human', name: 'lark:on_unknown' } });
  for (let i = 0; i < 12; i++) newTask(t.db, { assignee: { kind: 'role', name: 'role-' + i } });
  const first = await telegram('stats');
  expect(first.preformatted).toBe(true);
  expect(first.text).toMatch(/Assignee +Type +Ready/);
  expect(first.text).toMatch(/Alice +human +1/);
  expect(first.text).toMatch(/person +human +1/);
  expect(first.text).not.toMatch(/on_unknown|on_alice|lark:/);
  expect(first.text).toContain('Next page: /kanban stats --board default --offset 12');
  const next = await telegram('stats --board default --offset 12');
  expect(next.text).toMatch(/Assignee +Ready/);
  expect(next.text).not.toContain('Type');
});

it('pages workflow requesters separately for direct stats and keeps them out of agent JSON', async () => {
  const params = { from: 'json' as const, params: { topic: 'fruit', vendors: ['a'] } };
  if (VIA.kind !== 'chat') throw Error('expected a chat origin');
  for (const [i, createdBy] of [ALICE, ALICE, 'lark:on_hidden'].entries()) {
    const start = board.startWorkflow({
      workflow: 'vendors', params, createdBy,
      createdVia: i === 1 ? { ...VIA, dispatch: { role: 'worker', sessionId: session, turnId: 't_1' } } : VIA,
    });
    if (!start.ok) throw Error(start.message);
  }
  const source = newTask(t.db, { assignee: { kind: 'role', name: 'worker' } });
  const { runId } = claimed(t.db, source.taskId);
  const automated = board.startWorkflow({
    workflow: 'vendors', params, createdBy: `run:${runId}`, createdVia: { kind: 'run', runId },
  });
  if (!automated.ok) throw Error(automated.message);
  const json = read('stats');
  expect(json).toMatchObject({ total_instances: 4, count: 2, next_offset: null });
  expect(json).not.toHaveProperty('by_requester');
  expect(JSON.stringify(json)).not.toMatch(/Alice|on_hidden/);
  expect(JSON.stringify(json)).not.toContain(runId);
  const report = await telegram('stats --board default --workflow vendors');
  expect(report.text).toMatch(/By requester:\n +Requester +Starts +Running/);
  expect(report.text).toMatch(/Alice +2 +2/);
  expect(report.text).toMatch(/person +1 +1/);
  expect(report.text).toMatch(/\(automation\) +1 +1/);
  expect(report.text).not.toMatch(/lark:|on_hidden|s_reader/);
  expect(report.text).not.toContain(runId);
  expect((await telegram('stats --board second')).text).not.toContain('By requester');
  expect((await telegram('stats --workflow other')).text).not.toContain('By requester');
  for (let i = 0; i < 10; i++) newTask(t.db, { assignee: { kind: 'role', name: 'role-' + i } });
  const first = await telegram('stats');
  expect(first.text).not.toContain('By requester');
  expect(first.text).toContain('Next page: /kanban stats --board default --offset 12');
  const second = await telegram('stats --board default --offset 12');
  expect(second.text).toContain('Workflow instances: 4');
  expect(second.text).toContain('By requester:');
  expect(second.text).toMatch(/Alice +2 +2/);
  expect(second.text).not.toMatch(/By workflow:|By assignee:|Next page:/);
});

it('shows Telegram workflow progress in columns using only the chat projection', async () => {
  const start = board.startWorkflow({
    workflow: 'vendors', params: { from: 'json', params: { topic: 'fruit', vendors: ['a'] } },
    createdBy: ALICE, createdVia: VIA,
  });
  if (!start.ok) throw Error(start.message);
  const reply = await telegram('workflow instances all');
  expect(reply.preformatted).toBe(true);
  expect(reply.text).toEqual([
    'Board default', '',
    'instance        workflow  status       members',
    '--------------  --------  -------  -----------',
    `${start.instance.instanceId}  vendors   running  0 of 3 done`,
  ].join('\n'));
});

describe('the running sender', () => {
  it('checks the live sender, active turn and settlement instead of trusting the session owner', () => {
    expect(read('task list')).toMatchObject({ ok: true });
    allowed = false;
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    expect(read('board list')).toMatchObject({ code: 'unauthorized' });
    expect(read('stats')).toMatchObject({ code: 'unauthorized' });
    expect(read('task list', '--board', 'missing')).toMatchObject({ code: 'unauthorized' });
    allowed = true;
    retire();
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    tokens.begin(session, 'queued', key, sender);
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    tokens.begin(session, 'turn', { ...key, threadId: 'other' }, sender);
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    tokens.begin(session, 'turn', key, sender);
    setTurnState(t.db, session, 't_1', 'pending');
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    endTurn(t.db, session, 't_1', 'completed', NOW + 1);
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
  });

  it('isolates actors, token types and bindings, masks the token and gives none to runs and fires', () => {
    for (const channel of ['kanban', 'cron']) expect(tokens.envFor(session, { ...key, channel })).toBeUndefined();
    expect(redactKnownSecrets(token)).not.toContain(token);
    const old = token;
    token = new WakeTokens({ db: t.db }).envFor(session, key)?.['MT_WAKE_TOKEN'] ?? '';
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    const fresh = tokens.envFor(session, key)?.['MT_KANBAN_CHAT_TOKEN'] ?? '';
    token = old;
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    token = fresh;
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    tokens.begin(session, 'turn', key, sender);
    expect(read('task list')).toMatchObject({ ok: true });
    revokeBindingsAt(t.db, key, NOW + 1);
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
  });

  it('does not transfer a typed grant to a wake, or retire a later sender by accident', () => {
    endTurn(t.db, session, 't_1', 'completed', NOW + 1);
    createTurn(t.db, { sessionId: session, turnId: 't_2', generation: 0, idempotencyKey: 'wake' }, NOW + 2);
    setTurnState(t.db, session, 't_2', 'running');
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    endTurn(t.db, session, 't_2', 'completed', NOW + 3);
    createTurn(t.db, { sessionId: session, turnId: 't_3', generation: 0, idempotencyKey: 'next' }, NOW + 4);
    setTurnState(t.db, session, 't_3', 'running');
    tokens.begin(session, 'next', key, { ...sender, openId: 'ou_denied' });
    expect(read('task list')).toMatchObject({ code: 'unauthorized' });
    tokens.begin(session, 'next', key, sender);
    retire();
    expect(read('task list')).toMatchObject({ ok: true });
  });

  it('rejects mixed envelopes, extra authority, writes, malformed queries and board switches', async () => {
    const handler = new SocketHandler({ chatRead: (r) => api.handle(r), nudged: () => { throw Error('unexpected'); } });
    const before = changes();
    for (const extra of [{ cron: 'list' }, { wake: 'show' }, { run: 'run' }, { nudge: true }, { board: 'second' }, { sender }]) {
      expect(await handler.handle({ chat_read: 'task list', token, args: [], ...extra })).toMatchObject({ code: 'bad_request' });
    }
    for (const [verb, ...args] of [['stats', 'board:second'], ['task list', 'board:second'], ['workflow instances', 'board:second'],
      ['stats', '--board', 'second', '--board', 'default'], ['stats', '--workflow', '../x'],
      ['stats', '--offset', '-1'], ['stats', '--turn', 't_1'], ['stats', 'unused'], ['task new'], ['board use', 'second'], ['workflow start'],
      ['board list', 'other'], ['board list', '--board', 'second'], ['task list', '--board', 'all'],
      ['task list', '--board', 'second', '--board', 'default'], ['task list', '--board='], ['workflow list', '--board', '../second'], ['task list', 'bad'],
      ['task show'], ['workflow preview', 'vendors', '--param', 'bad'], ['workflow list', 'junk'], ['workflow show', 'id', '--plan'],
      ['task list', '--offset', '-1'], ['workflow instances', 'bad'], ['task show', 'k_1', '--param', 'x=y']]) {
      expect(read(verb ?? '', ...args)).toMatchObject({ ok: false, code: 'bad_request' });
    }
    expect(changes()).toEqual(before);
  });
});

describe('chat board projections', () => {
  it('accepts every read example in the mt-kanban chat table and covers the entire allowlist', () => {
    const skill = readFileSync(new URL('../skills/mt-kanban/SKILL.md', import.meta.url), 'utf8');
    const chat = skill.split('## In a chat session')[1]?.split('## In a woken turn')[0] ?? '';
    const table = chat.split('\n').filter((line) => line.startsWith('|')).join('\n');
    const taskId = newTask(t.db).taskId;
    writeFileSync(join(t.dir, 'workflows', 'weekly-report.yaml'),
      'params: { key: { required: true } }\nsteps:\n  draft: { title: "Report on {{key}}", assignee: worker }\n');
    const start = board.startWorkflow({
      workflow: 'weekly-report', params: { from: 'json', params: { key: 'value' } }, createdBy: ALICE, createdVia: VIA,
    });
    if (!start.ok) throw Error(start.message);
    const seen = new Set<string>();
    const before = changes();
    for (const match of table.matchAll(/`mt kanban ([^`]+)`/g)) {
      const [group, ...rest] = (match[1] ?? '').split(' ');
      const verb = group === 'stats' ? group : group + ' ' + rest[0];
      const args = group === 'stats' ? rest : rest.slice(1);
      seen.add(verb);
      const id = group === 'task' ? taskId : start.instance.instanceId;
      const filled = args.map((arg) => arg.replace('<id>', id).replace('<name>', 'weekly-report'));
      expect(read(verb, ...filled), match[0]).toMatchObject({ ok: true });
    }
    expect(seen).toEqual(new Set(CHAT_READS));
    expect(changes()).toEqual(before);
  });

  it('keeps exact totals across chat pages and gives display names without identifiers or task text', () => {
    newTask(t.db, { title: 'private title', assignee: { kind: 'human', name: ALICE } });
    for (let i = 0; i < 13; i++) newTask(t.db, { assignee: { kind: 'role', name: 'worker-' + i } });
    const before = changes();
    const answer = read('stats');
    expect(answer).toMatchObject({ total_tasks: 14, count: 14, next_offset: 12, by_status: { ready: 14 } });
    expect(answer.by_assignee).toContainEqual(expect.objectContaining({ assignee: { kind: 'human', name: 'Alice' } }));
    expect(JSON.stringify(answer)).not.toMatch(/private title|on_alice|lark:/);
    const next = read('stats', '--offset', '12');
    expect(next).toMatchObject({ total_tasks: 14, next_offset: null });
    expect(next.by_assignee).toHaveLength(2);
    expect(read('stats', '--board', 'second')).toMatchObject({ total_tasks: 0, board: 'second' });
    expect(read('stats', '--board', 'missing')).toMatchObject({ code: 'unknown_board' });
    expect(changes()).toEqual(before);
  });

  it('lists board names and phase counts, including the current board even if archived', () => {
    newTask(t.db);
    expect(board.createBoard('old', ALICE).ok).toBe(true);
    expect(board.archiveBoard('old', ALICE).ok).toBe(true);
    expect(board.useBoard(key, 'second', ALICE).ok).toBe(true);
    expect(board.archiveBoard('second', ALICE).ok).toBe(true);
    const before = changes();
    const boards = read('board list');
    expect(boards).toMatchObject({ board: 'second', current_board: 'second', count: 2, items: [
      { name: 'default', current: false, archived: false, counts: { open: 1 } },
      { name: 'second', current: true, archived: true },
    ] });
    expect(JSON.stringify(boards)).not.toMatch(/workspace|createdBy|on_alice/);
    expect(read('board list', 'all', '--offset', '1')).toMatchObject({ count: 3, items: [{ name: 'old' }, { name: 'second' }] });
    expect(read('task list', '--board', 'old')).toMatchObject({ board: 'old', count: 0 });
    expect(changes()).toEqual(before);
  });

  it('uses the current board by default and reads another board by name or global ID without a subscription', () => {
    const parent = newTask(t.db);
    const child = newTask(t.db, { parents: [parent.taskId], createdVia: { kind: 'operator' } });
    const local = newTask(t.db, { board: 'second' });
    expect(read('task list', 'all')).toMatchObject({ board: 'default', count: 2 });
    expect(board.useBoard(key, 'second', ALICE).ok).toBe(true);
    const before = changes();
    expect(read('task list', '--board', 'default', 'all')).toMatchObject({ current_board: 'second', board: 'default', count: 2 });
    expect(read('task show', child.taskId)).toMatchObject({
      current_board: 'second', board: 'default', task: { parents: [{ task_id: parent.taskId }] },
    });
    expect(read('task show', child.taskId, '--board=default')).toMatchObject({ ok: true, board: 'default' });
    expect(read('task show', child.taskId, '--board', 'second')).toMatchObject({ code: 'other_board' });
    expect(read('task show', 'k_missing')).toMatchObject({ code: 'not_found' });
    expect(read('task list', '--board', 'missing')).toMatchObject({ code: 'unknown_board' });
    expect(read('task list', 'all')).toMatchObject({ board: 'second', items: [{ task_id: local.taskId }] });
    expect(changes()).toEqual(before);
  });

  it('explains workspace contention without identifying the task or run on another board', () => {
    const busy = newTask(t.db, { board: 'second', workspace: 'default' });
    const run = claimed(t.db, busy.taskId);
    const local = newTask(t.db, { workspace: 'default', assignee: { kind: 'role', name: 'worker' } });
    expect(board.show(local.taskId)).toMatchObject({ view: { waiting: expect.arrayContaining([
      { kind: 'workspace', workspace: 'default', taskId: busy.taskId, runId: run.runId },
    ]) } });
    const answer = read('task show', local.taskId);
    expect(answer).toMatchObject({ task: { waiting: expect.arrayContaining([{ kind: 'workspace' }]) } });
    for (const other of [busy.taskId, run.runId]) expect(JSON.stringify(answer)).not.toContain(other);
  });

  it('pages lists, masks before clipping, and leaves out gates and comments', () => {
    const secret = 'never-include-this-string';
    const task = newTask(t.db, { body: 'x'.repeat(2044) + secret + 'y'.repeat(100), assignee: { kind: 'human', name: ALICE } });
    addSecrets([secret]);
    board.comment(task.taskId, 'private comment', ALICE, { steers: false });
    board.addGate(task.taskId, { command: 'echo private-gate' }, ALICE);
    for (let n = 0; n < 30; n++) newTask(t.db);
    const before = changes();
    expect(read('task list', 'all')).toMatchObject({ count: 31, next_offset: 30 });
    expect(read('task list', '--offset', '30', 'all')).toMatchObject({ next_offset: null, items: [expect.anything()] });
    const answer = read('task show', task.taskId);
    expect(answer).toMatchObject({ task: { assignee: { name: 'Alice' }, body: expect.stringContaining('[truncated]') } });
    expect(JSON.stringify(answer)).not.toMatch(/never|private|lark:on_alice/);
    expect(changes()).toEqual(before);
  });

  it('shows the reason for a block and filters by display status', () => {
    const task = newTask(t.db, { assignee: { kind: 'human', name: ALICE } });
    expect(board.block(task.taskId, { kind: 'person', principal: ALICE }, { kind: 'needs_input', reason: 'Which date?' }).ok).toBe(true);
    expect(read('task list', 'blocked')).toMatchObject({ items: [{ task_id: task.taskId, status: 'blocked' }] });
    expect(read('task show', task.taskId)).toMatchObject({ task: { block_kind: 'needs_input', block_reason: 'Which date?' } });
  });

  it('distinguishes initial work from routed steps and omits raw templates', () => {
    writeFileSync(join(t.dir, 'workflows', 'intake.yaml'), `steps:
  intake:
    title: Collect feedback
    assignee: worker
    outputs: { revise: boolean }
  revise:
    title: Draft the revision
    assignee: worker
    parents: [intake]
    when: [{ step: intake, output: revise, is: true }]
`);
    const before = changes();
    const preview = read('workflow preview', 'intake');
    expect(preview).toMatchObject({
      count: 1, steps: [{ step: 'intake', made: 'start' }, { step: 'revise', made: 'decide' }],
    });
    expect(JSON.stringify(preview)).not.toContain('Draft the revision');
    expect(changes()).toEqual(before);
    const start = board.startWorkflow({ workflow: 'intake', params: { from: 'json', params: {} }, createdBy: ALICE, createdVia: VIA });
    if (!start.ok) throw Error(start.message);
    expect(read('workflow show', start.instance.instanceId)).toMatchObject({
      count: 1, steps: [{ step: 'intake', state: 'running' }, { step: 'revise', state: 'waiting' }],
    });
  });

  it('previews a fan-out without writing or exposing gate commands and reads definitions and instances across boards', () => {
    const args = ['--param', 'topic=fruit', '--param', 'vendors=apple,pear'];
    const before = changes();
    expect(read('workflow list')).toMatchObject({ items: [{ name: 'vendors' }] });
    expect(read('workflow list', '--board', 'second')).toMatchObject({
      current_board: 'default', board: 'second', items: [{ name: 'pinned', pinned_board: 'second' }, { name: 'vendors', pinned_board: null }],
    });
    expect(read('workflow preview', 'unknown')).toMatchObject({ code: 'not_found' });
    expect(read('workflow preview', 'pinned', ...args)).toMatchObject({ code: 'other_board', board: 'second' });
    expect(read('workflow preview', 'pinned', '--board', 'default', ...args)).toMatchObject({ code: 'other_board' });
    for (const workflow of ['vendors', 'pinned']) {
      expect(read('workflow preview', workflow, '--board', 'second', ...args)).toMatchObject({
        current_board: 'default', board: 'second', preview: true, count: 4,
      });
    }
    const probe = read('workflow preview', 'vendors', '--param', 'topic=' + ALICE, '--param', 'vendors=apple');
    expect(probe).toMatchObject({ ok: true });
    expect(JSON.stringify(probe)).not.toMatch(/Alice|on_alice/);
    const preview = read('workflow preview', 'vendors', ...args);
    expect(preview).toMatchObject({ preview: true, count: 4 });
    expect(JSON.stringify(preview)).not.toContain('evaluation.md');
    expect(changes()).toEqual(before);
    const start = board.startWorkflow({ workflow: 'vendors', params: { from: 'json', params: { topic: 'fruit', vendors: ['a'] } }, createdBy: ALICE, createdVia: VIA });
    if (!start.ok) throw Error(start.message);
    const id = start.instance.instanceId;
    const started = changes();
    expect(read('workflow instances', 'all')).toMatchObject({ items: [{ instance_id: id, total: 3 }] });
    expect(read('workflow show', id)).toMatchObject({ count: 3, status: 'running' });
    expect(changes()).toEqual(started);
    board.useBoard(key, 'second', ALICE);
    const moved = changes();
    expect(read('workflow instances')).toMatchObject({ board: 'second', count: 0 });
    expect(read('workflow instances', '--board', 'default')).toMatchObject({ board: 'default', items: [{ instance_id: id }] });
    expect(read('workflow show', id)).toMatchObject({ board: 'default', current_board: 'second', count: 3 });
    expect(read('workflow show', id, '--board', 'second')).toMatchObject({ code: 'other_board' });
    expect(read('workflow show', id, '--board', 'default')).toMatchObject({ ok: true });
    expect(read('workflow show', 'w_missing')).toMatchObject({ code: 'not_found' });
    expect(changes()).toEqual(moved);
  });
});
