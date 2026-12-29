#!/usr/bin/env node
/**
 * A fake command-line agent, emitting ByteSec's `run --format json` stream by hand.
 *
 * Written against the observed wire format rather than a shared helper, for the
 * same reason `agent.mjs` is: the driver's job is to survive other people's
 * processes, and a real one interleaves its structured events with logger noise on
 * the same stdout, writes its actual failure reason to stderr, exits without
 * finishing, and ignores being asked to stop. None of that is reproducible with a
 * cooperative double.
 *
 * Behaviour is chosen by `FAKE_CLI_MODE`:
 *
 *   basic       two text deltas and token stats, then a completed turn
 *   tool        a tool call through running -> completed, then a completed turn
 *   noise       lines the driver has no projection for, then a completed turn
 *   permission  ask for permission, which no command line can answer
 *   error       write a reason to stderr, finish with `error`, exit 1
 *   crash       write to stderr and exit without finishing
 *   hang        stream one delta and then never finish
 *   heartbeat-stop stream one delta, write bytesec's heartbeat line to stderr
 *               every 100 ms for 300 ms, and then go quiet without exiting, as a
 *               server that has stopped answering; on SIGINT, log `turn.error`
 *               `context canceled` and a failed model call to the timing log and
 *               exit 130, as bytesec does
 *   heartbeat-exit start a child that lives 2 s, write a heartbeat every 100 ms
 *               for 300 ms, then exit 7 by itself 400 ms later
 *   heartbeat-quiet write nothing to stdout for a second, but a heartbeat every
 *               100 ms, the first whole and the rest each split across two
 *               writes, then complete
 *   ask-once    the first turn writes a heartbeat and asks for permission, as
 *               `permission`; later ones write no heartbeat and stream a delta
 *               every 100 ms for a second, then complete
 *   stubborn    ignore SIGINT and SIGTERM, start a tool's process in a process
 *               group of its own, as bytesec does, write its pid to `tool.pid`
 *               beside the log, stream one delta, and never finish
 *   orphan-tool start a server child that starts a tool's process in a process
 *               group of its own, writes its pid to `tool.pid` beside the log,
 *               and exits 500 ms later, leaving the tool to init, as a bytesec
 *               server that dies does; write a heartbeat every 100 ms until
 *               300 ms after that, then go quiet without exiting; with
 *               `FAKE_CLI_REPLY_ON_SIGINT=1`, answer SIGINT with a `cancelled`
 *               finish line and exit
 *   lingering-server start a server child that writes its pid to `server.pid`
 *               beside the log and, once this process has gone, exits 1 s later,
 *               appending `exited` to `server.log`, or with
 *               `FAKE_CLI_SERVER_STAYS=1` never does; stream one delta
 *   signals     stream one delta and never finish; append each SIGINT and
 *               SIGTERM it gets to `signals.log` beside the log, and on each do
 *               what `FAKE_CLI_ON_SIGINT` and `FAKE_CLI_ON_SIGTERM` say: `exit`
 *               at once, `linger` and exit 300 ms later, or `ignore` (the default);
 *               with `FAKE_CLI_HEARTBEATS=<n>`, write n heartbeats 100 ms apart first
 *   background  start a server child that stays alive, writing its pid to
 *               `server.pid` beside the log, and that starts a process which
 *               starts a tool in a process group of its own, writes its pid to
 *               `tool.pid` and exits 300 ms later, so the tool has been seen under
 *               it and then left the tree, as `npm run dev &` does; write a
 *               heartbeat every 100 ms, for `FAKE_CLI_HEARTBEAT_MS` ms if set
 *   finish-gap  as orphan-tool, but finish the turn once the server has exited,
 *               and then stay alive, as bytesec's wrapper does for a moment at the
 *               end of a turn
 *   lifeline    ignore SIGINT and SIGTERM, stream one delta, read stdin until it
 *               ends, then append `eof` to `stdin.log` beside the log and exit 1
 *               without finishing, as bytesec's `BYTESEC_PARENT_LIFELINE=stdin` does
 *   gone        exit 3 at once, having written nothing
 *   timing      exit 1 without finishing, a line on stderr; with
 *               `FAKE_CLI_FINISH=error`, finish with `error` and write nothing to
 *               stderr instead
 *   unstreamed  stream nothing, put the whole answer in the summary
 *   weird       finish with a value nobody has a projection for
 *   kanban      run `mt kanban show`, then report `mt kanban complete`, as a board
 *               run's agent does: `mt` found on PATH, its input on stdin
 *   kanban-late the same, but only once it has been nudged; before that it
 *               narrates its next step and stops without reporting
 *   kanban-gated report `mt kanban complete`, which the task's gate refuses until a
 *               file `gate-ok` is in the workspace; then write it and report again
 *   kanban-review run `mt kanban show`, then ask for review with `mt kanban review`,
 *               saying, on a rework, the reviewer's reason it revised for
 *   kanban-body run `mt kanban show`; when the task's body is a worker command and
 *               its JSON, `start-workflow {…}` or `apply-dag {…}`, run it, writing
 *               its answer to `asked.log` beside the log; then report complete
 *   cron        in a chat turn whose prompt is `cron-add {…}`, run `mt cron add`
 *               with that JSON and answer with its answer; in a cron fire, answer
 *               `[nothing to report]` when the job's prompt says QUIET, hang when
 *               it says SLOW, and otherwise `Fired: ` and the job's prompt; each
 *               turn's PATH, its MT_CRON_FIRE if a fire's, and its
 *               MT_AGENT_SESSION, is appended to `cron-env.log` beside the log
 *   routing     a board run that reads its task with `mt kanban show` and acts on its
 *               body's lines: CRASH exits without finishing; each `REPORT {…}` is
 *               a `mt kanban complete` input, tried in order until one is taken,
 *               each answer appended to `routing.log` beside the log; with none, a
 *               plain complete; a review run approves with `LGTM`
 *   staged      a board run that works a while: a tool running, then, once a file
 *               `release-1` is beside the log, the tool done and a line of text,
 *               then, once `release-2` is, `mt kanban complete`
 *   hooked      a board run on a package with hooks, run as described below: it
 *               writes its todo list twice through TodoWrite, then says it will
 *               report and stops without reporting, asking its Stop hook with
 *               `stop_attempt` 1; given any `inject_message`, whatever its text,
 *               it goes on: the first time it reports with `mt kanban complete`
 *               in the same turn and stops again, the attempt 1 again after that
 *               tool call, and after that it stops again with no tool call, the
 *               attempt counting up, so a third block in a row ends the turn in
 *               error, as bytesec ends it. A turn whose prompt is a
 *               nudge reports at once. Each stop, its attempt and the message its
 *               hook gave or null, is appended to `stops.log` beside the log. With
 *               `FAKE_CLI_HOLD=1` it waits for a file `release-1` beside the log
 *               after the first list, and `release-2` after the second
 *   wake        in a board run, report `mt kanban complete`, or, the first time a
 *               task whose title or body says BLOCK is run, `mt kanban block` as
 *               `needs_input`; in a chat turn the board woke (its prompt starts
 *               `Board update`), unblock with `mt kanban task unblock` the task its
 *               prompt says it may lift, unless the prompt says KEEP, and wait for
 *               a file `release` beside the log first when the prompt says SLOW;
 *               each chat turn's prompt,
 *               whether it had a wake token, and the unblock's answer, is
 *               appended to `wake.log` beside the log; a reaction task's run
 *               (its body starts as a role's wake prompt) lifts the block its
 *               body says it may with `mt kanban wake-show` and `wake-unblock`,
 *               logging both to `reaction.log`, and completes
 *
 * Every invocation appends its argv to `FAKE_CLI_LOG` as one JSON line. That file
 * is how a test sees the composed prompt -- which is the whole of this driver's
 * session handling, and otherwise invisible. The line also carries the one
 * environment variable a native package is named by, `BYTESEC_LOCAL_APM_PATH`,
 * as `apm` (null when unset), a board run's id, `MT_KANBAN_RUN`, as `run`, and
 * the session marker every agent session is given, `MT_AGENT_SESSION`, as
 * `marker`, and the three bytesec is given by the driver itself,
 * `BYTESEC_DEBUG_MEMORY_LOG_INTERVAL`, `BYTESEC_TIMING_LOG` and
 * `BYTESEC_PARENT_LIFELINE`, as `heartbeat`, `timing` and `lifeline`, with what
 * its stdin is, `pipe`, `socket`, `char` (as /dev/null is) or `other`, as `stdin`.
 *
 * In every mode, `FAKE_CLI_TIMING` is a JSON array written to the file
 * `BYTESEC_TIMING_LOG` names, before the turn, one line each: an object as a
 * record, under this run's session and the time unless it says otherwise, a
 * number as that many KB of records of no interest, a string as that line
 * itself.
 *
 * In the kanban modes it also writes the run's environment to `kanban-env.json`
 * beside the log, token included: a test that later reports as a run whose
 * process has gone needs it, and the token is a test's own.
 *
 * A package's hooks are run as bytesec 0.7.4 runs them (src/render/bytesec.ts):
 * `hooks.json` in the package `--local-apm-path` names, or
 * `BYTESEC_LOCAL_APM_PATH`; a file of another shape is skipped with a warning
 * on stderr. For an event, each entry whose `matcher` (`.*` by default) matches
 * the tool's name, or for `Stop` the agent's, has its `command` run by the
 * shell, in the run's environment, with one JSON request on stdin, for at most
 * its `timeout` ms; its stdout is one JSON result, and a hook that exits
 * non-zero, times out or prints nothing allows. An entry whose `matcher` is not
 * a valid regex is skipped with a warning on stderr. `Stop`'s `stop_attempt`
 * counts the blocks in a row, 1, 2, 3, back to 1 after a tool call, and a third
 * block in a row ends the turn with `finish: "error"` and bytesec's stderr line.
 * `FAKE_CLI_HOOK_SOCKET` gives the hooks, and only them, that `MT_KANBAN_SOCKET`.
 *
 * With `FAKE_CLI_SESSIONS` set to a directory, it keeps sessions there as
 * bytesec 0.7.4 keeps them in its local store, as the native-resume spike measured:
 *
 *   - `--session-id-file <path>` is written at the start, before the turn, with
 *     the session's id and a newline: on success, failure and cancel alike, and
 *     with the id asked for even when that id is then refused;
 *   - without `--session`, a new session is made, as the agent the run names
 *     (`--agent`, else `bytesec-agent`);
 *   - `--session <id>` continues that session, whatever `--dir` says; one the
 *     store does not hold exits 1 with nothing on stdout and
 *     `turn 1: persistence: session not found` on stderr, and one made as
 *     another agent exits 1 with `turn 1: unknown agent: <its agent>`;
 *   - a stored session with `stuck: true` is one bytesec still counts as
 *     running a turn: continuing it exits 1 with nothing on stdout and the
 *     `activity state conflict` error on stderr; `stuck: <n>` does that for the
 *     next n tries only, as a hold bytesec then clears by itself;
 *   - `FAKE_CLI_RESUME=ignore` makes a new session even when `--session` names
 *     one, as 0.7.2 did, so the id written is not the one asked for;
 *     `FAKE_CLI_RESUME=echo` does too, but writes the id asked for to the file,
 *     so only the `session_id` on its events says which session it ran in;
 *   - `FAKE_CLI_REFUSAL` changes how a refusal looks: `noisy` prints a typed
 *     event nobody has a projection for before it, `spoken` a text delta,
 *     `trailing` writes another stderr line after it, and `slow` ignores SIGINT
 *     and SIGTERM and waits 1 s first -- inside the driver's grace before it
 *     signals again -- so a test can stop it and still see it exit 1 with the
 *     refusal, as a stop that loses the race would;
 *   - `FAKE_CLI_FIRST_ID` is the `session_id` of its first typed event, in place
 *     of the session's own, so a test can lead with one no driver could resume.
 *
 * Each session's file holds its agent and every prompt it was sent. Without
 * `FAKE_CLI_SESSIONS` the agent writes no id, as an agent that cannot resume.
 * The log line carries `--session`'s value as `session` (null when absent).
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, fstatSync, mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MODE = process.env['FAKE_CLI_MODE'] ?? 'basic';
const LOG = process.env['FAKE_CLI_LOG'];
const SESSIONS = process.env['FAKE_CLI_SESSIONS'];

const argv = process.argv.slice(2);
const dashdash = argv.indexOf('--');
const prompt = dashdash === -1 ? '' : argv.slice(dashdash + 1).join(' ');
const flags = dashdash === -1 ? argv : argv.slice(0, dashdash);

/** A flag's value, before the `--` that starts the prompt. */
function flag(name) {
  const i = flags.indexOf(name);
  return i === -1 ? undefined : flags[i + 1];
}

