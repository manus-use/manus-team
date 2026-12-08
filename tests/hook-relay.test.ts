import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOOK_WAIT_MS } from '../src/cli/kanban.js';
import { runMt } from '../src/cli/mt.js';
import { listenWorker, type WorkerServer } from '../src/kanban/socket.js';

/**
 * The relay bytesec's hooks run (hook nudges spec §3.2), with the request
 * shapes bytesec 0.7.4 sends (§2), against a real socket whose answers the
 * test chooses: silent but for one stop result, never exiting non-zero, and
 * sending only the fields the worker commands take.
 */

const LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const MT = fileURLToPath(new URL('../src/mt.ts', import.meta.url));

let root: string;
let server: WorkerServer;
let got: unknown[];
let reply: (request: unknown) => unknown;
let env: Record<string, string>;
/** Answers held back by a test, given at its end, so the server's close does not wait on them. */
let held: Array<() => void>;

/** An answer that comes only once the test is over: later than the relay waits. */
function never(): Promise<unknown> {
  return new Promise((resolve) => held.push(() => resolve({ ok: true, inject: 'too late' })));
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt-hook-relay-')));
  got = [];
  held = [];
  reply = () => ({ ok: true });
  server = await listenWorker(join(root, 'kanban.sock'), (request) => {
    got.push(request);
    return reply(request);
  });
  env = { MT_KANBAN_RUN: 'r_1', MT_KANBAN_TOKEN: 'tok_1', MT_KANBAN_SOCKET: server.path, PATH: '/usr/bin' };
});
afterEach(async () => {
  for (const answer of held) answer();
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const STOP = {
  event: 'Stop',
  session_id: 'ses_1',
  cwd: '/repo',
  message: 'Next I will run the tests.',
  stop_attempt: 1,
  agent_name: 'implementer',
  agent_stats: { active_subagents: 0, background_tasks: 0 },
};

function todo(todos: unknown): Record<string, unknown> {
  return { event: 'PreToolUse', session_id: 'ses_1', cwd: '/repo', agent_name: 'implementer', tool_name: 'TodoWrite', tool_input: { todos } };
}

async function hook(
  argv: string[],
  stdin: unknown,
  over: Record<string, string | undefined> = {},
  stdinIsTTY = false,
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMt(['kanban', 'hook', ...argv], {
    env: { ...env, ...over },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    stdinIsTTY,
    stdin: async (max) => {
      if (typeof stdin === 'function') return (stdin as () => never)();
      const bytes = stdin instanceof Uint8Array ? stdin : Buffer.from(typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
      return bytes.length > max ? undefined : bytes;
    },
  });
  return { code, out, err };
}

const SILENT = { code: 0, out: [], err: [] };

describe('mt kanban hook stop', () => {
  it('prints exactly the continue: false result for a message, having sent only the attempt', async () => {
    reply = () => ({ ok: true, inject: 'You are about to end your turn without reporting.' });
    const r = await hook(['stop'], STOP);
    expect(r).toEqual({ code: 0, out: ['{"continue":false,"inject_message":"You are about to end your turn without reporting."}'], err: [] });
    expect(got).toEqual([{ run: 'r_1', token: 'tok_1', command: 'hook-stop', input: { stop_attempt: 1 } }]);
  });

  it('prints nothing when the answer has no message, an empty one, or is a refusal', async () => {
    for (const answer of [{ ok: true }, { ok: true, inject: '' }, { ok: true, inject: 3 }, { ok: false, code: 'run_superseded', message: 'run r_1 is over' }]) {
      reply = () => answer;
      expect(await hook(['stop'], STOP), JSON.stringify(answer)).toEqual(SILENT);
    }
    expect(got).toHaveLength(4);
  });

  it('is silent outside a board run, reading nothing: any of the three variables unset or empty', async () => {
    const unread = () => {
      throw new Error('the relay read stdin');
    };
    for (const name of ['MT_KANBAN_RUN', 'MT_KANBAN_TOKEN', 'MT_KANBAN_SOCKET']) {
      expect(await hook(['stop'], unread, { [name]: undefined }), `${name} unset`).toEqual(SILENT);
      expect(await hook(['stop'], unread, { [name]: '' }), `${name} empty`).toEqual(SILENT);
    }
    // A cron fire's shell: a socket, no run or token.
    expect(await hook(['stop'], unread, { MT_KANBAN_RUN: undefined, MT_KANBAN_TOKEN: undefined, MT_CRON_FIRE: 'f_1' })).toEqual(SILENT);
    expect(got).toEqual([]);
  });

  it('is silent with stdin a terminal, without reading it', async () => {
    const r = await hook(['stop'], () => {
      throw new Error('the relay read stdin');
    }, {}, true);
    expect(r).toEqual(SILENT);
    expect(got).toEqual([]);
  });

  it('is silent, sending nothing, for stdin that is not one JSON object in UTF-8, too large, or with no attempt', async () => {
    const bad: unknown[] = [
      'not json',
      Buffer.from([0x7b, 0xff, 0x7d]),
      '[1]',
      Buffer.alloc(1024 * 1024 + 1, 0x20),
      { ...STOP, stop_attempt: 'one' },
      { ...STOP, stop_attempt: -1 },
      { event: 'Stop' },
    ];
    for (const stdin of bad) expect(await hook(['stop'], stdin)).toEqual(SILENT);
    expect(got).toEqual([]);
  });

  it('is silent for a dead socket, and for an answer that is not JSON', async () => {
    expect(await hook(['stop'], STOP, { MT_KANBAN_SOCKET: join(root, 'nowhere.sock') })).toEqual(SILENT);
    reply = () => 'not an object';
    expect(await hook(['stop'], STOP)).toEqual(SILENT);
  });

  it('waits at most 5 s for an answer, then is silent', { timeout: 15_000 }, async () => {
    reply = never;
    const started = Date.now();
    expect(await hook(['stop'], STOP)).toEqual(SILENT);
    const waited = Date.now() - started;
    expect(HOOK_WAIT_MS.stop).toBe(5_000);
    expect(waited).toBeGreaterThanOrEqual(4_900);
    expect(waited).toBeLessThan(9_000);
  });
});

describe('mt kanban hook todo', () => {
  it('sends the list, items with no text dropped first, then cut to 20, each reduced and cut, and prints nothing', async () => {
    reply = () => ({ ok: true, inject: 'not for a todo' });
    const items: unknown[] = [
      'a string',
      { status: 'pending' },
      { content: 7, status: 'pending' },
      { content: 'é'.repeat(2001), status: 'in_progress', priority: 'high', id: '1' },
      { content: 'no status' },
      { content: 'odd status', status: 5 },
      { content: 'long status', status: 's'.repeat(65) },
      ...Array.from({ length: 20 }, (_, i) => ({ content: `item ${i}`, status: 'pending', priority: 'low', id: String(i) })),
    ];
    const r = await hook(['todo'], todo(items));
    expect(r).toEqual(SILENT);
    expect(got).toHaveLength(1);
    const sent = got[0] as { run: string; token: string; command: string; input: { todos: Array<{ content: string; status: string }> } };
    expect(Object.keys(sent).sort()).toEqual(['command', 'input', 'run', 'token']);
    expect(sent.command).toBe('hook-todo');
    expect(Object.keys(sent.input)).toEqual(['todos']);
    expect(sent.input.todos).toHaveLength(20);
    expect(sent.input.todos.slice(0, 4)).toEqual([
      { content: 'é'.repeat(2000), status: 'in_progress' },
      { content: 'no status', status: '' },
      { content: 'odd status', status: '' },
      { content: 'long status', status: 's'.repeat(64) },
    ]);
    expect(sent.input.todos.at(-1)).toEqual({ content: 'item 15', status: 'pending' });
    for (const item of sent.input.todos) expect(Object.keys(item)).toEqual(['content', 'status']);
  });

  it('sends nothing for a request whose tool input holds no list, and is silent on a refusal', async () => {
    expect(await hook(['todo'], { ...todo([]), tool_input: {} })).toEqual(SILENT);
    expect(await hook(['todo'], { ...todo([]), tool_input: { todos: 'x' } })).toEqual(SILENT);
    expect(got).toEqual([]);
    reply = () => ({ ok: false, code: 'invalid', message: 'todos item 1 is …' });
    expect(await hook(['todo'], todo([{ content: 'x', status: 'pending' }]))).toEqual(SILENT);
    expect(got).toHaveLength(1);
  });

  it('waits at most 2 s for an answer, then is silent', { timeout: 15_000 }, async () => {
    reply = never;
    const started = Date.now();
    expect(await hook(['todo'], todo([{ content: 'x', status: 'pending' }]))).toEqual(SILENT);
    const waited = Date.now() - started;
    expect(HOOK_WAIT_MS.todo).toBe(2_000);
    expect(waited).toBeGreaterThanOrEqual(1_900);
    expect(waited).toBeLessThan(6_000);
  });
});

describe('mt kanban hook, otherwise', () => {
  it('is silent and exits 0 for an unknown hook, none, or more words, sending nothing, in a run or out of one', async () => {
    for (const argv of [['start'], [], ['stop', 'now'], ['--help']]) {
      expect(await hook(argv, STOP), argv.join(' ')).toEqual(SILENT);
      expect(await hook(argv, STOP, { MT_KANBAN_RUN: undefined, MT_KANBAN_TOKEN: undefined, MT_KANBAN_SOCKET: undefined })).toEqual(SILENT);
    }
    expect(got).toEqual([]);
  });

  it('gives up at its wait however the answer trickles: a byte a second never keeps it longer', { timeout: 40_000 }, async () => {
    const path = join(root, 'trickle.sock');
    const conns = new Set<Socket>();
    // A byte a second, under the relay's idle timeout, for 12 s, then the line ends: longer than either wait.
    const trickle = createServer((conn) => {
      conns.add(conn);
      let sent = 0;
      const tick = setInterval(() => {
        if (conn.destroyed) return clearInterval(tick);
        sent += 1;
        if (sent < 12) conn.write(' ');
        else {
          clearInterval(tick);
          conn.end('{"ok":true,"inject":"too late"}\n');
        }
      }, 1_000);
      conn.on('close', () => {
        clearInterval(tick);
        conns.delete(conn);
      });
      conn.on('error', () => {});
    });
    await new Promise<void>((resolve) => trickle.listen(path, resolve));
    try {
      for (const [which, stdin] of [['stop', STOP], ['todo', todo([{ content: 'x', status: 'pending' }])]] as const) {
        const started = Date.now();
        expect(await hook([which], stdin, { MT_KANBAN_SOCKET: path })).toEqual(SILENT);
        const waited = Date.now() - started;
        expect(waited, which).toBeGreaterThanOrEqual(HOOK_WAIT_MS[which] - 100);
        expect(waited, which).toBeLessThan(HOOK_WAIT_MS[which] + 1_500);
      }
    } finally {
      for (const conn of conns) conn.destroy();
      await new Promise((resolve) => trickle.close(resolve));
    }
  });

  it('makes a write to a closed stdout harmless on the hook path, and only there', async () => {
    let quieted = 0;
    const quietStdout = (): void => {
      quieted += 1;
    };
    reply = () => ({ ok: true, inject: 'Report first.' });
    const out: string[] = [];
    const io = { env, out: (l: string) => out.push(l), err: () => {}, stdin: async () => Buffer.from(JSON.stringify(STOP)), quietStdout };
    expect(await runMt(['kanban', 'hook', 'stop'], io)).toBe(0);
    expect(quieted).toBe(1);
    expect(await runMt(['kanban', 'show'], io)).toBe(0);
    expect(quieted).toBe(1);
  });

  it('exits 0 when bytesec has closed its end of stdout before the answer is printed', { timeout: 30_000 }, async () => {
    reply = () => ({ ok: true, inject: 'Report first.' });
    const r = await new Promise<{ code: number | null; stderr: string }>((done, fail) => {
      const child = spawn(process.execPath, ['--import', LOADER, MT, 'kanban', 'hook', 'stop'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      // Gone before the relay prints: its write meets a closed pipe.
      child.stdout.destroy();
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => (stderr += d));
      child.once('error', fail);
      child.once('close', (code) => done({ code, stderr }));
      child.stdin.end(JSON.stringify(STOP));
    });
    expect(r).toEqual({ code: 0, stderr: '' });
    expect(got).toHaveLength(1);
  });

  it("is silent in an operator's shell and in a chat turn's", async () => {
    const none = { MT_KANBAN_RUN: undefined, MT_KANBAN_TOKEN: undefined, MT_KANBAN_SOCKET: undefined };
    expect(await hook(['stop'], STOP, none)).toEqual(SILENT);
    expect(await hook(['todo'], todo([]), { ...none, MT_AGENT_SESSION: 's_chat' })).toEqual(SILENT);
    expect(got).toEqual([]);
  });
});
