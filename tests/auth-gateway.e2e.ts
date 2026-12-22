import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LarkAdapter } from '../src/channel/lark/adapter.js';
import type { Channel } from '../src/channel/types.js';
import { loadConfig, type GatewayConfig } from '../src/config.js';
import { commentsOf, getTask, subscriptionsOf } from '../src/db/kanban-read.js';
import { resolveBinding } from '../src/db/bindings.js';
import { createGateway, type Gateway } from '../src/index.js';
import { mtCommand } from '../src/kanban/shim.js';
import { clearSecrets } from '../src/secrets.js';
import { loadTeam } from '../src/team.js';
import { FakeChannel } from './helpers/channel.js';

/**
 * Tier grants through createGateway (the tier grants spec §11, end to end),
 * with the fake chat standing in for Lark and the fake CLI agent for the
 * role's, the board and cron off: the owner grants talk in a group and the
 * person's next message runs a turn, whose agent has the session marker in
 * its environment; an operator's grant of operate is refused; and `mt auth
 * revoke`, run as another process while the gateway runs, refuses the
 * person's next message, with no restart.
 */

const AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));

let root: string;
let home: string;
let log: string;
let env: Record<string, string>;
let config: GatewayConfig;
let lark: FakeChannel;
let handlers: { message: (msg: unknown) => Promise<void> } | undefined;
let gateway: Gateway | undefined;
let seq = 0;

const CHANNEL_METHODS = ['sendText', 'openCard', 'sendApprovalCard', 'updateApprovalCard', 'sendCard', 'updateCard', 'react', 'unreact', 'chatMembers'] as const;

interface Person {
  openId: string;
  unionId: string;
  name: string;
}
const OWNER: Person = { openId: 'ou_owner', unionId: 'on_owner', name: 'Alice' };
const BOB: Person = { openId: 'ou_bob', unionId: 'on_bob', name: 'Bob' };
const CAROL: Person = { openId: 'ou_carol', unionId: 'on_carol', name: 'Carol Wu' };
const DAN: Person = { openId: 'ou_dan', unionId: 'on_dan', name: 'Dan' };

beforeEach(() => {
  clearSecrets();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt-auth-gw-')));
  home = join(root, 'home');
  mkdirSync(home);
  mkdirSync(join(root, 'repo'));
  log = join(root, 'agent.log');
  env = {
    MT_HOME: home,
    MT_DB: join(home, 'team.db'),
    MT_WORKSPACE: join(root, 'repo'),
    MT_OWNER_OPEN_ID: OWNER.openId,
    MT_ALLOW_TALK: BOB.openId,
    MT_ALLOW_OPERATE: BOB.openId,
    LARK_APP_ID: 'cli_app',
    LARK_APP_SECRET: 'app-secret',
    MT_AGENT_COMMAND: process.execPath,
    MT_AGENT_ARGS: AGENT,
    MT_AGENT_DRIVER: 'structured-cli',
    MT_AGENT_UNSUPERVISED: 'true',
    MT_AGENT_ENV_FAKE_CLI_LOG: log,
  };
  config = loadConfig(env, () => undefined);
  lark = new FakeChannel({ id: 'lark' });
  vi.spyOn(LarkAdapter.prototype, 'connect').mockResolvedValue(undefined);
  vi.spyOn(LarkAdapter.prototype, 'disconnect').mockResolvedValue(undefined);
  vi.spyOn(LarkAdapter.prototype, 'botOpenId', 'get').mockReturnValue('ou_bot');
  vi.spyOn(LarkAdapter.prototype, 'raw', 'get').mockReturnValue({
    on: (h: typeof handlers) => {
      handlers = h;
      return () => {
        handlers = undefined;
      };
    },
  } as never);
  for (const method of CHANNEL_METHODS) {
    const fake = (lark as unknown as Record<string, (...args: unknown[]) => unknown>)[method] as (...args: unknown[]) => unknown;
    vi.spyOn(LarkAdapter.prototype as unknown as Channel, method).mockImplementation(((...args: unknown[]) => fake.apply(lark, args)) as never);
  }
});

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
  vi.restoreAllMocks();
  clearSecrets();
  rmSync(root, { recursive: true, force: true });
});

