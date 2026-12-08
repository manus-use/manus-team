import { createConnection } from 'node:net';
import type { Readable } from 'node:stream';
import { checkDagShape } from '../kanban/dag.js';
import { DEFAULT_MAX_REQUEST_BYTES } from '../kanban/socket.js';
import { AGENT_COMMANDS } from '../kanban/worker.js';
import { decodeUtf8 } from '../text.js';
import type { MtIo } from './mt.js';

/**
 * `mt kanban <command> < input.json` (spec §7.3): the worker CLI an agent reports
 * through. It takes its authority from the run's environment (spec §7.2) --
 * `MT_KANBAN_RUN`, `MT_KANBAN_TOKEN` and `MT_KANBAN_SOCKET` -- and from nothing
 * else: no flag names a run or a token, so neither appears in a command line a
 * process listing or a transcript would show.
 *
 * **JSON in on stdin, JSON out, always.** A summary is free text, and passing it
 * through shell arguments invites quoting failures that mangle a report. Every
 * answer is one line, `{"ok": true, ...}` or `{"ok": false, "code": "...",
 * "message": "..."}`, so an agent acts on the code rather than parse prose; a
 * refusal made here, before the gateway is asked, has the same shape.
 *
 * Exit codes: 0 done, 1 refused, 2 the command line was wrong.
 */

/**
 * How long to wait for the gateway's answer. A report runs the task's gates first,
 * which may take up to 10 minutes together (GATE_LIMITS.totalTimeoutS), and reads
 * the commit; this leaves room for both.
 */
export const ANSWER_TIMEOUT_MS = 15 * 60_000;

/** What a worker command says outside a board run. */
export const NOT_IN_A_RUN =
  'mt kanban works only inside a board run: MT_KANBAN_RUN, MT_KANBAN_TOKEN and MT_KANBAN_SOCKET must all be set';

/**
 * How long the hook relay waits for the gateway's answer (hook nudges spec
 * §3.2): with `mt` starting in about 0.1 s, inside the 10 s and 5 s bytesec
 * gives the stop and the todo hooks.
 */
export const HOOK_WAIT_MS = { stop: 5_000, todo: 2_000 } as const;
/** The most of bytesec's request the relay reads. */
const HOOK_INPUT_BYTES = 1024 * 1024;
/** What the relay sends of a todo list: its first items, each item's text and status cut, in code points. */
const HOOK_TODOS = 20;
const HOOK_TODO_CHARS = 2000;
const HOOK_STATUS_CHARS = 64;

const USAGE = `usage: mt kanban <${AGENT_COMMANDS.join('|')}>, with its input as JSON on stdin`;

/** All of a stream, as the bytes it gave, or undefined once it passes `maxBytes`. */
export async function readAll(stream: Readable, maxBytes: number): Promise<Uint8Array | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > maxBytes) return undefined;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * One request line to the socket, and the gateway's one answer line, waited for up to `timeoutMs`
 * with nothing heard. With `deadline`, the connection is also given up when it aborts, however
 * the answer trickles in.
 */
export function ask(socket: string, line: string, timeoutMs = ANSWER_TIMEOUT_MS, deadline?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socket);
    let got = '';
    conn.setEncoding('utf8');
    conn.setTimeout(timeoutMs, () => conn.destroy(new Error('no answer in time')));
    if (deadline !== undefined) {
      const late = (): void => {
        conn.destroy(new Error('no answer in time'));
      };
      if (deadline.aborted) late();
      else {
        deadline.addEventListener('abort', late, { once: true });
        conn.once('close', () => deadline.removeEventListener('abort', late));
      }
    }
    conn.on('data', (d: string) => (got += d));
    conn.once('error', reject);
    conn.once('close', () => resolve(got));
    conn.write(line);
  });
}

/** The socket refused, or dropped the connection: what a gateway that is too busy does. */
const BUSY = ['ECONNREFUSED', 'ECONNRESET', 'EPIPE'];

