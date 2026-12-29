import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexTools } from '../src/driver/acp/codex-tools.js';

let server: Server;
let root: string;
let socket: string;
let requests: unknown[];
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mt-rpc-'));
  socket = join(root, 's');
  requests = [];
  server = createServer((peer) => {
    peer.once('data', (chunk) => {
      const data = JSON.parse(chunk.toString());
      requests.push(data);
      peer.end(JSON.stringify(data.wake ? { ok: false, code: 'not_woken' } : { ok: true }) + '\n');
    });
  });
  server.listen(socket);
  await once(server, 'listening');
});
afterEach(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

async function run(grants: Record<string, string>, ...calls: string[][]) {
  const env: Record<string, string> = { MT_KANBAN_SOCKET: socket, ...grants, LARK_APP_SECRET: 'hidden' };
  const config = codexTools(env)!;
  expect(config).not.toContain('token-value');
  expect(config).not.toContain('hidden');
  const { command, args, cwd, env_vars } = JSON.parse(config).mcp_servers.manus_team;
  const proc = spawn(command, args, { cwd, env: Object.fromEntries(env_vars.map((key: string) => [key, env[key]])) });
  let out = '';
  let err = '';
  proc.stdout.on('data', (chunk) => out += chunk);
  proc.stderr.on('data', (chunk) => err += chunk);
  const messages = [
    { method: 'initialize', params: {} }, { method: 'tools/list', params: {} },
    ...calls.map((argv) => ({
      method: 'tools/call', params: { name: 'mt_agent', arguments: { argv, input: grants.MT_CHAT_CHANNEL ? {} : { summary: 'text' } } },
    })),
  ];
  proc.stdin.end(messages.map((m, id) => JSON.stringify({ jsonrpc: '2.0', id, ...m }) + '\n').join(''));
  const [code] = await once(proc, 'close');
  expect(code, err).toBe(0);
  expect(out).not.toContain('token-value');
  const results = out.trim().split('\n').map((s) => JSON.parse(s).result);
  expect(results[1].tools[0].name).toBe('mt_agent');
  return results.slice(2).map((r) => r.isError);
}

describe('Codex scoped gateway tool', () => {
  it('is absent without a socket and scoped credentials', () => {
    expect(codexTools({ MT_KANBAN_SOCKET: socket })).toBeUndefined();
    expect(codexTools({ MT_KANBAN_CHAT_TOKEN: 'token-value' })).toBeUndefined();
  });

  it('keeps wake precedence and uses separate chat read and dispatch envelopes', async () => {
    const chat = { MT_KANBAN_CHAT_TOKEN: 'token-value', MT_WAKE_TOKEN: 'wake-token-value' };
    expect(await run(chat, ['kanban', 'task', 'show', 'k_1', '--json'],
      ['kanban', 'workflow', 'start', 'demo', '--turn', 't_1'], ['kanban', 'workflow', 'start', 'demo'],
      ['kanban', 'task', 'delete', 'k_1'], ['cron', 'add'], ['auth', 'grant'], ['kanban', 'hook', 'todo'],
    )).toEqual([false, false, true, true, true, true, true]);
    expect(requests).toEqual([
      { wake: 'show', token: 'wake-token-value', input: { task_id: 'k_1' } },
      { chat_read: 'task show', token: 'token-value', args: ['k_1', '--json'] },
      { chat_dispatch: 'workflow start', token: 'token-value', args: ['demo', '--turn', 't_1'] },
    ]);
  });

  it('uses worker authority for reports and refuses operator or chat commands', async () => {
    expect(await run({ MT_KANBAN_TOKEN: 'token-value', MT_KANBAN_RUN: 'r_test' },
      ['kanban', 'complete'], ['kanban', 'board', 'list'], ['service', 'restart'])).toEqual([false, true, true]);
    expect(requests).toEqual([{ run: 'r_test', token: 'token-value', command: 'complete', input: { summary: 'text' } }]);
  });

  it('passes only Telegram cron reads through the scoped tool', async () => {
    const grants = { MT_CRON_TOKEN: 'token-value', MT_CHAT_CHANNEL: 'telegram' };
    expect(await run(grants, ['cron', 'list'], ['cron', 'status'], ['cron', 'status', 'c_1'],
      ['cron', 'show', 'c_1', '--json'], ['cron', 'list', '--offset', '10'], ['cron', 'pause'], ['cron', 'add'],
      ['cron', 'run', 'c_1'], ['kanban', 'board', 'list'])).toEqual([false, false, false, false, false, true, true, true, true]);
    expect(requests).toEqual([
      { cron: 'list', token: 'token-value', input: {} },
      { cron: 'status', token: 'token-value', input: {} },
      { cron: 'status', token: 'token-value', input: { job_id: 'c_1' } },
      { cron: 'show', token: 'token-value', input: { job_id: 'c_1' } },
      { cron: 'list', token: 'token-value', input: { offset: 10 } },
    ]);
  });

  it('forwards scoped cron dispatch arguments and refuses scripts, duplicate flags, edits and deletion', async () => {
    const grants = { MT_CRON_TOKEN: 'token-value', MT_CHAT_CHANNEL: 'telegram' };
    const add = ['cron', 'add', 'every 1h', 'worker', 'Check reports', '--turn', 't_1'];
    expect(await run(grants, [...add, '--name', 'Hourly', '--tz', 'UTC', '--key', 'first'],
      ['cron', 'run', 'c_1', '--turn=t_1'], ['cron', 'pause', 'c_1', '--turn', 't_1'],
      ['cron', 'resume', 'c_1', '--turn', 't_1'], ['cron', 'show', 'c_1', '--offset', '5'],
      [...add, '--script', 'no'], [...add, '--turn', 't_2'], ['cron', 'edit', 'c_1', '--turn', 't_1'],
      ['cron', 'remove', 'c_1', '--turn', 't_1'])).toEqual([false, false, false, false, false, true, true, true, true]);
    expect(requests).toEqual([
      { cron: 'add', token: 'token-value', input: { schedule: 'every 1h', role: 'worker', prompt: 'Check reports',
        turn: 't_1', name: 'Hourly', tz: 'UTC', key: 'first' } },
      ...['run', 'pause', 'resume'].map((cron) => ({ cron, token: 'token-value', input: { job_id: 'c_1', turn: 't_1' } })),
      { cron: 'show', token: 'token-value', input: { job_id: 'c_1', offset: 5 } },
    ]);
  });

  it('keeps a cron fire isolated from board commands', async () => {
    expect(await run({ MT_CRON_TOKEN: 'token-value', MT_CRON_FIRE: 'f_test' },
      ['cron', 'list'], ['kanban', 'board', 'list'])).toEqual([false, true]);
    expect(requests).toEqual([{ cron: 'list', token: 'token-value', input: { summary: 'text' } }]);
  });
});