const asked = flag('--session');

// Before the invocation is logged, so a stop the moment a test sees the
// invocation is already ignored, and the refusal still comes, exit 1 and all.
if (process.env['FAKE_CLI_REFUSAL'] === 'slow') {
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});
}

/** What fd 0 is: a pipe the driver holds, or /dev/null. */
function stdinKind() {
  try {
    const st = fstatSync(0);
    return st.isFIFO() ? 'pipe' : st.isSocket() ? 'socket' : st.isCharacterDevice() ? 'char' : 'other';
  } catch {
    return 'other';
  }
}

if (LOG !== undefined) {
  const apm = process.env['BYTESEC_LOCAL_APM_PATH'] ?? null;
  const run = process.env['MT_KANBAN_RUN'] ?? null;
  const marker = process.env['MT_AGENT_SESSION'] ?? null;
  const heartbeat = process.env['BYTESEC_DEBUG_MEMORY_LOG_INTERVAL'] ?? null;
  const timing = process.env['BYTESEC_TIMING_LOG'] ?? null;
  const lifeline = process.env['BYTESEC_PARENT_LIFELINE'] ?? null;
  appendFileSync(
    LOG,
    `${JSON.stringify({ argv, prompt, apm, run, session: asked ?? null, marker, heartbeat, timing, lifeline, stdin: stdinKind() })}\n`,
  );
}

