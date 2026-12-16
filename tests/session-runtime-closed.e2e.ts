import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionActor } from '../src/core/session-actor.js';
import { bindSession } from '../src/db/bindings.js';
import { createSession } from '../src/db/sessions.js';
import { createCliDriver } from '../src/driver/cli/driver.js';
import type { Driver } from '../src/driver/types.js';
import type { BindingKey } from '../src/types.js';
import { FakeChannel } from './helpers/channel.js';
import { testDb, type TestDb } from './helpers/db.js';

/**
 * A session actor on the real CLI driver (the ACP supervision spec §3.5): the
 * CLI runtime's process lives for one turn, and its end does not close the
 * runtime, so the actor keeps it, and the session's history, across turns.
 */

const CLI_AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));
const KEY: BindingKey = { channel: 'lark', appId: 'cli_app', conversationId: 'oc_chat', threadId: '' };
const NOW = 1_760_000_000_000;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describe('a session on the CLI driver', () => {
  it("keeps one runtime across turns: the end of a turn's process does not close it", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-cli-actor-'));
    const t: TestDb = testDb();
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => t.close());
    createSession(t.db, { id: 's_1', agentId: 'cli', workspaceId: 'plain-dir:x', ownerPrincipal: 'on_owner' }, NOW);
    bindSession(t.db, KEY, 's_1', NOW);
    const cli = createCliDriver({ command: process.execPath, args: [CLI_AGENT], env: { FAKE_CLI_MODE: 'basic' } });
    let starts = 0;
    const driver: Driver = {
      id: cli.id,
      start: (opts) => {
        starts += 1;
        return cli.start(opts);
      },
    };
    const actor = new SessionActor({
      db: t.db,
      sessionId: 's_1',
      driver,
      channel: new FakeChannel(),
      key: KEY,
      target: { chatId: KEY.conversationId, threadId: KEY.threadId },
      cwd: dir,
    });
    cleanups.push(() => actor.close());
    expect(await actor.submit({ messageId: 'om_1', appId: KEY.appId, input: { text: 'one', paths: [] } })).toBe('completed');
    expect(await actor.submit({ messageId: 'om_2', appId: KEY.appId, input: { text: 'two', paths: [] } })).toBe('completed');
    expect(starts).toBe(1);
    expect(actor.presence).toBe('live');
  });
});
