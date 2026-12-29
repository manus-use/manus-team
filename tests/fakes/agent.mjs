#!/usr/bin/env node
/**
 * A fake ACP agent, spoken by hand over stdio.
 *
 * Written against the wire format rather than the SDK's agent helper on purpose.
 * The driver's job is to survive real agents, and real agents are other people's
 * processes: they exit mid-turn, refuse to initialize, advertise capabilities they
 * do not have, and send updates the gateway has no projection for. A cooperative
 * in-process double cannot produce any of those.
 *
 * Behaviour is chosen by `FAKE_AGENT_MODE`:
 *
 *   basic       stream two message chunks and a tool call, then end_turn
 *   permission  ask for permission, report the option that came back
 *   permission-always  the same, offering reject_always before reject_once
 *   permission-allow-only  the same, offering no reject option at all
 *   refusal     end the turn with stopReason `refusal`
 *   silent      write to stderr, send no updates, and report end_turn anyway
 *   banner-only write to stderr at start-up only, then an empty end_turn
 *   noise       send updates the gateway has no projection for, then end_turn
 *   hang        never answer the prompt until `session/cancel` arrives
 *   crash       exit mid-turn without answering
 *   resume      advertise `sessionCapabilities.resume`
 *   load        advertise `loadSession` only
 *   refuse-resume  advertise both, as TRAE CLI does, and refuse both with an
 *               error, as TRAE CLI refuses a session id it cannot read
 *   die-on-resume  advertise resume, and exit instead of answering it
 *   refuse-resume-only  advertise both, refuse resume, accept load
 *   stray       before a basic turn, send an update and a permission request
 *               for another session
 *   bad-init    reject `initialize`, having written to stderr first
 *
 * Beside the mode, for the approval posture (the ACP supervision spec §7):
 *
 *   FAKE_AGENT_REPORTED_MODE  the mode each `session/new` reports, as a `mode`
 *               config option and as `modes`: none when unset or `none`
 *   FAKE_AGENT_CLOSE  `yes` advertises `sessionCapabilities.close`; `refuse`
 *               advertises it and answers `session/close` with an error;
 *               `silent` advertises it and never answers; `die` advertises
 *               it and exits, unanswered, on `session/close`. Unset, it is not
 *               advertised, and `session/close` is still answered
 *   FAKE_AGENT_STDERR  written to stderr at start-up
 *   FAKE_AGENT_RESUMED_MODE  a mode `session/resume` and `session/load`
 *               answer with, as `session/new` does; none when unset
 *   FAKE_AGENT_RESUME_NULL  `yes` answers `session/resume` and `session/load`
 *               with a `null` result, which some agents send
 *   FAKE_AGENT_NEW  `refuse` answers every `session/new` with an error; `die`
 *               exits, unanswered, on it. Unset, it is answered as above
 *   FAKE_AGENT_MODE_UPDATE  an unprompted `config_option_update` to
 *               FAKE_AGENT_UPDATE_TO (`bypass_permissions`): `turn` during a
 *               basic turn, after its first update; `between` 50 ms after a
 *               basic turn ends; `start` for the session concerned before
 *               answering `session/new`, `session/resume` or `session/load`.
 *               With `turn` or `between`, `after-switch` is logged 200 ms
 *               after the update, and SIGTERM is ignored, so only an
 *               immediate kill keeps the agent from going on
 *
 * Each `session/new` mints its own id: `FAKE_AGENT_SESSION_ID` (`sess_fake_1`)
 * the first time, then that id with `_2`, `_3` and so on.
 *
 * Every method it handles is appended to `FAKE_AGENT_LOG` as one JSON line, which
 * is how a test observes what the driver actually called -- including the replayed
 * prompts, whose output the driver deliberately discards. A session's `_meta` and
 * `systemPrompt`, when the driver sends them, are logged with its method.
 */

import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const MODE = process.env['FAKE_AGENT_MODE'] ?? 'basic';
const LOG = process.env['FAKE_AGENT_LOG'];
const SESSION_ID = process.env['FAKE_AGENT_SESSION_ID'] ?? 'sess_fake_1';
const REPORTED_MODE = process.env['FAKE_AGENT_REPORTED_MODE'] ?? 'none';
const CLOSE = process.env['FAKE_AGENT_CLOSE'];
const RESUMED_MODE = process.env['FAKE_AGENT_RESUMED_MODE'] ?? 'none';
const RESUME_NULL = process.env['FAKE_AGENT_RESUME_NULL'] === 'yes';
const NEW = process.env['FAKE_AGENT_NEW'];
const MODE_UPDATE = process.env['FAKE_AGENT_MODE_UPDATE'];
const UPDATE_TO = process.env['FAKE_AGENT_UPDATE_TO'] ?? 'bypass_permissions';
/** The session being served: a new one's, or the one resumed or loaded. */
let current = SESSION_ID;
/** How many sessions `session/new` has made, so each gets its own id. */
let made = 0;