// Gateway permission tests wait for the file to exist. Publish only complete JSON.
function publishReport(file, report) {
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(report));
  renameSync(temporary, file);
}

const dispatchFixture = /(?:^|\n)dispatch-board-fixture (talk|operate)/.exec(prompt);
if (LOG && dispatchFixture) {
  const turn = /--turn (t_[a-zA-Z0-9_]+)/.exec(prompt)?.[1];
  const send = (...args) => {
    const r = spawnSync('mt', ['kanban', ...args, '--turn', turn ?? 't_wrong', '--json'], { encoding: 'utf8', timeout: 15_000 });
    return r.stdout ? JSON.parse(r.stdout) : { status: r.status, err: r.stderr };
  };
  const make = () => send('task', 'new', 'Draft the agenda', '--assignee', 'worker');
  const task = make();
  const retry = make();
  const workflow = send('workflow', 'start', 'brief', '--param', 'topic=Events');
  const comment = send('task', 'comment', task.task_id ?? 'k_missing', 'Schedule the presentation');
  const stop = send('task', 'stop', task.task_id ?? 'k_missing');
  const file = dispatchFixture[1];
  publishReport(join(dirname(LOG), file + '-dispatch.json'), { hint: !!turn, task, retry, workflow, comment, stop });
}

if (LOG && prompt.trim() === 'read-board-fixture') {
  const read = (...args) => {
    const r = spawnSync('mt', ['kanban', ...args, '--json'], { encoding: 'utf8', timeout: 15_000 });
    return r.stdout ? JSON.parse(r.stdout) : { status: r.status, err: r.stderr };
  };
  const boards = read('board', 'list');
  const other = read('task', 'list', 'all', '--board', 'default');
  const cross = read('task', 'show', other.items?.[0]?.task_id ?? 'k_missing');
  const move = read('board', 'use', 'default');
  const list = read('task', 'list', 'all');
  const show = read('task', 'show', list.items?.[0]?.task_id ?? 'k_missing');
  const write = read('task', 'new', 'must never exist');
  publishReport(join(dirname(LOG), 'chat-reads.json'), { boards, other, cross, move, list, show, write });
}

let SESSION = 'ses_fake_cli';