/** A message in the group, addressed to the bot, mentioning `mentions`, as the SDK hands it to the inbound side. */
async function inGroup(sender: Person, text: string, mentions: Person[] = []): Promise<string> {
  if (handlers === undefined) throw new Error('the inbound side is not listening');
  const messageId = `om_auth_${++seq}`;
  await handlers.message({
    messageId,
    chatId: 'oc_team',
    chatType: 'group',
    threadId: undefined,
    senderId: sender.openId,
    senderName: sender.name,
    content: text,
    mentionedBot: true,
    mentionAll: false,
    resources: [],
    createTime: Date.now(),
    raw: {
      sender: { sender_type: 'user', sender_id: { union_id: sender.unionId } },
      message: {
        mentions: [
          { key: '@_user_1', name: 'Bot', id: { open_id: 'ou_bot' } },
          ...mentions.map((m, i) => ({ key: `@_user_${i + 2}`, name: m.name, id: { open_id: m.openId, union_id: m.unionId } })),
        ],
      },
    },
  });
  return messageId;
}

/** Wait for `ok`, polling, for up to about 30 s: a loaded machine starts the fake agent slowly. */
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 1200; i += 1) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`gave up waiting for ${what}`);
}

/** The turns the fake agent was given, in order: each prompt, and the session marker in its environment. */
function turns(): Array<{ prompt: string; marker: string | null }> {
  try {
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as { prompt: string; marker: string | null });
  } catch {
    return [];
  }
}

const prompts = (): string[] => turns().map((t) => t.prompt);

const replies = (): string[] => lark.texts.map((m) => m.text);

/** `mt <args>` as another process: this build's, with the gateway's settings. */
function mt(args: string[]): Promise<{ status: number | null; out: string; err: string }> {
  const [command, ...rest] = mtCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(command ?? process.execPath, [...rest, ...args], { env: { ...env, PATH: process.env['PATH'] ?? '', HOME: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.on('data', (d: string) => (err += d));
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, out: out.trim(), err: err.trim() }));
  });
}

function outcome(messageId: string): string | undefined {
  return (gateway?.db.prepare('SELECT outcome FROM seen_messages WHERE message_id = ?').get(messageId) as { outcome: string } | undefined)?.outcome;
}

describe('tier grants through createGateway', () => {
  it("lets a person granted talk in a group run a turn at once, refuses an operator's grant of operate, and takes a terminal's revoke at the next message", async () => {
    gateway = await createGateway(config, loadTeam(config, {}));
    await gateway.start();

    const before = await inGroup(CAROL, 'before the grant');
    expect(outcome(before)).toBe('rejected');

    await inGroup(OWNER, '/auth grant @Carol Wu talk', [CAROL]);
    expect(replies().at(-1)).toBe('Carol Wu now has talk tier, granted by Alice. `/auth revoke lark:on_carol` takes it back.');
    await inGroup(CAROL, 'hello after the grant');
    await until('the turn to run', () => prompts().some((p) => p.includes('hello after the grant')));
    // A chat session's agent, with cron off, is marked as an agent's shell all the same (tier grants spec §6.3).
    const session = resolveBinding(gateway.db, { channel: 'lark', appId: 'cli_app', conversationId: 'oc_team', threadId: '' })?.sessionId;
    expect(session).toMatch(/^s_/);
    expect(turns().find((t) => t.prompt.includes('hello after the grant'))?.marker).toBe(session);

    await inGroup(BOB, '/auth grant @Dan operate', [DAN]);
    expect(replies().at(-1)).toBe('Only the owner grants operate tier: an operator cannot make another operator.');

    const revoked = await mt(['auth', 'revoke', 'lark:on_carol', '--json']);
    expect(revoked.status, revoked.err).toBe(0);
    expect(JSON.parse(revoked.out)).toEqual({ ok: true, outcome: 'revoked', tier: null, principal: 'lark:on_carol' });
    const after = await inGroup(CAROL, 'hello after the revoke');
    expect(outcome(after)).toBe('rejected');
    expect(prompts().some((p) => p.includes('after the revoke'))).toBe(false);
  });
});