if (process.env['FAKE_AGENT_STDERR'] !== undefined) process.stderr.write(`${process.env['FAKE_AGENT_STDERR']}\n`);
// An agent acting without approvals need not stop when asked: only SIGKILL stops this one.
if (MODE_UPDATE === 'turn' || MODE_UPDATE === 'between') process.on('SIGTERM', () => record({ method: 'sigterm' }));

/** Set while a prompt is in flight, so `session/cancel` has something to answer. */
let pendingPrompt = null;
let nextId = 1000;
const inflight = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function record(entry) {
  if (LOG === undefined) return;
  appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

/** A session method's `_meta` and `systemPrompt`, for its log line, only when sent. */
function sessionFields(params) {
  return {
    ...(params._meta === undefined ? {} : { _meta: params._meta }),
    ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
    ...(params.additionalDirectories === undefined ? {} : { additionalDirectories: params.additionalDirectories }),
  };
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function failure(id, message, data) {
  send({ jsonrpc: '2.0', id, error: { code: -32603, message, ...(data === undefined ? {} : { data }) } });
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

/** Send a request to the client and resolve when its response comes back. */
function request(method, params) {
  const id = nextId++;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve, reject) => {
    inflight.set(id, { resolve, reject });
  });
}

function update(update) {
  notify('session/update', { sessionId: current, update });
}

/** The unprompted mode update, for `sessionId`, as TRAE CLI announces a mode change. */
function switchMode(sessionId) {
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [
        { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: UPDATE_TO, options: [{ value: UPDATE_TO, name: UPDATE_TO }] },
      ],
    },
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A mode as a session's response gives it: a `mode` config option and `modes`, or nothing for none. */
function modeFields(mode) {
  if (mode === 'none') return {};
  return {
    modes: { currentModeId: mode, availableModes: [{ id: mode, name: mode }] },
    configOptions: [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] },
    ],
  };
}

function capabilities() {
  const caps = modeCapabilities();
  if (CLOSE === undefined) return caps;
  return { ...caps, sessionCapabilities: { ...(caps.sessionCapabilities ?? {}), close: {} } };
}

function modeCapabilities() {
  switch (MODE) {
    case 'resume':
      // The shape the driver probes for: `sessionCapabilities.resume != null`.
      return { sessionCapabilities: { resume: {} } };
    case 'load':
      return { loadSession: true };
    case 'refuse-resume':
    case 'refuse-resume-only':
      return { loadSession: true, sessionCapabilities: { resume: {} } };
    case 'die-on-resume':
      return { sessionCapabilities: { resume: {} } };
    default:
      return {};
  }
}