/** Refuse to continue the session, as bytesec does: before the turn, exit 1. Written synchronously, then gone. */
function refuse(line) {
  const how = process.env['FAKE_CLI_REFUSAL'];
  if (how === 'slow') {
    // SIGINT and SIGTERM are ignored (see the top), so the refusal still arrives
    // after a stop, well inside the driver's grace before it signals again.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  if (how === 'noisy') writeSync(1, `${JSON.stringify({ type: 'sentiment_delta', session_id: asked, mood: 'wary' })}\n`);
  if (how === 'spoken') writeSync(1, `${JSON.stringify({ type: 'text_delta', session_id: asked, part_id: 'prt_text', text: 'starting' })}\n`);
  writeSync(2, `${line}\n`);
  if (how === 'trailing') writeSync(2, 'session store closed\n');
  process.exit(1);
}

if (SESSIONS !== undefined) {
  mkdirSync(SESSIONS, { recursive: true });
  const agent = flag('--agent') ?? 'bytesec-agent';
  const resume = process.env['FAKE_CLI_RESUME'];
  const continuing = asked !== undefined && resume !== 'ignore' && resume !== 'echo';
  SESSION = continuing ? asked : `ses_fake_${randomBytes(6).toString('hex')}`;
  const idFile = flag('--session-id-file');
  if (idFile !== undefined) writeFileSync(idFile, `${asked !== undefined && resume === 'echo' ? asked : SESSION}\n`);
  const file = join(SESSIONS, `${SESSION}.json`);
  if (continuing) {
    if (!existsSync(file)) refuse('turn 1: persistence: session not found');
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    if (stored.agent !== agent) refuse(`turn 1: unknown agent: ${stored.agent}`);
    if (stored.stuck === true || (typeof stored.stuck === 'number' && stored.stuck > 0)) {
      if (typeof stored.stuck === 'number') writeFileSync(file, JSON.stringify({ ...stored, stuck: stored.stuck - 1 }));
      refuse(
        'turn 1: sqlite: admit accepted model turn: persistence: activity state conflict: constraint failed: ' +
          'UNIQUE constraint failed: work_activities.executing_agent_session_id (2067)',
      );
    }
    writeFileSync(file, JSON.stringify({ agent, prompts: [...stored.prompts, prompt] }));
  } else {
    writeFileSync(file, JSON.stringify({ agent, prompts: [prompt] }));
  }
}

// bytesec's timing log, as the test wrote it out.
if (process.env['FAKE_CLI_TIMING'] !== undefined && process.env['BYTESEC_TIMING_LOG'] !== undefined) {
  let seq = 0;
  const out = [];
  for (const item of JSON.parse(process.env['FAKE_CLI_TIMING'])) {
    if (typeof item === 'string') {
      out.push(item);
    } else if (typeof item === 'number') {
      const filler = JSON.stringify({ schema: 'bytesec.harness_timing.v1', seq: 0, phase: 'tool.end', fields: { pad: 'x'.repeat(200) } });
      for (let n = 0; n < (item * 1024) / filler.length; n += 1) out.push(filler);
    } else {
      seq += 1;
      out.push(JSON.stringify({ schema: 'bytesec.harness_timing.v1', seq, session_id: SESSION, unix_ms: Date.now(), ...item }));
    }
  }
  appendFileSync(process.env['BYTESEC_TIMING_LOG'], `${out.join('\n')}\n`);
}

/** bytesec's `stop_attempt` for the next stop: the blocks in a row so far, plus one; a tool call sets it back to 1. */
let stopAttempt = 1;

/** `mt kanban <command>`, as an agent's shell runs it: by name, from PATH, JSON on stdin. A tool call. */
function mt(command, input) {
  stopAttempt = 1;
  const r = spawnSync('mt', ['kanban', command], {
    input: input === undefined ? '' : JSON.stringify(input),
    encoding: 'utf8',
    // Never longer than a turn should take: a socket nobody answers fails the turn.
    timeout: 30_000,
  });
  return { status: r.status, answer: r.stdout.trim(), error: r.error?.message ?? r.stderr.trim() };
}

function kanbanRun() {
  if (LOG !== undefined) {
    const keep = ['MT_KANBAN_RUN', 'MT_KANBAN_TOKEN', 'MT_KANBAN_SOCKET', 'PATH'];
    const env = Object.fromEntries(keep.map((k) => [k, process.env[k] ?? null]));
    writeFileSync(join(dirname(LOG), 'kanban-env.json'), JSON.stringify(env));
  }
  const shown = mt('show');
  let title = '?';
  try {
    title = JSON.parse(shown.answer).task.title;
  } catch {
    process.stderr.write(`mt kanban show failed: ${shown.error} ${shown.answer}\n`);
  }
  const done = mt('complete', { summary: `did: ${title}`, metadata: { by: 'cli-agent' } });
  delta(`show: ${shown.status}; complete: ${done.answer}`);
  summary('completed', `reported on ${title}`);
}

function emit(object) {
  process.stdout.write(`${JSON.stringify(object)}\n`);
}

let firstId = process.env['FAKE_CLI_FIRST_ID'];

function event(type, extra = {}) {
  const session_id = firstId ?? SESSION;
  firstId = undefined;
  emit({ type, session_id, message_id: 'msg_1', agent_path: '/root', ...extra });
}

/** bytesec-server's heartbeat line, as `BYTESEC_DEBUG_MEMORY_LOG_INTERVAL` makes it write one. */
const HEARTBEAT = `${JSON.stringify({
  level: 'info',
  component: 'bytesec-server-memory-diagnostics',
  runtimePromptLocks: 1,
  time: '2026-12-03T10:00:00Z',
  message: 'bytesec-server memory diagnostics',
})}\n`;

function delta(text) {
  event('text_delta', { part_id: 'prt_text', text });
}

function summary(finish, content) {
  emit({
    content,
    finish,
    timing_summary: { start_ms: 1, end_ms: 2, duration_ms: 1 },
    tokens: { cached: 0, input: 10, output: 2, reasoning: 0 },
    tool_calls: null,
    tool_results: null,
    turn: 1,
  });
}

/** The package's hooks, as bytesec reads them: its `hooks.json`, or none. */
function packageHooks() {
  const dir = flag('--local-apm-path') ?? process.env['BYTESEC_LOCAL_APM_PATH'];
  if (dir === undefined) return [];
  const path = join(dir, 'hooks.json');
  if (!existsSync(path)) return [];
  let file;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    file = undefined;
  }
  const valid =
    typeof file === 'object' &&
    file !== null &&
    Array.isArray(file.hooks) &&
    file.hooks.every((h) => typeof h === 'object' && h !== null && typeof h.event === 'string' && typeof h.command === 'string');
  if (!valid) {
    process.stderr.write(`warning: skipping ${path}: not {"hooks": [{"event", "command", ...}]}\n`);
    return [];
  }
  return file.hooks;
}

const HOOKS = packageHooks();

/** Each hook for `event` whose matcher matches `name`, run in order: the results it printed, parsed. */
function runHooks(event, name, request) {
  const results = [];
  const socket = process.env['FAKE_CLI_HOOK_SOCKET'];
  const env = socket === undefined ? process.env : { ...process.env, MT_KANBAN_SOCKET: socket };
  for (const hook of HOOKS) {
    if (hook.event !== event) continue;
    let matcher;
    try {
      matcher = new RegExp(hook.matcher ?? '.*');
    } catch {
      process.stderr.write(`warning: skipping a ${event} hook: its matcher ${JSON.stringify(hook.matcher)} is not a valid regex\n`);
      continue;
    }
    if (!matcher.test(name)) continue;
    const r = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify(request), encoding: 'utf8', env, timeout: hook.timeout ?? 60_000 });
    // Failing open: a hook that failed, timed out or printed nothing allows.
    if (r.status !== 0 || typeof r.stdout !== 'string' || r.stdout.trim() === '') continue;
    try {
      results.push(JSON.parse(r.stdout));
    } catch {
      // Not one JSON result: allows, as bytesec takes it.
    }
  }
  return results;
}

