import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LarkAdapter } from '../src/channel/lark/adapter.js';
import type { Channel } from '../src/channel/types.js';
import { loadConfig, type GatewayConfig } from '../src/config.js';
import { createGateway, type Gateway } from '../src/index.js';
import { clearSecrets } from '../src/secrets.js';
import { loadTeam } from '../src/team.js';
import { FakeChannel } from './helpers/channel.js';

/**
 * A live todo checklist through createGateway (hook nudges spec §5): a role
 * whose agent is bytesec, by its command's name, rendered with its hooks; the
 * fake CLI agent runs them as bytesec does, writes its list twice, and the
 * run's progress card in the task's thread shows each list, then the last one
 * on the final card.
 */

const AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));
const CHANNEL_METHODS = ['sendText', 'openCard', 'sendApprovalCard', 'updateApprovalCard', 'sendCard', 'updateCard', 'react', 'unreact', 'chatMembers'] as const;
const OWNER = { openId: 'ou_owner', unionId: 'on_owner', name: 'Alice' };

let root: string;
let config: GatewayConfig;
let lark: FakeChannel;
let handlers: { message: (msg: unknown) => Promise<void> } | undefined;
let gateway: Gateway | undefined;
let seq = 0;

beforeEach(() => {
  clearSecrets();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt-todos-gw-')));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(join(home, 'roles', 'worker'), { recursive: true });
  mkdirSync(bin);
  mkdirSync(join(root, 'repo'));
  // Named bytesec, so the gateway renders the role as a bytesec package; it runs the fake.
  const bytesec = join(bin, 'bytesec');
  writeFileSync(
    bytesec,
    `#!/bin/sh\nFAKE_CLI_MODE=hooked FAKE_CLI_HOLD=1 FAKE_CLI_LOG='${join(root, 'agent.log')}' exec '${process.execPath}' '${AGENT}' "$@"\n`,
  );
  chmodSync(bytesec, 0o755);
  writeFileSync(join(home, 'roles', 'worker', 'config.yaml'), `agent:\n  driver: structured-cli\n  command: ${bytesec}\n  unsupervised: true\n`);
  writeFileSync(join(home, 'roles', 'worker', 'role.md'), 'You work on the files in this repository.\n');
  const env = {
    MT_HOME: home,
    MT_DB: join(home, 'team.db'),
    MT_WORKSPACE: join(root, 'repo'),
    MT_OWNER_OPEN_ID: OWNER.openId,
    LARK_APP_ID: 'cli_app',
    LARK_APP_SECRET: 'app-secret',
    MT_AGENT_COMMAND: process.execPath,
    MT_AGENT_ARGS: AGENT,
    MT_AGENT_DRIVER: 'structured-cli',
    MT_AGENT_UNSUPERVISED: 'true',
  };
  const loaded = loadConfig(env, () => undefined);
  config = { ...loaded, kanban: { ...loaded.kanban, enabled: true, progress: { enabled: true, minSeconds: 0 } } };
  lark = new FakeChannel({ id: 'lark' });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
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
    vi.spyOn(LarkAdapter.prototype as unknown as Channel, method).mockImplementation(((...args: unknown[]) =>
      (lark as unknown as Record<string, (...a: unknown[]) => unknown>)[method]?.apply(lark, args)) as never);
  }
});

afterEach(async () => {
  // Let a held agent finish, so the stop does not wait on it.
  writeFileSync(join(root, 'release-1'), '');
  writeFileSync(join(root, 'release-2'), '');
  await gateway?.stop();
  gateway = undefined;
  vi.restoreAllMocks();
  clearSecrets();
  rmSync(root, { recursive: true, force: true });
});

/** A message in the group, addressed to the bot, as the SDK hands it on. */
async function say(text: string): Promise<string> {
  if (handlers === undefined) throw new Error('the inbound side is not listening');
  const messageId = `om_todos_${++seq}`;
  await handlers.message({
    messageId,
    chatId: 'oc_team',
    chatType: 'group',
    threadId: undefined,
    senderId: OWNER.openId,
    senderName: OWNER.name,
    content: text,
    mentionedBot: true,
    mentionAll: false,
    resources: [],
    createTime: Date.now(),
    raw: {
      sender: { sender_type: 'user', sender_id: { union_id: OWNER.unionId } },
      message: { mentions: [{ key: '@_user_1', name: 'Bot', id: { open_id: 'ou_bot' } }] },
    },
  });
  return messageId;
}

/** Wait for `ok`, polling, for up to about 45 s: a loaded machine starts the fake agent slowly. */
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 1800; i += 1) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`gave up waiting for ${what}`);
}

const drawn = (): string[] => [...lark.boardCards.map((c) => c.view.markdown), ...lark.cardUpdates.map((u) => u.view.markdown)];

describe('a live todo checklist through createGateway', () => {
  it("shows each state of the run's list on its progress card, and the last on the final card", async () => {
    gateway = await createGateway(config, loadTeam(config, {}));
    await gateway.start();
    const command = await say('/kanban task new Find the files\nassignee: worker');

    await until('the card', () => lark.boardCards.length > 0);
    expect(lark.boardCards[0]?.target.threadId).toBe(`omt_${command}`);
    await until('the first list', () => drawn().some((m) => m.includes('▶ Read the task\n☐ Report on it')));

    writeFileSync(join(root, 'release-1'), '');
    await until('the second list', () => drawn().some((m) => m.includes('☑ Read the task\n▶ Report on it')));

    writeFileSync(join(root, 'release-2'), '');
    await until('the final card', () => drawn().some((m) => m.includes('✓ completed after')));
    const final = lark.cardUpdates.at(-1)?.view.markdown ?? '';
    expect(final).toContain('☑ Read the task\n▶ Report on it');
    expect(lark.boardCards).toHaveLength(1);
    // The gateway's own wiring of the stop hook: reminded in its turn, it reported in it.
    await until('the run closed', () => gateway?.db.prepare('SELECT 1 FROM kanban_runs WHERE ended_at IS NOT NULL').get() !== undefined);
    expect(gateway?.db.prepare('SELECT outcome, submissions FROM kanban_runs').all()).toEqual([{ outcome: 'completed', submissions: 1 }]);
    const [first] = readFileSync(join(root, 'stops.log'), 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as { inject: string | null });
    expect(first?.inject).toContain('You are about to end your turn without reporting');
  });
});