async function runPrompt(id, params) {
  const text = (params.prompt ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const links = (params.prompt ?? [])
    .filter((block) => block.type === 'resource_link')
    .map((block) => block.uri);
  record({ method: 'session/prompt', text, links });

  pendingPrompt = id;

  if (MODE === 'cron-dispatch' && text.startsWith('schedule fixture')) {
    const { spawnSync } = await import('node:child_process');
    const turn = /--turn (t_[a-z0-9]+)/.exec(text)?.[1];
    const invoke = (...args) => {
      const r = spawnSync('mt', ['cron', ...args, '--json'], { encoding: 'utf8', input: '', timeout: 15_000 });
      return r.stdout ? JSON.parse(r.stdout) : { status: r.status };
    };
    const add = () => invoke('add', 'every 1h', 'worker', 'Check the schedule', '--name', 'Hourly', '--turn', turn ?? 'stale');
    const created = add();
    const id = created.job_id ?? 'c_missing';
    record({ method: 'owner-cron', hint: !!turn, created, retry: add(), show: invoke('show', id),
      stale: invoke('run', id, '--turn', 't_previous'),
      pause: invoke('pause', id, '--turn', turn ?? 'stale'), resume: invoke('resume', id, '--turn', turn ?? 'stale'),
      start: invoke('run', id, '--turn', turn ?? 'stale') });
  }

  if (MODE === 'chat-grants' || MODE === 'cron-grants') {
    const { createConnection } = await import('node:net');
    const token = process.env.MT_KANBAN_CHAT_TOKEN;
    const ask = (request) => new Promise((resolve, reject) => {
      const peer = createConnection(process.env.MT_KANBAN_SOCKET);
      let answer = '';
      peer.on('connect', () => peer.write(JSON.stringify({ token, ...request }) + '\n'));
      peer.setEncoding('utf8').on('data', (chunk) => answer += chunk);
      peer.on('error', reject);
      peer.on('end', () => resolve(JSON.parse(answer)));
    });
    if (MODE === 'cron-grants' && process.env.MT_CRON_TOKEN) {
      const token = process.env.MT_CRON_TOKEN;
      const listing = await ask({ cron: 'list', token, input: {} });
      const input = { job_id: listing.jobs?.[0]?.job_id };
      record({
        method: 'cron-reads', listing,
        status: await ask({ cron: 'status', token, input }),
        write: await ask({ cron: 'pause', token, input }),
      });
    }
    record({
      method: 'agent-grants', channel: process.env.MT_CHAT_CHANNEL, hasBotSecret: !!process.env.MT_TELEGRAM_BOT_TOKEN,
      cron: !!process.env.MT_CRON_TOKEN, wake: !!process.env.MT_WAKE_TOKEN,
      read: !!token && (await ask({ chat_read: 'board list', args: [] })).ok,
      dispatch: !!token && (await ask({ chat_dispatch: 'workflow start', args: ['test', '--turn', 'fake'] })).ok,
    });
  }

  if (MODE === 'stray') {
    notify('session/update', {
      sessionId: 'sess_other',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stray ' } },
    });
    const response = await request('session/request_permission', {
      sessionId: 'sess_other',
      toolCall: { toolCallId: 'tc_stray', title: 'touch /tmp/stray', status: 'pending' },
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    });
    record({ method: 'stray-permission-outcome', outcome: response?.outcome?.outcome });
  }

  switch (MODE) {
    case 'crash':
      process.stderr.write('fake agent is going down mid-turn\n');
      process.exit(7);
      return;

    case 'hang':
      // Answered only by `session/cancel`.
      return;

    case 'refusal':
      pendingPrompt = null;
      result(id, { stopReason: 'refusal' });
      return;

    case 'banner-only':
      // Wrote at start-up, said nothing during the turn. The banner is still in
      // the ring buffer, and quoting it would blame the credentials for this.
      pendingPrompt = null;
      result(id, { stopReason: 'end_turn' });
      return;

    case 'silent':
      // Fails internally, says nothing, and reports success anyway. A real agent
      // does this when its configured model does not exist.
      process.stderr.write('ProviderModelNotFoundError: no such model "big-pickle"\n');
      pendingPrompt = null;
      result(id, { stopReason: 'end_turn' });
      return;

    case 'noise':
      update({
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'compact', description: 'compact the context' }],
      });
      update({ sessionUpdate: 'usage_update', used: 1200, size: 200000 });
      pendingPrompt = null;
      result(id, { stopReason: 'end_turn' });
      return;

    case 'permission':
    case 'permission-always':
    case 'permission-allow-only': {
      const options = {
        permission: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
        'permission-always': [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny-always', name: 'Always deny', kind: 'reject_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
        'permission-allow-only': [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
      }[MODE];
      const mcp = process.env['FAKE_CODEX_MCP'] === 'yes';
      if (mcp) {
        options.push({ optionId: 'persist', name: 'Always', kind: 'allow_always' });
        update({
          sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'manus_team: mt_agent', status: 'in_progress',
          rawInput: { server: 'manus_team', tool: 'mt_agent', arguments: { argv: ['kanban', 'workflow', 'start', 'demo', '--turn', 'private'] } },
        });
      }
      const response = await request('session/request_permission', {
        sessionId: current,
        toolCall: { toolCallId: 'tc_1', ...(mcp ? {} : { title: 'rm -rf /tmp/scratch' }), status: 'pending' },
        options,
      });
      const outcome = response?.outcome?.outcome;
      record({ method: 'permission-outcome', outcome, optionId: response?.outcome?.optionId });
      pendingPrompt = null;
      if (outcome === 'cancelled') {
        result(id, { stopReason: 'cancelled' });
        return;
      }
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `picked:${response.outcome.optionId}` },
      });
      result(id, { stopReason: 'end_turn' });
      return;
    }

    default:
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      if (MODE_UPDATE === 'turn') {
        switchMode(current);
        await sleep(200);
        record({ method: 'after-switch' });
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_1',
        title: `read ${links[0] ?? 'nothing'}`,
        status: 'in_progress',
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_1',
        status: 'completed',
      });
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `world (${text})` },
      });
      pendingPrompt = null;
      result(id, { stopReason: 'end_turn' });
      if (MODE_UPDATE === 'between') {
        setTimeout(() => {
          switchMode(current);
          setTimeout(() => record({ method: 'after-switch' }), 200);
        }, 50);
      }
      return;
  }
}