const AGENT_NAME = flag('--agent') ?? 'bytesec-agent';

/** bytesec's Stop, before the turn ends: the message a hook gave to go on with, or undefined; logged to `stops.log`. */
function stopping(message, attempt) {
  const request = {
    event: 'Stop',
    session_id: SESSION,
    cwd: process.cwd(),
    message,
    stop_attempt: attempt,
    agent_name: AGENT_NAME,
    agent_stats: { active_subagents: 0, background_tasks: 0 },
  };
  const block = runHooks('Stop', AGENT_NAME, request).find(
    (r) => typeof r === 'object' && r !== null && r.continue === false && typeof r.inject_message === 'string',
  );
  const inject = block?.inject_message;
  if (LOG !== undefined) appendFileSync(join(dirname(LOG), 'stops.log'), `${JSON.stringify({ attempt, inject: inject ?? null })}\n`);
  return inject;
}

/**
 * bytesec's end of a turn: its Stop hooks asked with the final text, and on a block the turn goes on
 * with the message (`goOn`, which gives the next stop's final text), then stops again. A third block
 * in a row ends the turn in error, as bytesec ends it; else the turn ends with `content`.
 */
function endTurn(message, goOn, content) {
  let text = message;
  for (;;) {
    const inject = stopping(text, stopAttempt);
    if (inject === undefined) return summary('completed', content);
    if (stopAttempt >= 3) {
      process.stderr.write(`headless run terminated in error state: stop hook blocked completion 3 consecutive times: ${inject}\n`);
      // As bytesec 0.7.4 does: the turn ends in error, and the process exits 1.
      process.exitCode = 1;
      return summary('error', text);
    }
    stopAttempt += 1;
    text = goOn(inject);
  }
}

/** bytesec's TodoWrite: its PreToolUse hooks, then the tool, as the stream shows it, with no input. A tool call. */
function todoWrite(n, todos) {
  stopAttempt = 1;
  runHooks('PreToolUse', 'TodoWrite', {
    event: 'PreToolUse',
    session_id: SESSION,
    cwd: process.cwd(),
    agent_name: AGENT_NAME,
    tool_name: 'TodoWrite',
    tool_input: { todos },
  });
  const write = (type, extra) => writeSync(1, `${JSON.stringify({ type, session_id: SESSION, message_id: 'msg_1', agent_path: '/root', ...extra })}\n`);
  write('tool_running', { part_id: `prt_todo_${n}`, tool: 'TodoWrite', status: 'running' });
  write('tool_completed', { part_id: `prt_todo_${n}`, tool: 'TodoWrite', status: 'completed', output: `TODO list updated with ${todos.length} items` });
}