describe('a typed chat reads Kanban through the gateway shim', () => {
  it.each([[false, false], [true, false], [false, true], [true, true]])('cron %s, wakes %s', async (cron, wake) => {
    config.kanban.enabled = true;
    config.kanban.wake.enabled = wake;
    config.cron.enabled = cron;
    gateway = await createGateway(config, loadTeam(config, {}));
    await gateway.start();
    await inGroup(OWNER, '/kanban task new Read the other project');
    await inGroup(OWNER, '/kanban board create project');
    await inGroup(OWNER, '/kanban board use project');
    await inGroup(OWNER, '/kanban task new Read this project');
    await inGroup(OWNER, '/auth grant @Carol Wu talk', [CAROL]);
    await inGroup(CAROL, 'read-board-fixture');
    const file = join(root, 'chat-reads.json');
    await until('the agent to query through mt', () => existsSync(file));
    const results = JSON.parse(readFileSync(file, 'utf8'));
    expect(results.boards).toMatchObject({ current_board: 'project', items: [
      { name: 'default', current: false }, { name: 'project', current: true },
    ] });
    expect(results.other).toMatchObject({ board: 'default', current_board: 'project', items: [{ title: 'Read the other project' }] });
    expect(results.cross).toMatchObject({ board: 'default', task: { title: 'Read the other project' } });
    expect(results.move).toMatchObject({ ok: false, code: 'operator_command' });
    expect(results.list).toMatchObject({ ok: true, board: 'project', items: [{ title: 'Read this project' }] });
    expect(results.show).toMatchObject({ ok: true, board: 'project', task: { title: 'Read this project' } });
    expect(results.write).toMatchObject({ ok: false, code: 'operator_command' });
    expect(gateway.db.prepare('select count(*) as n from kanban_tasks').get()).toEqual({ n: 2 });
  });
});

describe('optional Kanban dispatch through the gateway shim', () => {
  it('delegates for the running operator and denies the next talk-only sender using the same chat', async () => {
    for (const name of ['default', 'worker']) {
      const dir = join(home, 'roles', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), [
        'agent:', '  driver: structured-cli', '  unsupervised: true', '  command: ' + JSON.stringify(process.execPath),
        '  args: ' + JSON.stringify([AGENT]), name === 'default' ? 'kanban: { permission: dispatch }' : '',
      ].join('\n'));
      writeFileSync(join(dir, '.env'), name === 'default' ? 'FAKE_CLI_LOG=' + log : 'FAKE_CLI_MODE=kanban', { mode: 0o600 });
    }
    mkdirSync(join(home, 'workflows'));
    writeFileSync(join(home, 'workflows', 'brief.yaml'),
      'params: { topic: { required: true }, recipient: { source: sender_union_id } }\nsteps:\n' +
      '  draft: { title: "Brief on {{topic}}", body: "Share with {{recipient}}", assignee: worker }\n');
    config = loadConfig(Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('MT_AGENT_'))), () => undefined);
    config.kanban.enabled = true;
    config.kanban.wake.enabled = false;
    gateway = await createGateway(config, loadTeam(config, {}));
    await gateway.start();
    await inGroup(OWNER, '/auth grant @Carol Wu talk', [CAROL]);
    await inGroup(BOB, 'dispatch-board-fixture operate');
    await inGroup(CAROL, 'dispatch-board-fixture talk');
    const report = async (name: string) => {
      const file = join(root, name + '-dispatch.json');
      await until('the ' + name + ' dispatch results', () => existsSync(file));
      return JSON.parse(readFileSync(file, 'utf8'));
    };
    const op = await report('operate');
    expect(op).toMatchObject({
      hint: true, task: { ok: true, existing: false }, retry: { ok: true, existing: true, task_id: op.task.task_id },
      comment: { ok: true }, workflow: { ok: true, existing: false }, stop: { code: 'operator_command' },
    });
    const talk = await report('talk');
    expect(prompts().at(-1)).not.toContain('Gateway Kanban dispatch');
    expect(talk).toMatchObject({ hint: false, task: { code: 'unauthorized' }, workflow: { code: 'unauthorized' }, comment: { code: 'unauthorized' } });
    const db = gateway.db;
    expect(getTask(db, op.task.task_id)).toMatchObject({ createdBy: 'lark:on_bob', createdVia: { dispatch: { role: 'default' } } });
    expect(subscriptionsOf(db, op.task.task_id)).toMatchObject([{ conversationId: 'oc_team', chatType: 'group' }]);
    expect(commentsOf(db, op.task.task_id)).toHaveLength(1);
    expect(db.prepare("select body from kanban_tasks where title='Brief on Events'").pluck().get()).toBe('Share with on_bob');
    expect(JSON.stringify(op.workflow)).not.toContain('on_bob');
    await until('both tasks to be executed by runs', () => db.prepare("select count(*) as n from kanban_tasks where phase='done'").pluck().get() === 2);
    expect(db.prepare('select count(*) from kanban_tasks').pluck().get()).toBe(2);
  });
});