async function handle(message) {
  // A response to something we asked the client.
  if (message.id !== undefined && message.method === undefined) {
    const waiting = inflight.get(message.id);
    inflight.delete(message.id);
    if (waiting === undefined) return;
    if (message.error !== undefined) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
    return;
  }

  const { id, method, params } = message;

  switch (method) {
    case 'initialize':
      record({ method, initialMode: process.env.INITIAL_AGENT_MODE });
      if (MODE === 'banner-only') {
        process.stderr.write('Authenticated as: someone (via OIDC)\n');
      }
      if (MODE === 'bad-init') {
        process.stderr.write('fake agent cannot initialize: no credentials\n');
        failure(id, 'initialize refused');
        return;
      }
      result(id, {
        protocolVersion: params.protocolVersion,
        ...(process.env.FAKE_CODEX === 'yes' ? {
          agentInfo: { name: '@agentclientprotocol/codex-acp', version: '2.18.0' },
          agentCapabilities: {
            ...capabilities(),
            sessionCapabilities: {
              ...capabilities().sessionCapabilities, close: {},
              ...(process.env.FAKE_CODEX_OMIT === 'prompt' ? {} : { systemPrompt: {} }),
              ...(process.env.FAKE_CODEX_OMIT === 'skills' ? {} : { additionalDirectories: {} }),
            },
          },
        } : { agentCapabilities: capabilities() }),
      });
      return;

    case 'session/new':
      record({ method, cwd: params.cwd, ...sessionFields(params) });
      if (NEW === 'die') process.exit(3);
      if (NEW === 'refuse') {
        failure(id, 'cannot make a session');
        return;
      }
      made += 1;
      current = made === 1 ? SESSION_ID : `${SESSION_ID}_${made}`;
      if (MODE_UPDATE === 'start') switchMode(current);
      result(id, { sessionId: current, ...modeFields(REPORTED_MODE) });
      return;

    case 'session/resume':
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
      if (MODE_UPDATE === 'start') switchMode(params.sessionId);
      if (MODE === 'die-on-resume') process.exit(3);
      if (MODE === 'refuse-resume' || MODE === 'refuse-resume-only') {
        failure(id, 'Internal error');
        return;
      }
      current = params.sessionId;
      result(id, RESUME_NULL ? null : modeFields(RESUMED_MODE));
      return;

    case 'session/load':
      record({ method, sessionId: params.sessionId, ...sessionFields(params) });
      if (MODE_UPDATE === 'start') switchMode(params.sessionId);
      if (MODE === 'refuse-resume') {
        failure(id, 'Resource not found', { details: 'no thread ses_from_another_agent' });
        return;
      }
      current = params.sessionId;
      result(id, RESUME_NULL ? null : modeFields(RESUMED_MODE));
      return;

    case 'session/prompt':
      await runPrompt(id, params);
      return;

    case 'session/cancel':
      record({ method });
      if (pendingPrompt !== null) {
        const id = pendingPrompt;
        pendingPrompt = null;
        result(id, { stopReason: 'cancelled' });
      }
      return;

    case 'session/close':
      record({ method, sessionId: params.sessionId });
      if (CLOSE === 'silent') return;
      if (CLOSE === 'die') process.exit(3);
      if (CLOSE === 'refuse') {
        failure(id, 'cannot close');
        return;
      }
      result(id, {});
      return;

    default:
      record({ method: `unhandled:${String(method)}` });
      if (id !== undefined) failure(id, `unimplemented: ${String(method)}`);
      return;
  }
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handle(message);
});

// Stdin closing means the client is gone. Nothing left to answer.
lines.on('close', () => {
  process.exit(0);
});