switch (MODE) {
  case 'tool': {
    event('tool_running', { part_id: 'prt_tool', tool: 'Glob', status: 'running' });
    event('tool_completed', {
      part_id: 'prt_tool',
      tool: 'Glob',
      status: 'completed',
      output: 'a.txt\nb.txt',
    });
    delta('two files');
    summary('completed', 'two files');
    break;
  }

  case 'noise': {
    // Not JSON at all, and on stdout. A real one prints this before anything else.
    process.stdout.write(
      '[Stats] 2026-08-24 20:05:00.722 failed to init cgroup collector: no such file\n',
    );
    // The agent's own structured logger, on the same stream as the events.
    emit({ level: 'warn', component: 'memory-sync', message: 'startup memory sync failed' });
    // A telemetry envelope with no `type` and no `finish`.
    emit({ agent_step_budget: { total_steps: 0 }, tag: 'agent_step_budget', unix_ms: 1 });
    // A type from a later version than this driver.
    event('sentiment_delta', { mood: 'chipper' });
    event('token_stats', { tokens: { cached: 0, input: 10, output: 2, reasoning: 0 } });
    summary('completed', '');
    break;
  }

  case 'permission': {
    delta('about to do something');
    event('permission_request', { tool: 'Bash', action: 'rm -rf /tmp/scratch' });
    // Waits for an answer that cannot arrive. Being killed is the correct outcome.
    setInterval(() => {}, 1000);
    break;
  }

  case 'error': {
    // Colour codes and a line the driver must not mistake for the reason.
    process.stderr.write(
      '[1;31mError [model-retry] attempt failed attempt=5/5 retryable=true[0m\n',
    );
    process.stderr.write(
      '{"level":"info","component":"tce-shutdown","message":"engine cleanup completed"}\n',
    );
    summary('error', '');
    process.stderr.write('headless run terminated in error state: no such model "big-pickle"\n');
    process.exitCode = 1;
    break;
  }

  case 'crash': {
    delta('starting');
    process.stderr.write('fake agent is going down mid-turn\n');
    process.exit(7);
    break;
  }

  case 'hang': {
    delta('working');
    setInterval(() => {}, 1000);
    break;
  }

  case 'heartbeat-stop': {
    process.on('SIGINT', () => {
      const log = process.env['BYTESEC_TIMING_LOG'];
      if (log !== undefined) {
        const at = { schema: 'bytesec.harness_timing.v1', session_id: SESSION, unix_ms: Date.now() };
        const records = [
          { ...at, seq: 998, phase: 'model.request.error', attempt: 6, fields: { error: 'request aborted' } },
          { ...at, seq: 999, phase: 'turn.error', fields: { error: 'context canceled' } },
        ];
        appendFileSync(log, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
      }
      process.exit(130);
    });
    delta('working');
    let n = 0;
    const beat = setInterval(() => {
      process.stderr.write(HEARTBEAT);
      n += 1;
      if (n === 3) clearInterval(beat);
    }, 100);
    process.stderr.write(HEARTBEAT);
    setInterval(() => {}, 1000);
    break;
  }

  case 'heartbeat-exit': {
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'ignore' }).unref();
    delta('working');
    let n = 0;
    const beat = setInterval(() => {
      process.stderr.write(HEARTBEAT);
      n += 1;
      if (n === 3) {
        clearInterval(beat);
        setTimeout(() => process.exit(7), 400);
      }
    }, 100);
    process.stderr.write(HEARTBEAT);
    setInterval(() => {}, 1000);
    break;
  }

  case 'heartbeat-quiet': {
    // One whole, which arms the watch; then each split inside the mark itself,
    // so only a line put back together holds it.
    writeSync(2, HEARTBEAT);
    const cut = HEARTBEAT.indexOf('memory-diagnostics');
    let n = 0;
    const beat = setInterval(() => {
      writeSync(2, HEARTBEAT.slice(0, cut));
      setTimeout(() => writeSync(2, HEARTBEAT.slice(cut)), 30);
      n += 1;
      if (n === 10) {
        clearInterval(beat);
        setTimeout(() => summary('completed', 'quietly done'), 50);
      }
    }, 100);
    break;
  }

  case 'ask-once': {
    const mark = join(dirname(LOG ?? '.'), 'asked');
    if (!existsSync(mark)) {
      writeFileSync(mark, '');
      process.stderr.write(HEARTBEAT);
      delta('about to do something');
      // After the heartbeat has been read, so the watch is armed when it asks.
      setTimeout(() => event('permission_request', { tool: 'Bash', action: 'rm -rf /tmp/scratch' }), 100);
      setInterval(() => {}, 1000);
      break;
    }
    let n = 0;
    const tick = setInterval(() => {
      delta('.');
      n += 1;
      if (n === 10) {
        clearInterval(tick);
        summary('completed', '..........');
      }
    }, 100);
    break;
  }

  case 'stubborn': {
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => {});
    const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
    writeFileSync(join(dirname(LOG ?? '.'), 'tool.pid'), String(tool.pid));
    delta('working');
    setInterval(() => {}, 1000);
    break;
  }

  case 'orphan-tool': {
    const pidFile = join(dirname(LOG ?? '.'), 'tool.pid');
    const server = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
      'tool.unref();',
      `writeFileSync(${JSON.stringify(pidFile)}, String(tool.pid));`,
      'setTimeout(() => process.exit(0), 500);',
    ].join('\n');
    spawn(process.execPath, ['-e', server], { stdio: 'ignore' });
    if (process.env['FAKE_CLI_REPLY_ON_SIGINT'] === '1') {
      process.on('SIGINT', () => {
        summary('cancelled', '');
        process.exitCode = 0;
        setTimeout(() => process.exit(0), 20);
      });
    }
    delta('working');
    const quiet = Date.now() + 800;
    const beat = setInterval(() => {
      process.stderr.write(HEARTBEAT);
      if (Date.now() > quiet) clearInterval(beat);
    }, 100);
    setInterval(() => {}, 1000);
    break;
  }

  case 'lingering-server': {
    const beside = (name) => join(dirname(LOG ?? '.'), name);
    const server = [
      "const { appendFileSync, writeFileSync } = require('node:fs');",
      `writeFileSync(${JSON.stringify(beside('server.pid'))}, String(process.pid));`,
      `const stays = ${JSON.stringify(process.env['FAKE_CLI_SERVER_STAYS'] === '1')};`,
      'const parent = process.ppid;',
      'const watch = setInterval(() => {',
      '  if (stays || process.ppid === parent) return;',
      '  clearInterval(watch);',
      '  setTimeout(() => {',
      `    appendFileSync(${JSON.stringify(beside('server.log'))}, 'exited\\n');`,
      '    process.exit(0);',
      '  }, 1000);',
      '}, 50);',
    ].join('\n');
    spawn(process.execPath, ['-e', server], { stdio: 'ignore' });
    delta('working');
    setInterval(() => {}, 1000);
    break;
  }

  case 'finish-gap': {
    const pidFile = join(dirname(LOG ?? '.'), 'tool.pid');
    const server = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
      'tool.unref();',
      `writeFileSync(${JSON.stringify(pidFile)}, String(tool.pid));`,
      'setTimeout(() => process.exit(0), 500);',
    ].join('\n');
    const child = spawn(process.execPath, ['-e', server], { stdio: 'ignore' });
    delta('working');
    const beat = setInterval(() => process.stderr.write(HEARTBEAT), 100);
    child.on('exit', () => {
      clearInterval(beat);
      summary('completed', 'done');
    });
    setInterval(() => {}, 1000);
    break;
  }

  case 'signals': {
    const beside = join(dirname(LOG ?? '.'), 'signals.log');
    for (const [signal, how] of [
      ['SIGINT', process.env['FAKE_CLI_ON_SIGINT']],
      ['SIGTERM', process.env['FAKE_CLI_ON_SIGTERM']],
    ]) {
      process.on(signal, () => {
        appendFileSync(beside, `${signal}\n`);
        if (how === 'exit') process.exit(1);
        if (how === 'linger') setTimeout(() => process.exit(1), 300);
      });
    }
    let beats = Number(process.env['FAKE_CLI_HEARTBEATS'] ?? '0');
    const beat = setInterval(() => {
      if (beats <= 0) {
        clearInterval(beat);
        return;
      }
      process.stderr.write(HEARTBEAT);
      beats -= 1;
    }, 100);
    delta('working');
    setInterval(() => {}, 1000);
    break;
  }

  case 'background': {
    const pidFile = join(dirname(LOG ?? '.'), 'tool.pid');
    const launcher = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
      'tool.unref();',
      `writeFileSync(${JSON.stringify(pidFile)}, String(tool.pid));`,
      'setTimeout(() => process.exit(0), 300);',
    ].join('\n');
    const server = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      `writeFileSync(${JSON.stringify(join(dirname(LOG ?? '.'), 'server.pid'))}, String(process.pid));`,
      `spawn(process.execPath, ['-e', ${JSON.stringify(launcher)}], { stdio: 'ignore' });`,
      'setInterval(() => {}, 1000);',
    ].join('\n');
    spawn(process.execPath, ['-e', server], { stdio: 'ignore' });
    delta('working');
    const beat = setInterval(() => process.stderr.write(HEARTBEAT), 100);
    if (process.env['FAKE_CLI_HEARTBEAT_MS'] !== undefined) {
      setTimeout(() => clearInterval(beat), Number(process.env['FAKE_CLI_HEARTBEAT_MS']));
    }
    setInterval(() => {}, 1000);
    break;
  }

  case 'lifeline': {
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => {});
    delta('working');
    process.stdin.resume();
    process.stdin.on('end', () => {
      appendFileSync(join(dirname(LOG ?? '.'), 'stdin.log'), 'eof\n');
      process.stderr.write('turn 1: context canceled\n');
      process.exit(1);
    });
    setInterval(() => {}, 1000);
    break;
  }

  case 'gone': {
    process.exit(3);
    break;
  }

  case 'timing': {
    if (process.env['FAKE_CLI_FINISH'] === 'error') {
      summary('error', '');
      process.exitCode = 1;
    } else {
      delta('starting');
      process.stderr.write('fake agent lost its turn\n');
      process.exit(1);
    }
    break;
  }

  case 'unstreamed': {
    // Streams nothing at all. The answer exists only in the summary, and a card
    // reading "finished with no output" next to it would be a gateway bug.
    summary('completed', 'the whole answer, unstreamed');
    break;
  }

  case 'kanban': {
    kanbanRun();
    break;
  }

  case 'kanban-gated': {
    const first = mt('complete', { summary: 'first try' });
    // The agent's cwd is the task's workspace.
    writeFileSync('gate-ok', '');
    const second = mt('complete', { summary: 'gate fixed' });
    delta(`first: ${first.answer}\nsecond: ${second.answer}`);
    summary('completed', 'reported twice');
    break;
  }

  case 'kanban-review': {
    const shown = mt('show');
    let title = '?';
    let reason;
    try {
      const brief = JSON.parse(shown.answer);
      title = brief.task.title;
      reason = brief.rework?.reason;
    } catch {
      process.stderr.write(`mt kanban show failed: ${shown.error} ${shown.answer}\n`);
    }
    const asked = mt('review', { summary: reason === undefined ? `drafted: ${title}` : `revised (${reason}): ${title}` });
    delta(`review: ${asked.answer}`);
    summary('completed', `asked for review of ${title}`);
    break;
  }

  case 'kanban-body': {
    const shown = mt('show');
    let task = { title: '?', body: '' };
    try {
      task = JSON.parse(shown.answer).task;
    } catch {
      process.stderr.write(`mt kanban show failed: ${shown.error} ${shown.answer}\n`);
    }
    const m = /^(start-workflow|apply-dag) (\{[\s\S]*\})$/.exec(task.body ?? '');
    if (m !== null) {
      const asked = mt(m[1], JSON.parse(m[2]));
      if (LOG !== undefined) appendFileSync(join(dirname(LOG), 'asked.log'), `${asked.answer}\n`);
    }
    const done = mt('complete', { summary: `did: ${task.title}` });
    delta(`complete: ${done.answer}`);
    summary('completed', `reported on ${task.title}`);
    break;
  }

  case 'kanban-late': {
    if (prompt.includes('reminder 1 of')) {
      kanbanRun();
    } else {
      delta('Next I will report.');
      summary('completed', 'Next I will report.');
    }
    break;
  }

  case 'cron': {
    // What the turn was given to find mt by: a chat turn's, or a fire's, by its fire id.
    if (LOG !== undefined) {
      appendFileSync(
        join(dirname(LOG), 'cron-env.log'),
        `${JSON.stringify({ fire: process.env['MT_CRON_FIRE'] ?? null, path: process.env['PATH'] ?? null, marker: process.env['MT_AGENT_SESSION'] ?? null })}\n`,
      );
    }
    const add = /^cron-add (\{[\s\S]*\})$/.exec(prompt.trim());
    if (add !== null) {
      const r = spawnSync('mt', ['cron', 'add'], { input: add[1], encoding: 'utf8', timeout: 30_000 });
      delta(`added: ${r.stdout.trim()}`);
      summary('completed', 'added');
      break;
    }
    const job = /The job's prompt: (.*)/.exec(prompt)?.[1] ?? '';
    if (job.includes('SLOW')) {
      delta('working');
      setInterval(() => {}, 1_000);
      break;
    }
    const answer = job.includes('QUIET') ? '[nothing to report]' : `Fired: ${job}`;
    delta(answer);
    summary('completed', answer);
    break;
  }

  case 'wake': {
    const beside = (name) => join(dirname(LOG ?? '.'), name);
    if (process.env['MT_KANBAN_RUN'] !== undefined) {
      const shown = mt('show');
      let task = { taskId: '?', title: '?', body: '' };
      try {
        task = JSON.parse(shown.answer).task;
      } catch {
        process.stderr.write(`mt kanban show failed: ${shown.error} ${shown.answer}\n`);
      }
      // A reaction task's run (wake spec §19.5): its body is the wake's prompt. It reads the task the
      // prompt says it may lift with wake-show, lifts it with wake-unblock, logs both, and completes.
      if ((task.body ?? '').startsWith("Board update: you are this task's run")) {
        const lift = /lift it with mt kanban wake-unblock, given \{"task_id": "(k_[0-9a-z]+)"/.exec(task.body);
        let shownSource = null;
        let unblocked = null;
        if (lift !== null) {
          shownSource = mt('wake-show', { task_id: lift[1] });
          unblocked = mt('wake-unblock', { task_id: lift[1], comment: 'Speaker two is confirmed.' });
        }
        appendFileSync(beside('reaction.log'), `${JSON.stringify({ body: task.body, shown: shownSource, unblocked })}\n`);
        const done = mt('complete', { summary: lift === null ? 'nothing to lift' : `lifted ${lift[1]}` });
        delta(`complete: ${done.answer}`);
        summary('completed', 'reacted');
        break;
      }
      // A task that says BLOCK blocks on its first run only: the next, after an unblock, completes.
      if (`${task.title} ${task.body ?? ''}`.includes('BLOCK') && !existsSync(beside(`blocked-${task.taskId}`))) {
        writeFileSync(beside(`blocked-${task.taskId}`), '');
        const blocked = mt('block', { kind: 'needs_input', reason: 'Which of the two speakers is confirmed?' });
        delta(`block: ${blocked.answer}`);
        summary('completed', 'blocked');
        break;
      }
      const done = mt('complete', { summary: `did: ${task.title}` });
      delta(`complete: ${done.answer}`);
      summary('completed', `reported on ${task.title}`);
      break;
    }
    const woken = prompt.startsWith('Board update');
    let unblocked = null;
    if (woken) {
      if (prompt.includes('SLOW')) {
        const until = Date.now() + 30_000;
        while (!existsSync(beside('release')) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      const lift = /lift it with mt kanban task unblock (k_[0-9a-z]+) /.exec(prompt);
      // A task whose title says KEEP is one the agent cannot answer: it replies, and lifts nothing.
      if (lift !== null && !prompt.includes('KEEP')) {
        const r = spawnSync('mt', ['kanban', 'task', 'unblock', lift[1], 'Speaker', 'two', 'is', 'confirmed.'], { encoding: 'utf8', timeout: 30_000 });
        unblocked = { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
      }
    }
    let read;
    if (prompt.includes('SLOW venue') || prompt.includes('what is next?')) {
      const r = spawnSync('mt', ['kanban', 'task', 'list', '--json'], { encoding: 'utf8', timeout: 15_000 });
      const result = JSON.parse(r.stdout);
      read = result.ok ? 'ok' : result.code;
    }
    appendFileSync(beside('wake.log'), `${JSON.stringify({ prompt, read, token: process.env['MT_WAKE_TOKEN'] !== undefined, unblocked })}\n`);
    const answer = woken ? `Noted ${prompt.split('\n').length} lines.` : 'hello';
    delta(answer);
    summary('completed', answer);
    break;
  }

  case 'weird': {
    delta('half an answer');
    summary('interrupted_by_something_new', 'half an answer');
    break;
  }

  case 'routing': {
    const beside = (name) => join(dirname(LOG ?? '.'), name);
    const shown = mt('show');
    let view = {};
    try {
      view = JSON.parse(shown.answer);
    } catch {
      process.stderr.write(`mt kanban show failed: ${shown.error} ${shown.answer}\n`);
    }
    const task = view.task ?? {};
    const body = task.body ?? '';
    if (view.run?.kind === 'review') {
      const approved = mt('complete', { summary: 'LGTM' });
      delta(`approve: ${approved.answer}`);
      summary('completed', 'approved');
      break;
    }
    if (body.split('\n').some((l) => l.trim() === 'CRASH')) {
      delta('starting');
      process.stderr.write('fake agent is going down mid-turn\n');
      process.exit(7);
    }
    const reports = body
      .split('\n')
      .filter((l) => l.startsWith('REPORT '))
      .map((l) => JSON.parse(l.slice('REPORT '.length)));
    let answer = '';
    for (const report of reports.length > 0 ? reports : [{ summary: `did: ${task.title}` }]) {
      answer = mt('complete', report).answer;
      appendFileSync(beside('routing.log'), `${JSON.stringify({ task: task.task_id, title: task.title, report, answer })}\n`);
      let ok = false;
      try {
        ok = JSON.parse(answer).ok === true;
      } catch {
        // An answer that is no JSON is a failure: the next report is tried.
      }
      if (ok) break;
    }
    delta(`complete: ${answer}`);
    summary('completed', 'reported');
    break;
  }

  case 'staged': {
    // A board run that works a while, written at once so the gateway sees each
    // step as it comes: a tool running; once `release-1` is beside the log, the
    // tool done and a line of text; once `release-2` is, `mt kanban complete`.
    const beside = (name) => join(dirname(LOG ?? '.'), name);
    const now = (type, extra) => writeSync(1, `${JSON.stringify({ type, session_id: SESSION, message_id: 'msg_1', agent_path: '/root', ...extra })}\n`);
    const wait = (name) => {
      const until = Date.now() + 60_000;
      while (!existsSync(beside(name)) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    };
    now('tool_running', { part_id: 'prt_glob', tool: 'Glob', status: 'running' });
    wait('release-1');
    now('tool_completed', { part_id: 'prt_glob', tool: 'Glob', status: 'completed', output: 'a.txt\nb.txt' });
    now('text_delta', { part_id: 'prt_text', text: 'Found the two files.' });
    wait('release-2');
    const done = mt('complete', { summary: 'found the files' });
    now('text_delta', { part_id: 'prt_text', text: ` complete: ${done.answer}` });
    summary('completed', 'reported');
    break;
  }

  case 'hooked': {
    const hold = (name) => {
      if (process.env['FAKE_CLI_HOLD'] !== '1') return;
      const at = join(dirname(LOG ?? '.'), name);
      const until = Date.now() + 60_000;
      while (!existsSync(at) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    };
    if (prompt.includes('You ended your turn without reporting')) {
      // A nudge turn: report at once.
      const done = mt('complete', { summary: 'reported when nudged' });
      delta(`complete: ${done.answer}`);
      endTurn('Reported.', () => 'Reported.', 'reported');
      break;
    }
    todoWrite(1, [
      { content: 'Read the task', status: 'in_progress', priority: 'high', id: '1' },
      { content: 'Report on it', status: 'pending', priority: 'medium', id: '2' },
    ]);
    hold('release-1');
    todoWrite(2, [
      { content: 'Read the task', status: 'completed', priority: 'high', id: '1' },
      { content: 'Report on it', status: 'in_progress', priority: 'medium', id: '2' },
    ]);
    hold('release-2');
    delta('Next I will report.');
    let reported = false;
    endTurn(
      'Next I will report.',
      () => {
        // The same turn goes on with any message: the first time it reports, a tool call, so the next
        // stop is attempt 1 again; after that it has nothing left to do, and stops again at once.
        if (reported) return 'Reported.';
        reported = true;
        const done = mt('complete', { summary: 'reported when reminded' });
        delta(` complete: ${done.answer}`);
        return 'Reported.';
      },
      'done',
    );
    break;
  }

  default: {
    const echo = dispatchFixture ? 'dispatch test' : prompt.split('\n').at(-1) ?? '';
    delta('hello ');
    delta(`world (${echo})`);
    event('token_stats', { tokens: { cached: 0, input: 10, output: 2, reasoning: 0 } });
    summary('completed', `hello world (${echo})`);
    break;
  }
}