/** Why the socket could not be asked, and what to do about it. */
export function why(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return 'ENOENT; is the gateway running?';
  if (code !== undefined && BUSY.includes(code)) return `${code}; if it is running, it may be busy: try again`;
  return code ?? (err instanceof Error ? err.message : String(err));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The first `max` code points of `text`. */
function points(text: string, max: number): string {
  const all = Array.from(text);
  return all.length <= max ? text : all.slice(0, max).join('');
}

/** `hook-stop`'s input from bytesec's Stop request: its attempt, when it is one. */
function stopInput(request: Record<string, unknown>): { stop_attempt: number } | undefined {
  const attempt = request['stop_attempt'];
  return typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 0 ? { stop_attempt: attempt } : undefined;
}

/**
 * `hook-todo`'s input from bytesec's PreToolUse request for TodoWrite: items
 * that are not objects with text dropped first, then the first 20, each only
 * its text and its status, a missing one as "", both cut, so the worker
 * command never refuses an item for its size.
 */
function todoInput(request: Record<string, unknown>): { todos: Array<{ content: string; status: string }> } | undefined {
  const toolInput = request['tool_input'];
  const list = isObject(toolInput) ? toolInput['todos'] : undefined;
  if (!Array.isArray(list)) return undefined;
  const todos = (list as unknown[])
    .filter((item): item is Record<string, unknown> => isObject(item) && typeof item['content'] === 'string')
    .slice(0, HOOK_TODOS)
    .map((item) => ({
      content: points(item['content'] as string, HOOK_TODO_CHARS),
      status: points(typeof item['status'] === 'string' ? item['status'] : '', HOOK_STATUS_CHARS),
    }));
  return { todos };
}

/**
 * `mt kanban hook <stop|todo>` (hook nudges spec §3.2): what a rendered bytesec
 * package's hooks run. It relays bytesec's request, JSON on stdin, to the run's
 * `hook-stop` or `hook-todo`, with the run's own token, and prints at most one
 * result: `{"continue": false, "inject_message": …}`, for a stop the gateway
 * answers with a message. Silent in every other case, a failure or a usage
 * error included, and it exits 0 always, so bytesec sees nothing, and carries on
 * as if the hook allowed, or one valid result.
 */
export async function hookRelay(rest: readonly string[], io: MtIo): Promise<number> {
  // bytesec may have stopped reading by the time the answer comes: a write to its closed pipe
  // (EPIPE) must not crash the relay into a non-zero exit.
  io.quietStdout?.();
  try {
    await relay(rest, io);
  } catch {
    // Failing open: whatever went wrong, the hook allows.
  }
  return 0;
}

async function relay(rest: readonly string[], io: MtIo): Promise<void> {
  const [which, ...extra] = rest;
  if ((which !== 'stop' && which !== 'todo') || extra.length > 0) return;
  const run = io.env['MT_KANBAN_RUN'];
  const token = io.env['MT_KANBAN_TOKEN'];
  const socket = io.env['MT_KANBAN_SOCKET'];
  // A cron fire's shell has the socket but no run or token, and an operator's has none: nothing to relay
  // for. Checked before stdin is read, so a terminal never waits.
  if (!run || !token || !socket || io.stdinIsTTY === true || io.stdin === undefined) return;
  const bytes = await io.stdin(HOOK_INPUT_BYTES);
  if (bytes === undefined) return;
  const text = decodeUtf8(bytes);
  if (text === undefined) return;
  const request: unknown = JSON.parse(text);
  if (!isObject(request)) return;
  const input = which === 'stop' ? stopInput(request) : todoInput(request);
  if (input === undefined) return;
  // The wait is a deadline for the whole answer, not only for a silence, so a gateway that trickles
  // bytes never keeps the hook past it.
  const wait = HOOK_WAIT_MS[which];
  const line = await ask(socket, `${JSON.stringify({ run, token, command: `hook-${which}`, input })}\n`, wait, AbortSignal.timeout(wait));
  if (which === 'todo') return;
  const answer: unknown = JSON.parse(line);
  if (!isObject(answer) || answer['ok'] !== true) return;
  const inject = answer['inject'];
  if (typeof inject !== 'string' || inject === '') return;
  io.out(JSON.stringify({ continue: false, inject_message: inject }));
}

export async function kanbanCommand(command: string | undefined, rest: readonly string[], io: MtIo): Promise<number> {
  const say = (answer: Record<string, unknown>): void => io.out(JSON.stringify(answer));
  // The hooks' commands are not an agent's to type: only the relay, `mt kanban hook <stop|todo>`, sends them.
  if (command === undefined || !(AGENT_COMMANDS as readonly string[]).includes(command)) {
    say({ ok: false, code: 'unknown_command', message: USAGE });
    return 2;
  }
  if (rest.length > 0) {
    say({ ok: false, code: 'bad_request', message: `mt kanban ${command} takes no arguments: its input is JSON on stdin` });
    return 2;
  }
  const run = io.env['MT_KANBAN_RUN'];
  const token = io.env['MT_KANBAN_TOKEN'];
  const socket = io.env['MT_KANBAN_SOCKET'];
  if (!run || !token || !socket) {
    say({
      ok: false,
      code: 'not_in_a_run',
      message: NOT_IN_A_RUN,
    });
    return 1;
  }

  // show takes nothing, and reads nothing: a terminal on stdin would wait forever.
  // Every other command reads stdin, so a terminal there is refused at once.
  let input: unknown = {};
  if (command !== 'show') {
    if (io.stdinIsTTY === true) {
      say({
        ok: false,
        code: 'invalid',
        message: `mt kanban ${command} reads JSON on stdin; stdin is a terminal: redirect a file or pipe it`,
      });
      return 1;
    }
    const bytes = await (io.stdin?.(DEFAULT_MAX_REQUEST_BYTES) ?? Promise.resolve(new Uint8Array()));
    if (bytes === undefined) {
      say({ ok: false, code: 'too_large', message: `the input is over ${DEFAULT_MAX_REQUEST_BYTES} bytes` });
      return 1;
    }
    // Strictly: a broken byte is refused, never stored as a replacement character (workflows spec §5).
    const text = decodeUtf8(bytes);
    if (text === undefined) {
      say({ ok: false, code: 'invalid', message: `mt kanban ${command} reads one JSON object on stdin, in UTF-8, and this is not UTF-8` });
      return 1;
    }
    try {
      input = JSON.parse(text);
    } catch {
      // Not quoted: the input is the agent's text, and may hold anything.
      say({ ok: false, code: 'invalid', message: `mt kanban ${command} reads one JSON object on stdin, and this is not JSON` });
      return 1;
    }
    // A DAG's canonical form over 192 KiB is refused here, before it is sent (workflows spec §5); any other
    // refusal of its shape is the gateway's, which says it the same way.
    if (command === 'apply-dag' && typeof input === 'object' && input !== null && !Array.isArray(input)) {
      const { idempotency_key: _key, dry_run: _dryRun, ...dag } = input as Record<string, unknown>;
      const shaped = checkDagShape(dag, 'run');
      if (!shaped.ok && shaped.code === 'too_large') {
        say({ ok: false, code: 'too_large', message: shaped.message });
        return 1;
      }
    }
  }

  let line: string;
  try {
    line = await ask(socket, `${JSON.stringify({ run, token, command, input })}\n`);
  } catch (err) {
    say({ ok: false, code: 'unreachable', message: `cannot reach the gateway at ${socket}: ${why(err)}` });
    return 1;
  }
  let answer: unknown;
  try {
    answer = JSON.parse(line);
  } catch {
    answer = undefined;
  }
  if (typeof answer !== 'object' || answer === null || typeof (answer as { ok?: unknown }).ok !== 'boolean') {
    say({ ok: false, code: 'unreachable', message: `the gateway at ${socket} gave no answer; it may be busy: try again` });
    return 1;
  }
  io.out(JSON.stringify(answer));
  return (answer as { ok: boolean }).ok ? 0 : 1;
}
