import { execFileSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readAgentVersion } from '../src/cli/role.js';
import { createCliDriver, resolveExecutable, type CliDriverConfig } from '../src/driver/cli/driver.js';
import type { AgentRuntime, DriverEvent, PromptInput, StartResult } from '../src/driver/types.js';

/**
 * The CLI driver against real child processes -- one per turn, which is the whole
 * point of it.
 *
 * `tests/fakes/cli-agent.mjs` writes its argv to a log on every invocation. That
 * log is the only way to see the composed prompt and the `--session` asked for,
 * and those two *are* this driver's session handling: the provider's session
 * continued natively, or, from an agent that cannot resume, the conversation as
 * text the driver puts on the command line. With `sessions`, the fake keeps
 * sessions as bytesec 0.7.4 does (the native-resume spike).
 */

const AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));

/** Every process the driver spawns, as spawned, so a test can reach its stdin. */
const spawned = vi.hoisted(() => [] as ChildProcess[]);
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      const child = real.spawn(...args);
      spawned.push(child);
      return child;
    },
  };
});

interface Started {
  runtime: AgentRuntime;
  result: StartResult;
  cwd: string;
  /** One entry per process the driver started, in order. */
  invocations(): Invocation[];
  /** The prompts the fake's store holds for a provider session. */
  stored(id: string): { agent: string; prompts: string[] };
}

interface Invocation {
  argv: string[];
  prompt: string;
  apm: string | null;
  session: string | null;
  heartbeat: string | null;
  timing: string | null;
  lifeline: string | null;
  stdin: string;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function start(
  mode: string,
  opts: {
    replay?: PromptInput[];
    maxPromptBytes?: number;
    args?: string[];
    env?: Record<string, string>;
    /** A store for the fake's sessions, shared by every start given the same one. */
    sessions?: string;
    providerSessionId?: string | undefined;
    timing?: CliDriverConfig['timing'];
    traceError?: CliDriverConfig['traceError'];
    stuckRetryMs?: CliDriverConfig['stuckRetryMs'];
    processStarts?: CliDriverConfig['processStarts'];
    childPids?: CliDriverConfig['childPids'];
    /** A directory holding `bytesec`, run as the command, and whatever is beside it. */
    bin?: string;
  } = {},
): Promise<Started> {
  const dir = mkdtempSync(join(tmpdir(), 'mt-cli-test-'));
  const logPath = join(dir, 'invocations.log');
  const driver = createCliDriver({
    command: opts.bin === undefined ? process.execPath : join(opts.bin, 'bytesec'),
    args: opts.bin === undefined ? [AGENT] : [],
    env: {
      FAKE_CLI_MODE: mode,
      FAKE_CLI_LOG: logPath,
      ...(opts.sessions === undefined ? {} : { FAKE_CLI_SESSIONS: opts.sessions }),
    },
    ...(opts.maxPromptBytes === undefined ? {} : { maxPromptBytes: opts.maxPromptBytes }),
    ...(opts.timing === undefined ? {} : { timing: opts.timing }),
    ...(opts.traceError === undefined ? {} : { traceError: opts.traceError }),
    ...(opts.stuckRetryMs === undefined ? {} : { stuckRetryMs: opts.stuckRetryMs }),
    ...(opts.processStarts === undefined ? {} : { processStarts: opts.processStarts }),
    ...(opts.childPids === undefined ? {} : { childPids: opts.childPids }),
  });

  const started = await driver.start({
    cwd: dir,
    replay: opts.replay,
    args: opts.args,
    env: opts.env,
    providerSessionId: opts.providerSessionId,
  });

  cleanups.push(async () => {
    await started.runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    runtime: started.runtime,
    result: started.result,
    cwd: dir,
    invocations: () => {
      let raw: string;
      try {
        raw = readFileSync(logPath, 'utf8');
      } catch {
        return [];
      }
      return raw
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Invocation);
    },
    stored: (id) => {
      if (opts.sessions === undefined) throw new Error('this start keeps no sessions');
      return JSON.parse(readFileSync(join(opts.sessions, `${id}.json`), 'utf8')) as { agent: string; prompts: string[] };
    },
  };
}

/** A directory for the fake's sessions, removed after the test. */
function store(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mt-cli-sessions-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function observed(events: readonly DriverEvent[]): Extract<DriverEvent, { kind: 'session-observed' }> | undefined {
  return events.find((e): e is Extract<DriverEvent, { kind: 'session-observed' }> => e.kind === 'session-observed');
}

/** The value after a flag in an invocation's argv, before the prompt. */
function flagOf(invocation: Invocation | undefined, name: string): string | undefined {
  const argv = invocation?.argv ?? [];
  const end = argv.indexOf('--');
  const i = argv.slice(0, end === -1 ? argv.length : end).indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

async function collect(stream: AsyncIterable<DriverEvent>): Promise<DriverEvent[]> {
  const events: DriverEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function texts(events: readonly DriverEvent[]): string {
  return events
    .filter((e): e is Extract<DriverEvent, { kind: 'message-chunk' }> => e.kind === 'message-chunk')
    .map((e) => e.text)
    .join('');
}

function kinds(events: readonly DriverEvent[]): string[] {
  return events.map((e) => e.kind);
}

function said(text: string): PromptInput {
  return { text, paths: [] };
}

function errorOf(events: readonly DriverEvent[]): Extract<DriverEvent, { kind: 'error' }> | undefined {
  return events.find((e): e is Extract<DriverEvent, { kind: 'error' }> => e.kind === 'error');
}

/** Wait until `ok`, for at most `ms`. */
async function until(ok: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
}

/** A store holding one session bytesec counts as running a turn, for `tries` more tries or for good. */
function heldStore(tries: number | true): string {
  const sessions = store();
  writeFileSync(join(sessions, 'ses_stuck.json'), JSON.stringify({ agent: 'bytesec-agent', prompts: ['x'], stuck: tries }));
  return sessions;
}

/**
 * A directory with a `bytesec` that runs the fake, and beside it a
 * `bytesec-server` whose `session trace` prints what `trace` says to.
 */
function bytesecBin(trace: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mt-cli-bin-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, body: string): void => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  write('bytesec', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(AGENT)} "$@"`);
  write('bytesec-server', trace);
  return dir;
}

/** `pgrep -P`, as the driver lists children: empty for none, undefined when it cannot say. */
function pgrep(pids: readonly number[]): number[] | undefined {
  try {
    return execFileSync('pgrep', ['-P', pids.join(',')], { encoding: 'utf8' })
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch (err) {
    return (err as { status?: number }).status === 1 ? [] : undefined;
  }
}

/** SIGKILL the pid in a file beside a test's log, if there is one, and say whether it was alive. */
function reap(dir: string, name: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(dir, name), 'utf8'));
  } catch {
    return false;
  }
  const was = alive(pid);
  if (was) process.kill(pid, 'SIGKILL');
  return was;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('CLI driver: establishing a session', () => {
  it('starts without a process, and reports no provider id until a turn does', async () => {
    const s = await start('basic');
    // No process yet: there is nothing for one to hold open between turns.
    expect(s.invocations()).toEqual([]);
    // The agent mints its session's id in the first turn's process; an id made up
    // here would be stored as observed and handed back as one to resume.
    expect(s.result.providerSessionId).toBe('');
    expect(s.runtime.providerSessionId).toBe('');
    expect(s.result.mode).toBe('fresh');
  });

  it('reports replayed when there is history to carry and no session to continue', async () => {
    // The user is entitled to know the agent is working from a transcript.
    const s = await start('basic', { replay: [said('earlier')] });
    expect(s.result.mode).toBe('replayed');
  });

  it('reports a command that does not exist at start, not mid-turn', async () => {
    const driver = createCliDriver({ command: '/nonexistent/agent-binary', args: [] });
    // Failing to start leaves the session cold. The same failure discovered on the
    // first prompt looks like the agent breaking, and breaking mid-turn is what
    // quarantines a session.
    await expect(driver.start({ cwd: tmpdir() })).rejects.toThrow(/not an executable file/);
  });

  it("reads an agent's version from its --version, and nothing from a command that cannot run", () => {
    // `mt role check` asks bytesec this way (native resume); node answers `v22.…`.
    expect(readAgentVersion(process.execPath, process.env)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(readAgentVersion('/nonexistent/agent-binary', process.env)).toBeUndefined();
  });

  it('finds a bare command on PATH, and says so when it cannot', () => {
    expect(resolveExecutable('node', process.env['PATH'])).toMatch(/node/);
    expect(() => resolveExecutable('definitely-not-a-real-binary', '/usr/bin:/bin')).toThrow(
      /not found on PATH/,
    );
  });

  it('gives the agent the session environment over the configured one', async () => {
    // A run's MT_KANBAN_* variables arrive this way (spec §2.4 item 3); the
    // session's value wins, so the log lands where the start said, not the config.
    const dir = mkdtempSync(join(tmpdir(), 'mt-cli-env-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const configured = join(dir, 'configured.log');
    const fromStart = join(dir, 'from-start.log');
    const driver = createCliDriver({
      command: process.execPath,
      args: [AGENT],
      env: { FAKE_CLI_MODE: 'basic', FAKE_CLI_LOG: configured },
    });
    const { runtime } = await driver.start({ cwd: dir, env: { FAKE_CLI_LOG: fromStart } });
    cleanups.push(() => runtime.close());
    await collect(runtime.prompt(said('hello')));
    expect(readFileSync(fromStart, 'utf8')).toContain('hello');
    expect(() => readFileSync(configured, 'utf8')).toThrow();
  });
});

describe('CLI driver: a turn', () => {
  it("stays open when a turn's process ends, and is closed once close() is called", async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt(said('go')));
    expect(s.runtime.closed).toBe(false);
    await s.runtime.close();
    expect(s.runtime.closed).toBe(true);
  });

  it('normalizes the stream into driver events, ending with a terminal', async () => {
    const s = await start('basic');
    const events = await collect(s.runtime.prompt(said('go')));

    expect(kinds(events)).toEqual(['message-chunk', 'message-chunk', 'usage', 'turn-ended']);
    expect(texts(events)).toBe('hello world (go)');
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
  });

  it('passes the flags the parser and the workspace depend on', async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt(said('go')));

    const argv = s.invocations()[0]?.argv ?? [];
    // `--format json` is the parsing contract; text output would produce a turn
    // with no events at all.
    expect(argv.join(' ')).toContain('--format json');
    // The workspace is per session, so it cannot come from the configured args.
    expect(argv.join(' ')).toContain(`--dir ${s.cwd}`);
    // Unsupervised, explicitly: there is nowhere to answer a permission request.
    expect(argv).toContain('-y');
    // `--` before the prompt, or a message beginning with `-` is parsed as flags
    // and the agent prints its own help instead of answering.
    expect(argv.indexOf('--')).toBe(argv.length - 2);
  });

  it("puts a session's own arguments after the configured ones, and its environment in the agent's", async () => {
    // How a kanban run reaches its role's native agent package (plan R).
    const s = await start('basic', { args: ['--agent', 'implementer'], env: { BYTESEC_LOCAL_APM_PATH: '/pkg/a' } });
    await collect(s.runtime.prompt(said('go')));
    await collect(s.runtime.prompt(said('again')));

    // Every turn is a process, and each is given them.
    for (const { argv, apm } of s.invocations()) {
      // argv after the script: the configured args are the script itself here.
      expect(argv.slice(0, 3)).toEqual(['--agent', 'implementer', '--format']);
      expect(apm).toBe('/pkg/a');
    }
    expect(s.invocations()).toHaveLength(2);
  });

  it('gives an agent no extra arguments, and no package, when the session has none', async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt(said('go')));
    expect(s.invocations()[0]?.argv[0]).toBe('--format');
    expect(s.invocations()[0]?.apm).toBeNull();
  });

  it('maps a tool call through its states under one id', async () => {
    const s = await start('tool');
    const events = await collect(s.runtime.prompt(said('list files')));

    expect(kinds(events)).toEqual([
      'tool-call',
      'tool-call-update',
      'message-chunk',
      'turn-ended',
    ]);
    const call = events[0] as Extract<DriverEvent, { kind: 'tool-call' }>;
    const update = events[1] as Extract<DriverEvent, { kind: 'tool-call-update' }>;
    // Same id across both, or the card shows a second tool that never finishes.
    expect(call.toolCallId).toBe(update.toolCallId);
    expect(call.title).toBe('Glob');
    expect(update.status).toBe('completed');
  });

  it('drops lines it has no projection for and keeps the ones it has', async () => {
    const s = await start('noise');
    const events = await collect(s.runtime.prompt(said('go')));
    // Logger output, telemetry envelopes and a bare `[Stats]` line all share this
    // stdout. A parser that treated an unrecognized line as a fault would fail on
    // every single run.
    expect(kinds(events)).toEqual(['usage', 'turn-ended']);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
  });

  it('shows an answer that was only ever summarized', async () => {
    const s = await start('unstreamed');
    const events = await collect(s.runtime.prompt(said('go')));
    // The answer exists; it just never arrived as deltas. Rendering "finished with
    // no output" next to a summary holding the whole reply would be our bug.
    expect(texts(events)).toBe('the whole answer, unstreamed');
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
  });

  it('sends attachments as paths, never as bytes', async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt({ text: 'look', paths: ['/tmp/a.png'] }));
    expect(s.invocations()[0]?.prompt).toContain('/tmp/a.png');
  });

  it('refuses a second concurrent prompt instead of interleaving two turns', async () => {
    const s = await start('hang');
    const first = s.runtime.prompt(said('one'));
    expect(() => s.runtime.prompt(said('two'))).toThrow(/already in flight/);

    await s.runtime.cancel();
    await collect(first);
  });
});

describe('CLI driver: continuity', () => {
  it('carries the previous turn into the next one, fenced', async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt(said('remember pickle')));
    await collect(s.runtime.prompt(said('what did I say?')));

    const second = s.invocations()[1]?.prompt ?? '';
    // There is no resume, so continuity is text or it is nothing.
    expect(second).toContain('remember pickle');
    expect(second).toContain('hello world (remember pickle)');
    expect(second).toContain('what did I say?');
    // Fenced with a per-runtime nonce, and every quoted line prefixed, so a user
    // cannot type a line that closes the transcript or attributes their own words
    // to the agent.
    expect(second).toMatch(/--- transcript-[0-9a-f]{8} ---/);
    expect(second).toContain('> remember pickle');
  });

  it('says nothing about a conversation that has not happened yet', async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt(said('first thing')));
    // A first turn with no history is the prompt and nothing else. A transcript
    // header over an empty transcript is context the agent has to read past.
    expect(s.invocations()[0]?.prompt).toBe('first thing');
  });

  it('carries replayed prompts, and does not invent answers for them', async () => {
    const s = await start('basic', { replay: [said('asked before')] });
    await collect(s.runtime.prompt(said('asking now')));

    const prompt = s.invocations()[0]?.prompt ?? '';
    expect(prompt).toContain('> asked before');
    // The log has the answers, but `StartOptions.replay` carries prompts only, and
    // the driver is not allowed its own idea of history.
    expect(prompt).not.toContain('you replied');
  });

  it('drops the oldest turns rather than the message being answered', async () => {
    // Sized so the third turn can carry one exchange and not two.
    const s = await start('basic', { maxPromptBytes: 440 });
    await collect(s.runtime.prompt(said('first turn here')));
    await collect(s.runtime.prompt(said('second turn here')));
    await collect(s.runtime.prompt(said('third')));

    const third = s.invocations()[2]?.prompt ?? '';
    expect(third).toContain('third');
    // The recent turn is what "and the other one?" points at; keeping the head and
    // dropping the tail would strand the pronoun.
    expect(third).toContain('second turn here');
    expect(third).not.toContain('first turn here');
  });

  it('refuses a message too large for a command line before starting anything', async () => {
    const s = await start('basic', { maxPromptBytes: 500 });
    const events = await collect(s.runtime.prompt(said('z'.repeat(600))));

    expect(kinds(events)).toEqual(['error', 'turn-ended']);
    const error = events[0] as Extract<DriverEvent, { kind: 'error' }>;
    expect(error.message).toContain('command line');
    // Nothing about retrying makes the message shorter.
    expect(error.retryable).toBe(false);
    // Failed, not ambiguous: it never reached the agent, so nothing is unclear.
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'failed' });
    expect(s.invocations()).toEqual([]);
  });
});

describe('CLI driver: native resume', () => {
  it('reads the id the agent writes, and reports it with how the turn reached the conversation', async () => {
    const s = await start('basic', { sessions: store() });
    const events = await collect(s.runtime.prompt(said('remember pickle')));

    // Before the terminal, so the core stores it with the turn still open.
    expect(kinds(events)).toEqual(['message-chunk', 'message-chunk', 'usage', 'session-observed', 'turn-ended']);
    const seen = observed(events);
    expect(seen?.providerSessionId).toMatch(/^ses_fake_/);
    expect(seen?.mode).toBe('fresh');
    expect(s.runtime.providerSessionId).toBe(seen?.providerSessionId);
    // A first turn asks for no session, and is told where to write the one it ran in.
    const [first] = s.invocations();
    expect(first?.session).toBeNull();
    // The id file is the driver's own, outside the workspace, and gone once read.
    const idFile = flagOf(first, '--session-id-file') ?? '';
    expect(idFile.startsWith(s.cwd)).toBe(false);
    expect(existsSync(idFile)).toBe(false);
  });

  it('continues that session on the next turn, sending only the new message', async () => {
    const s = await start('basic', { sessions: store() });
    const first = observed(await collect(s.runtime.prompt(said('remember pickle'))));
    const events = await collect(s.runtime.prompt(said('what did I say?')));

    const second = s.invocations()[1];
    expect(second?.session).toBe(first?.providerSessionId);
    // No transcript: the provider's session holds the conversation.
    expect(second?.prompt).toBe('what did I say?');
    expect(observed(events)).toEqual({
      kind: 'session-observed',
      providerSessionId: first?.providerSessionId,
      mode: 'resumed',
    });
    expect(s.stored(first?.providerSessionId ?? '').prompts).toEqual(['remember pickle', 'what did I say?']);
  });

  it('starts from a session observed before, and says so, without the transcript', async () => {
    // A restart, an idle eviction or a rework's seed (spec §2.4 item 5).
    const sessions = store();
    const before = await start('basic', { sessions });
    const id = observed(await collect(before.runtime.prompt(said('remember pickle'))))?.providerSessionId;

    const s = await start('basic', { sessions, providerSessionId: id, replay: [said('remember pickle')] });
    expect(s.result).toEqual({ providerSessionId: id, mode: 'resumed' });
    await collect(s.runtime.prompt(said('what did I say?')));
    expect(s.invocations()[0]?.session).toBe(id);
    expect(s.invocations()[0]?.prompt).toBe('what did I say?');
  });

  it('never hands back an id it stored before it could resume', async () => {
    // A session from before native resume holds `cli:<nonce>`, which names a runtime.
    const s = await start('basic', { sessions: store(), providerSessionId: 'cli:1a2b3c4d', replay: [said('asked before')] });
    expect(s.result).toEqual({ providerSessionId: '', mode: 'replayed' });
    const events = await collect(s.runtime.prompt(said('asking now')));
    expect(s.invocations()[0]?.session).toBeNull();
    expect(s.invocations()[0]?.prompt).toContain('> asked before');
    expect(observed(events)?.mode).toBe('replayed');
  });

  it('keeps the session of a turn that failed, and continues it on the next', async () => {
    // The provider's session holds what the failed turn did; a transcript holds only what was said.
    const s = await start('error', { sessions: store() });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(kinds(events)).toEqual(['session-observed', 'error', 'turn-ended']);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'failed' });

    await collect(s.runtime.prompt(said('again')));
    expect(s.invocations()[1]?.session).toBe(observed(events)?.providerSessionId);
  });

  it('keeps the session of a cancelled turn', async () => {
    const s = await start('hang', { sessions: store() });
    const iterator = s.runtime.prompt(said('forever'))[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: 'message-chunk' });
    await s.runtime.cancel();
    const rest: DriverEvent[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) break;
      rest.push(next.value);
    }
    expect(kinds(rest)).toEqual(['session-observed', 'turn-ended']);
    expect(rest.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'cancelled' });
    expect(s.runtime.providerSessionId).toMatch(/^ses_fake_/);
  });

  it('reports nothing for a resumed turn that printed no typed event, and goes on continuing the session', async () => {
    // Given --session, the id file only echoes it: the agent's own events are the evidence.
    const sessions = store();
    const before = await start('basic', { sessions });
    const id = observed(await collect(before.runtime.prompt(said('remember pickle'))))?.providerSessionId;

    const s = await start('unstreamed', { sessions, providerSessionId: id });
    const events = await collect(s.runtime.prompt(said('what did I say?')));
    expect(kinds(events)).toEqual(['message-chunk', 'turn-ended']);
    expect(s.runtime.providerSessionId).toBe(id);
    await collect(s.runtime.prompt(said('and now?')));
    expect(s.invocations()[1]?.session).toBe(id);
  });

  it('ends a turn failed, saying why, when it cannot make the directory for the id', async () => {
    const s = await start('basic', { sessions: store() });
    const saved = process.env['TMPDIR'];
    process.env['TMPDIR'] = join(s.cwd, 'no-such-directory');
    let events: DriverEvent[];
    try {
      events = await collect(s.runtime.prompt(said('go')));
    } finally {
      if (saved === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = saved;
    }
    expect(kinds(events)).toEqual(['error', 'turn-ended']);
    expect((events[0] as Extract<DriverEvent, { kind: 'error' }>).message).toMatch(/^could not make a directory for the agent's session id: /);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'failed' });
    expect(s.invocations()).toEqual([]);
  });
});

describe('CLI driver: when the agent will not resume', () => {
  it('runs the turn again with the transcript when the agent refuses the session, in the same turn', async () => {
    const s = await start('basic', { sessions: store(), providerSessionId: 'ses_gone', replay: [said('asked before')] });
    const events = await collect(s.runtime.prompt(said('asking now')));

    // One turn, completed: the refusal started nothing, so nothing ran twice.
    expect(kinds(events)).toEqual(['message-chunk', 'message-chunk', 'usage', 'session-observed', 'turn-ended']);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    const [refused, replayed] = s.invocations();
    expect(s.invocations()).toHaveLength(2);
    expect(refused?.session).toBe('ses_gone');
    expect(refused?.prompt).toBe('asking now');
    expect(replayed?.session).toBeNull();
    expect(replayed?.prompt).toContain('> asked before');
    const seen = observed(events);
    expect(seen?.mode).toBe('replayed');
    expect(seen?.providerSessionId).not.toBe('ses_gone');
    expect(seen?.detail).toBe(
      'provider session ses_gone could not be resumed (persistence: session not found), so the conversation was replayed',
    );

    // The new session is the one continued from now on.
    await collect(s.runtime.prompt(said('and now')));
    expect(s.invocations()[2]?.session).toBe(seen?.providerSessionId);
    expect(s.invocations()[2]?.prompt).toBe('and now');
  });

  it('says a refused session with no history to carry started a new conversation', async () => {
    const s = await start('basic', { sessions: store(), providerSessionId: 'ses_gone' });
    const seen = observed(await collect(s.runtime.prompt(said('hello'))));
    expect(seen?.mode).toBe('fresh');
    expect(seen?.detail).toBe(
      'provider session ses_gone could not be resumed (persistence: session not found), so this turn started a new conversation',
    );
  });

  it('takes a session made as another agent for refused', async () => {
    // bytesec keeps a session's agent: resumed as another, it exits before the turn.
    const sessions = store();
    const writer = await start('basic', { sessions, args: ['--agent', 'writer'] });
    const id = observed(await collect(writer.runtime.prompt(said('draft it'))))?.providerSessionId;

    const s = await start('basic', { sessions, args: ['--agent', 'editor'], providerSessionId: id });
    const events = await collect(s.runtime.prompt(said('edit it')));
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    expect(s.invocations()).toHaveLength(2);
    expect(observed(events)?.detail).toContain('(unknown agent: writer)');
  });

  it('stops resuming an agent that answers --session with another session', async () => {
    // bytesec 0.7.2 did: the turn ran, but not in the conversation it was asked to continue.
    const s = await start('basic', { sessions: store(), env: { FAKE_CLI_RESUME: 'ignore' } });
    const first = observed(await collect(s.runtime.prompt(said('remember pickle'))));
    const second = observed(await collect(s.runtime.prompt(said('what did I say?'))));
    expect(s.invocations()[1]?.session).toBe(first?.providerSessionId);
    expect(second?.mode).toBe('fresh');
    expect(second?.detail).toBe(
      `asked to continue provider session ${first?.providerSessionId ?? ''}, the agent ran in ` +
        `${second?.providerSessionId ?? ''} instead, so later turns carry the conversation as a transcript`,
    );

    await collect(s.runtime.prompt(said('and now?')));
    const third = s.invocations()[2];
    expect(third?.session).toBeNull();
    expect(third?.prompt).toContain('> remember pickle');
  });

  it('takes the session a resumed run ran in from its events, not from the id file', async () => {
    // bytesec writes back the id it was given even when it does not continue it.
    const s = await start('basic', { sessions: store(), env: { FAKE_CLI_RESUME: 'echo' } });
    const first = observed(await collect(s.runtime.prompt(said('remember pickle'))));
    const second = observed(await collect(s.runtime.prompt(said('what did I say?'))));
    expect(s.invocations()[1]?.session).toBe(first?.providerSessionId);
    expect(second?.mode).toBe('fresh');
    expect(second?.providerSessionId).toMatch(/^ses_fake_/);
    expect(second?.providerSessionId).not.toBe(first?.providerSessionId);
    expect(s.runtime.providerSessionId).toBe(second?.providerSessionId);
    await collect(s.runtime.prompt(said('and now?')));
    expect(s.invocations()[2]?.session).toBeNull();
  });

  it('takes the first resumable session a resumed run names, past one it could not resume', async () => {
    // One event naming an id no driver could hand back does not hide the session the rest name.
    const s = await start('basic', { sessions: store(), env: { FAKE_CLI_RESUME: 'echo', FAKE_CLI_FIRST_ID: 'cli:abc' } });
    const first = observed(await collect(s.runtime.prompt(said('remember pickle'))));
    const second = observed(await collect(s.runtime.prompt(said('what did I say?'))));
    expect(s.invocations()[1]?.session).toBe(first?.providerSessionId);
    expect(second?.providerSessionId).toMatch(/^ses_fake_/);
    expect(second?.providerSessionId).not.toBe(first?.providerSessionId);
    expect(second?.mode).toBe('fresh');
  });

  it('does not take a run that printed anything for refused, whatever stderr says', async () => {
    const s = await start('basic', { sessions: store(), providerSessionId: 'ses_gone', env: { FAKE_CLI_REFUSAL: 'noisy' } });
    const events = await collect(s.runtime.prompt(said('hello')));
    expect(s.invocations()).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });

  it('takes only the last line of stderr for a refusal', async () => {
    const s = await start('basic', { sessions: store(), providerSessionId: 'ses_gone', env: { FAKE_CLI_REFUSAL: 'trailing' } });
    const events = await collect(s.runtime.prompt(said('hello')));
    expect(s.invocations()).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });

  it('does not run a refused turn again once it is cancelled', async () => {
    const s = await start('basic', { sessions: store(), providerSessionId: 'ses_gone', env: { FAKE_CLI_REFUSAL: 'slow' } });
    const turn = collect(s.runtime.prompt(said('hello')));
    // The fake ignores the stop, and refuses as it would have, exit 1 and all:
    // only the cancel says not to run the turn again. Until it has started:
    for (let i = 0; i < 200 && s.invocations().length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    await s.runtime.cancel();
    const events = await turn;
    expect(events).toEqual([{ kind: 'turn-ended', terminal: 'cancelled' }]);
    expect(s.invocations()).toHaveLength(1);
  });

  it('does not run a resumed turn again when it fails after starting', async () => {
    // Only a refusal before the turn is safe to run again; a crash is the turn's own outcome.
    const sessions = store();
    const before = await start('basic', { sessions });
    const id = observed(await collect(before.runtime.prompt(said('remember pickle'))))?.providerSessionId;

    const s = await start('crash', { sessions, providerSessionId: id });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(s.invocations()).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
    expect(observed(events)?.mode).toBe('resumed');
  });
});

describe('CLI driver: things going wrong', () => {
  it('hands over the reason a turn failed, from stderr', async () => {
    const s = await start('error');
    const events = await collect(s.runtime.prompt(said('go')));

    expect(kinds(events)).toEqual(['error', 'turn-ended']);
    const error = events[0] as Extract<DriverEvent, { kind: 'error' }>;
    // `finish: "error"` carries no message. Without this the user reads "the agent
    // failed" and has nowhere to go.
    expect(error.message).toContain('no such model');
    // The agent's own logger writes to the same stream; its unrelated shutdown
    // notice is not the reason this turn failed.
    expect(error.message).not.toContain('tce-shutdown');
    expect(error.retryable).toBe(true);
    // It ran and failed. That is a different thing from not knowing what happened.
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'failed' });
  });

  it('reports an exit with no terminal as ambiguous, with the stderr tail', async () => {
    const s = await start('crash');
    const events = await collect(s.runtime.prompt(said('go')));

    expect(kinds(events)).toEqual(['message-chunk', 'error', 'turn-ended']);
    const error = events[1] as Extract<DriverEvent, { kind: 'error' }>;
    expect(error.message).toContain('going down mid-turn');
    expect(error.message).toContain('code 7');
    // Ambiguous, not failed: the process is gone, so whether it acted on the prompt
    // first is exactly what cannot be established.
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });

  it('does not guess at a terminal it does not recognize', async () => {
    const s = await start('weird');
    const events = await collect(s.runtime.prompt(said('go')));
    // "We do not know how this ended" is a distinct state from success and from
    // failure, and it is the one that gates quarantine.
    expect(events.at(-1)).toEqual({
      kind: 'turn-ended',
      terminal: 'ambiguous',
      detail: 'unrecognized finish "interrupted_by_something_new"',
    });
  });

  it('stops an agent that asks for permission rather than leaving it waiting', async () => {
    const s = await start('permission');
    const events = await collect(s.runtime.prompt(said('delete things')));

    // `-y` exists so this cannot happen, but if a version asks anyway there is no
    // channel to answer on, and the process would wait for an answer that can never
    // arrive. Stopping it beats a turn that hangs until something else notices.
    expect(kinds(events)).toEqual(['message-chunk', 'error', 'turn-ended']);
    const error = events[1] as Extract<DriverEvent, { kind: 'error' }>;
    expect(error.message).toContain('no way to answer');
    expect(error.retryable).toBe(false);
    // It had started acting, and we killed it partway.
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });
});

describe('CLI driver: the session of a turn stopped for asking permission', () => {
  it('reports the session a new run wrote, and continues it on the next turn', async () => {
    const s = await start('permission', { sessions: store() });
    const events = await collect(s.runtime.prompt(said('delete things')));
    expect(kinds(events)).toEqual(['message-chunk', 'session-observed', 'error', 'turn-ended']);
    expect(observed(events)).toMatchObject({ providerSessionId: expect.stringMatching(/^ses_fake_/), mode: 'fresh' });
    expect(s.runtime.providerSessionId).toBe(observed(events)?.providerSessionId);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });

    await collect(s.runtime.prompt(said('again')));
    expect(s.invocations()[1]?.session).toBe(observed(events)?.providerSessionId);
  });

  it('reports the session a resumed run streamed, not the id file', async () => {
    const sessions = store();
    const before = await start('basic', { sessions });
    const id = observed(await collect(before.runtime.prompt(said('remember pickle'))))?.providerSessionId;

    const s = await start('permission', { sessions, providerSessionId: id });
    const events = await collect(s.runtime.prompt(said('delete things')));
    expect(observed(events)).toEqual({ kind: 'session-observed', providerSessionId: id, mode: 'resumed' });
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });

  it('reports a resumed run that streamed another session as having left it', async () => {
    const s = await start('permission', { sessions: store(), env: { FAKE_CLI_RESUME: 'echo' } });
    const first = observed(await collect(s.runtime.prompt(said('one'))));
    const second = observed(await collect(s.runtime.prompt(said('two'))));
    expect(s.invocations()[1]?.session).toBe(first?.providerSessionId);
    expect(second?.mode).toBe('fresh');
    expect(second?.providerSessionId).not.toBe(first?.providerSessionId);
  });
});

describe('CLI driver: stopping', () => {
  it('ends a cancelled turn as cancelled, not as an error', async () => {
    const s = await start('hang');
    const stream = s.runtime.prompt(said('forever'));
    const iterator = stream[Symbol.asyncIterator]();
    // Wait until the process is actually streaming, so the cancel has something to
    // interrupt rather than racing the spawn.
    expect((await iterator.next()).value).toMatchObject({ kind: 'message-chunk' });

    await s.runtime.cancel();

    const rest: DriverEvent[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) break;
      rest.push(next.value);
    }
    // Killing is the only cancel available, so whatever the agent had already done
    // stands. Cancellation is a terminal, not a deletion.
    expect(rest).toEqual([{ kind: 'turn-ended', terminal: 'cancelled' }]);
  });

  it('closes a turn that is still open when the runtime goes away', async () => {
    const s = await start('hang');
    const stream = s.runtime.prompt(said('forever'));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();

    await s.runtime.close();

    const rest: DriverEvent[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) break;
      rest.push(next.value);
    }
    // Closing is a decision of ours. Reporting the process we killed as ambiguous
    // would quarantine a session over our own shutdown.
    expect(rest).toEqual([
      { kind: 'turn-ended', terminal: 'cancelled', detail: 'runtime closed' },
    ]);
  });

  it('is safe to close twice', async () => {
    const s = await start('basic');
    await s.runtime.close();
    await expect(s.runtime.close()).resolves.toBeUndefined();
  });

  it('refuses a prompt after close instead of spawning one more process', async () => {
    const s = await start('basic');
    await s.runtime.close();
    expect(() => s.runtime.prompt(said('go'))).toThrow(/closed/);
    expect(s.invocations()).toEqual([]);
  });
});

describe('CLI driver: a server that stops answering', () => {
  it('stops a turn whose heartbeat stops, once it has had one, and says so', async () => {
    const s = await start('heartbeat-stop', { timing: { heartbeatMs: 300 } });
    const began = Date.now();
    const events = await collect(s.runtime.prompt(said('go')));

    expect(Date.now() - began).toBeLessThan(5_000);
    expect(kinds(events)).toEqual(['message-chunk', 'error', 'turn-ended']);
    const error = errorOf(events);
    expect(error?.message).toMatch(/^the agent's server stopped answering \(no heartbeat for \d+ s\), so the turn was stopped/);
    expect(error?.retryable).toBe(true);
    // It had started, and we stopped it partway.
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });

  it('does not take a process that exited by itself, while the stop looked at its processes, for stopped', async () => {
    const s = await start('heartbeat-exit', {
      timing: { heartbeatMs: 300 },
      processStarts: async (pids) => {
        await new Promise((r) => setTimeout(r, 600));
        return new Map(pids.map((p) => [p, 'then']));
      },
    });
    const message = errorOf(await collect(s.runtime.prompt(said('go'))))?.message;
    expect(message).toContain('agent process exited (code 7)');
    expect(message).not.toContain('stopped answering');
  });

  it('lets a turn that writes nothing on stdout run on while its heartbeat keeps coming', async () => {
    // Each heartbeat is split across two writes, so only a line put back together counts.
    const s = await start('heartbeat-quiet', { timing: { heartbeatMs: 300 } });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(errorOf(events)).toBeUndefined();
    expect(texts(events)).toBe('quietly done');
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
  });

  it('never stops an agent that writes no heartbeat at all', async () => {
    const s = await start('hang', { timing: { heartbeatMs: 100 } });
    let ended = false;
    const turn = collect(s.runtime.prompt(said('go'))).finally(() => {
      ended = true;
    });
    await new Promise((r) => setTimeout(r, 700));
    expect(ended).toBe(false);
    await s.runtime.cancel();
    expect((await turn).at(-1)).toEqual({ kind: 'turn-ended', terminal: 'cancelled' });
  });

  it("leaves the next turn's process alone once a turn with a heartbeat has stopped for permission", async () => {
    const s = await start('ask-once', { timing: { heartbeatMs: 300 } });
    const first = await collect(s.runtime.prompt(said('delete things')));
    expect(errorOf(first)?.message).toContain('permission');
    expect(first.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
    // The second runs for a second with no heartbeat, so only a timer left from
    // the first could stop it.
    const events = await collect(s.runtime.prompt(said('again')));
    expect(errorOf(events)).toBeUndefined();
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
  });
});

describe('CLI driver: why a turn failed, from bytesec', () => {
  const timing = (...records: unknown[]): Record<string, string> => ({ FAKE_CLI_TIMING: JSON.stringify(records) });

  it("gives a model call's error, with its attempt, for a turn that ended without finishing", async () => {
    const s = await start('timing', {
      env: timing(
        { phase: 'model.request.start', attempt: 3, fields: {} },
        { phase: 'model.request.error', attempt: 3, fields: { error: '429 Too Many Requests' } },
        { phase: 'turn.end', fields: { finish: 'error' } },
        { phase: 'run.end', fields: {} },
      ),
    });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(errorOf(events)?.message).toBe(
      'agent process exited (code 1) without finishing the turn: 429 Too Many Requests (attempt 3)',
    );
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });

  it("gives the turn's own error over a model call's", async () => {
    const s = await start('timing', {
      env: timing(
        { phase: 'model.request.error', attempt: 1, fields: { error: 'overloaded' } },
        { phase: 'turn.error', fields: { error: 'context deadline exceeded' } },
      ),
    });
    const message = errorOf(await collect(s.runtime.prompt(said('go'))))?.message;
    expect(message).toContain(': context deadline exceeded');
    expect(message).not.toContain('overloaded');
  });

  it('reads only the end of a long log, and skips lines that are not its records', async () => {
    const s = await start('timing', {
      env: timing(
        { phase: 'turn.error', fields: { error: 'too early to be read' } },
        300,
        'not a record',
        { phase: 'model.request.error', attempt: 2, fields: { error: 'connection reset' } },
        '{"phase":"turn.error","fields":{"error":42}}',
      ),
    });
    const message = errorOf(await collect(s.runtime.prompt(said('go'))))?.message;
    expect(message).toContain(': connection reset (attempt 2)');
    expect(message).not.toContain('too early');
  });

  it('keeps the stderr reason when the log has none', async () => {
    const s = await start('timing', { env: timing({ phase: 'turn.end', fields: { finish: 'error' } }) });
    expect(errorOf(await collect(s.runtime.prompt(said('go'))))?.message).toContain('fake agent lost its turn');
  });

  it('gives the reason for a failed turn whose stderr says nothing', async () => {
    const s = await start('timing', {
      env: { FAKE_CLI_FINISH: 'error', ...timing({ phase: 'turn.error', fields: { error: 'provider returned 500' } }) },
    });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(errorOf(events)?.message).toBe('the agent reported a failed turn: provider returned 500');
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'failed' });
  });

  it("reads only this run's records, not those a bytesec run by a tool wrote there", async () => {
    const s = await start('timing', {
      sessions: store(),
      env: timing(
        { phase: 'model.request.error', attempt: 2, fields: { error: 'ours' } },
        { phase: 'turn.error', session_id: 'ses_a_tools_own', fields: { error: 'theirs' } },
      ),
    });
    const message = errorOf(await collect(s.runtime.prompt(said('go'))))?.message;
    expect(message).toContain(': ours (attempt 2)');
    expect(message).not.toContain('theirs');
  });

  it('takes the session of the first run.start for its own when it knows no other', async () => {
    const s = await start('timing', {
      env: timing(
        { phase: 'run.start', session_id: 'ses_first', fields: {} },
        { phase: 'model.request.error', session_id: 'ses_first', attempt: 1, fields: { error: 'ours' } },
        { phase: 'turn.error', session_id: 'ses_later', fields: { error: 'theirs' } },
      ),
    });
    const message = errorOf(await collect(s.runtime.prompt(said('go'))))?.message;
    expect(message).toContain(': ours (attempt 1)');
    expect(message).not.toContain('theirs');
  });

  it("gives the model call's error, not the context canceled its own stop made bytesec log", async () => {
    const asked: string[] = [];
    const s = await start('heartbeat-stop', {
      sessions: store(),
      timing: { heartbeatMs: 300 },
      traceError: (id) => {
        asked.push(id);
        return Promise.resolve(undefined);
      },
      env: timing({ phase: 'model.request.error', attempt: 5, fields: { error: 'upstream timeout' } }),
    });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(errorOf(events)?.message).toMatch(/so the turn was stopped: upstream timeout \(attempt 5\)$/);
    expect(asked).toEqual([]);
  });

  it("asks bytesec's trace why, for a heartbeat stop the log does not explain", async () => {
    const asked: string[] = [];
    const s = await start('heartbeat-stop', {
      sessions: store(),
      timing: { heartbeatMs: 300 },
      traceError: (id) => {
        asked.push(id);
        return Promise.resolve('RuntimeOwnerLostError: the runtime owner stopped');
      },
    });
    const events = await collect(s.runtime.prompt(said('go')));
    const id = observed(events)?.providerSessionId;
    expect(id).toMatch(/^ses_fake_/);
    expect(asked).toEqual([id]);
    expect(errorOf(events)?.message).toMatch(/so the turn was stopped: RuntimeOwnerLostError: the runtime owner stopped$/);
  });

  it('does not ask the trace when the log explains a heartbeat stop, or for a turn the heartbeat did not stop', async () => {
    const asked: string[] = [];
    const traceError = (id: string): Promise<string | undefined> => {
      asked.push(id);
      return Promise.resolve('should not be asked');
    };
    const stopped = await start('heartbeat-stop', {
      sessions: store(),
      timing: { heartbeatMs: 300 },
      traceError,
      env: timing({ phase: 'model.request.error', attempt: 5, fields: { error: 'stream idle' } }),
    });
    const message = errorOf(await collect(stopped.runtime.prompt(said('go'))))?.message;
    expect(message).toMatch(/so the turn was stopped: stream idle \(attempt 5\)$/);

    const crashed = await start('crash', { sessions: store(), traceError });
    await collect(crashed.runtime.prompt(said('go')));
    expect(asked).toEqual([]);
  });

  it("reads bytesec-server's trace beside the command, taking only the errors since the attempt began", async () => {
    // The shape bytesec-server 0.7.4 prints: a turn starts with a `User Input`
    // span, and its messages carry no role, but a time.
    const trace = (messages: unknown[]): string =>
      `cat <<'JSON'\n${JSON.stringify({ id: 'trace_ses_x', name: 'Session Trace - x', input: 'go', metadata: {}, messages })}\nJSON\necho noise >&2`;
    const before = new Date(Date.now() - 60_000).toISOString();
    // Later than the attempt's start, whenever it starts in this test.
    const after = new Date(Date.now() + 60_000).toISOString();
    const input = (prompt: string, at: string): unknown => ({
      id: `msg_in_${prompt}`,
      type: 'SPAN',
      name: 'User Input',
      input: prompt,
      metadata: { v2: { projectionVersion: 1, turnId: `v2t_${prompt}` } },
      startTime: at,
      endTime: at,
      parts: [{ type: 'text', output: prompt }],
    });
    const response = (at: string, error?: { name: string; message: string }): unknown => ({
      id: 'msg_out',
      type: 'GENERATION',
      name: 'AI Response',
      startTime: at,
      ...(error === undefined ? {} : { error }),
      tokenUsage: {},
      metadata: { model: {} },
    });
    const lost = { name: 'RuntimeOwnerLostError', message: 'The runtime owner stopped after committing an accepted model call.' };
    const old = { name: 'OldError', message: 'an earlier turn' };
    const reason = async (messages: unknown[]): Promise<string | undefined> => {
      const s = await start('heartbeat-stop', { sessions: store(), timing: { heartbeatMs: 300 }, bin: bytesecBin(trace(messages)) });
      return errorOf(await collect(s.runtime.prompt(said('go'))))?.message;
    };

    // An error since the attempt began is its own.
    expect(await reason([input('go', before), response(before, old), input('go', after), response(after, lost)])).toMatch(
      /so the turn was stopped: RuntimeOwnerLostError: The runtime owner stopped after committing an accepted model call\.$/,
    );

    // The same words sent again, but this turn not in the trace yet: the error is an earlier turn's.
    const resent = await reason([input('go', before), response(before, lost)]);
    expect(resent).not.toContain('RuntimeOwnerLostError');
    expect(resent).toContain('`bytesec-server session trace ses_fake_');

    // Messages with no time are no evidence either way.
    expect(await reason([{ type: 'GENERATION', name: 'AI Response', error: lost }])).not.toContain('RuntimeOwnerLostError');
  });

  it('names where to look when nothing says why, and survives a trace that throws', async () => {
    const s = await start('heartbeat-stop', {
      sessions: store(),
      timing: { heartbeatMs: 300 },
      traceError: () => {
        throw new Error('no trace here');
      },
    });
    const events = await collect(s.runtime.prompt(said('go')));
    const id = observed(events)?.providerSessionId ?? '';
    expect(errorOf(events)?.message).toContain(`\`bytesec-server session trace ${id}\` may say why`);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });
});

describe('CLI driver: what bytesec is asked for', () => {
  it('asks for a heartbeat, a timing log in the attempt\'s own directory, and the stdin lifeline', async () => {
    const s = await start('basic');
    await collect(s.runtime.prompt(said('go')));
    const [run] = s.invocations();
    expect(run?.heartbeat).toBe('10s');
    expect(run?.lifeline).toBe('stdin');
    expect(run?.timing).toMatch(/mt-session-id-[^/]+\/timing\.ndjson$/);
    // A pipe the driver holds, not /dev/null.
    expect(['pipe', 'socket']).toContain(run?.stdin);
    // Removed with the id file once the turn is over.
    expect(existsSync(run?.timing ?? '')).toBe(false);
  });

  it("leaves each to the operator's or the session's value, and reads no timing log it did not place", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mt-cli-timing-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const theirs = join(dir, 'theirs.ndjson');
    const log = join(dir, 'invocations.log');
    const driver = createCliDriver({
      command: process.execPath,
      args: [AGENT],
      env: { FAKE_CLI_MODE: 'timing', FAKE_CLI_LOG: log, BYTESEC_DEBUG_MEMORY_LOG_INTERVAL: '2s' },
    });
    const { runtime } = await driver.start({
      cwd: dir,
      env: {
        BYTESEC_TIMING_LOG: theirs,
        BYTESEC_PARENT_LIFELINE: 'none',
        FAKE_CLI_TIMING: JSON.stringify([{ phase: 'turn.error', fields: { error: 'from their log' } }]),
      },
    });
    cleanups.push(() => runtime.close());
    const events = await collect(runtime.prompt(said('go')));
    const run = JSON.parse(readFileSync(log, 'utf8').trim()) as Invocation;
    expect(run.heartbeat).toBe('2s');
    expect(run.timing).toBe(theirs);
    expect(run.lifeline).toBe('none');
    expect(readFileSync(theirs, 'utf8')).toContain('from their log');
    // Theirs, and kept: the reason is the stderr one.
    expect(errorOf(events)?.message).toContain('fake agent lost its turn');
  });

  it("closes the agent's stdin when its turn is stopped, which ends a turn held open by it", async () => {
    // Ignores SIGINT and SIGTERM: only the end of stdin ends it inside the grace.
    const s = await start('lifeline', { timing: { interruptGraceMs: 20_000, killGraceMs: 20_000 } });
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: 'message-chunk' });
    // Held open while the turn runs.
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(join(s.cwd, 'stdin.log'))).toBe(false);

    const began = Date.now();
    await s.runtime.cancel();
    const rest: DriverEvent[] = [];
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) rest.push(next.value);
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(rest).toEqual([{ kind: 'turn-ended', terminal: 'cancelled' }]);
    expect(readFileSync(join(s.cwd, 'stdin.log'), 'utf8')).toBe('eof\n');
  });

  it('closes it when the runtime is closed', async () => {
    const s = await start('lifeline', { timing: { interruptGraceMs: 20_000, killGraceMs: 20_000 } });
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    await iterator.next();
    await s.runtime.close();
    const rest: DriverEvent[] = [];
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual([{ kind: 'turn-ended', terminal: 'cancelled', detail: 'runtime closed' }]);
    expect(readFileSync(join(s.cwd, 'stdin.log'), 'utf8')).toBe('eof\n');
  });

  it('raises nothing when an agent exits before its stdin is used', async () => {
    const raised: unknown[] = [];
    const record = (err: unknown): void => {
      raised.push(err);
    };
    process.on('uncaughtException', record);
    cleanups.push(() => {
      process.off('uncaughtException', record);
    });
    const s = await start('gone');
    for (let i = 0; i < 5; i += 1) {
      const events = await collect(s.runtime.prompt(said('go')));
      expect(errorOf(events)?.message).toContain('code 3');
      expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
      // What a write to the closed pipe would raise: with no listener, it throws.
      const stdin = spawned.at(-1)?.stdin;
      expect(stdin).toBeDefined();
      expect(() => stdin?.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(raised).toEqual([]);
  });
});

describe('CLI driver: stopping a process', () => {
  const signals = (s: Started): string => {
    try {
      return readFileSync(join(s.cwd, 'signals.log'), 'utf8');
    } catch {
      return '';
    }
  };

  async function cancelled(s: Started): Promise<number> {
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: 'message-chunk' });
    const began = Date.now();
    await s.runtime.cancel();
    const rest: DriverEvent[] = [];
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual([{ kind: 'turn-ended', terminal: 'cancelled' }]);
    return Date.now() - began;
  }

  it('asks with SIGINT first, and sends nothing more to an agent that ends on it', async () => {
    const s = await start('signals', {
      env: { FAKE_CLI_ON_SIGINT: 'linger' },
      timing: { interruptGraceMs: 1_000, killGraceMs: 10_000 },
    });
    await cancelled(s);
    expect(signals(s)).toBe('SIGINT\n');
  });

  it('sends SIGTERM to an agent that ignores SIGINT, and no SIGKILL to one that ends on it', async () => {
    const s = await start('signals', {
      env: { FAKE_CLI_ON_SIGTERM: 'exit' },
      timing: { interruptGraceMs: 200, killGraceMs: 20_000 },
    });
    expect(await cancelled(s)).toBeLessThan(5_000);
    expect(signals(s)).toBe('SIGINT\nSIGTERM\n');
  });

  it('kills the tool an agent was running when the agent has to be killed outright', async () => {
    const s = await start('stubborn', { timing: { interruptGraceMs: 100, killGraceMs: 200 } });
    await cancelled(s);

    // In a process group of its own, as bytesec runs a tool: the agent's SIGKILL
    // alone would leave it running, adopted by init.
    const pid = Number(readFileSync(join(s.cwd, 'tool.pid'), 'utf8'));
    await until(() => !alive(pid), 2_000);
    const left = alive(pid);
    // Not left behind by a failing test either.
    if (left) process.kill(pid, 'SIGKILL');
    expect(left).toBe(false);
  });

  it('kills the tool a dead server left to init, once its heartbeat has stopped', async () => {
    const s = await start('orphan-tool', { timing: { heartbeatMs: 300, surveyMs: 50, leftGraceMs: 200 } });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(errorOf(events)?.message).toContain("the agent's server stopped answering");

    const pid = Number(readFileSync(join(s.cwd, 'tool.pid'), 'utf8'));
    await until(() => !alive(pid), 2_000);
    const left = alive(pid);
    if (left) process.kill(pid, 'SIGKILL');
    expect(left).toBe(false);
  });

  it('kills the tool a dead server left to init on a cancel too', async () => {
    // The heartbeat has not stopped the turn yet, but the server is gone.
    const s = await start('orphan-tool', { timing: { heartbeatMs: 10_000, surveyMs: 50, interruptGraceMs: 100, killGraceMs: 200, leftGraceMs: 200 } });
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    await iterator.next();
    await until(() => existsSync(join(s.cwd, 'tool.pid')));
    // Past the server's exit, with looks taken while the tool was under it.
    await new Promise((r) => setTimeout(r, 700));
    await s.runtime.cancel();
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next());
    const pid = Number(readFileSync(join(s.cwd, 'tool.pid'), 'utf8'));
    await until(() => !alive(pid), 2_000);
    const left = alive(pid);
    if (left) process.kill(pid, 'SIGKILL');
    expect(left).toBe(false);
  });

  it('leaves a process the agent started in the background alone on a cancel, once it has left the tree', async () => {
    // The server is alive and answering: one it let go of, as `npm run dev &`, is not the stop's to end.
    const s = await start('background', { timing: { heartbeatMs: 10_000, surveyMs: 50, interruptGraceMs: 100, killGraceMs: 200, leftGraceMs: 200 } });
    cleanups.push(() => {
      reap(s.cwd, 'server.pid');
    });
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    await iterator.next();
    await until(() => existsSync(join(s.cwd, 'tool.pid')));
    // Seen under the launcher, which then exits, leaving it to init.
    await new Promise((r) => setTimeout(r, 600));
    await s.runtime.cancel();
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next());
    const pid = Number(readFileSync(join(s.cwd, 'tool.pid'), 'utf8'));
    await new Promise((r) => setTimeout(r, 300));
    const left = alive(pid);
    if (left) process.kill(pid, 'SIGKILL');
    expect(left).toBe(true);
  });

  it('takes a stop whose look at the processes fails for unknown, not for a server gone', async () => {
    // The server is alive; only the listing at the stop fails, which must not read as no children.
    let failing = false;
    const s = await start('background', {
      timing: { heartbeatMs: 10_000, surveyMs: 50, interruptGraceMs: 100, killGraceMs: 200, leftGraceMs: 200 },
      childPids: (pids) => Promise.resolve(failing ? undefined : pgrep(pids)),
    });
    cleanups.push(() => {
      reap(s.cwd, 'server.pid');
    });
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    await iterator.next();
    await until(() => existsSync(join(s.cwd, 'tool.pid')));
    await new Promise((r) => setTimeout(r, 600));
    failing = true;
    await s.runtime.cancel();
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next());
    await new Promise((r) => setTimeout(r, 300));
    expect(reap(s.cwd, 'tool.pid')).toBe(true);
  });

  it('does not take the end of a finished turn for a server that died', async () => {
    // At a turn's end the server exits before the agent; a close in that gap is not a dead server's.
    const s = await start('finish-gap', { timing: { heartbeatMs: 10_000, surveyMs: 50, interruptGraceMs: 100, killGraceMs: 200 } });
    const turn = collect(s.runtime.prompt(said('go')));
    await until(() => existsSync(join(s.cwd, 'tool.pid')));
    // Past the server's exit and the finish line after it.
    await new Promise((r) => setTimeout(r, 900));
    await s.runtime.close();
    expect((await turn).at(-1)).toEqual({ kind: 'turn-ended', terminal: 'cancelled', detail: 'runtime closed' });
    await new Promise((r) => setTimeout(r, 300));
    expect(reap(s.cwd, 'tool.pid')).toBe(true);
  });

  it("does not let the agent's reply to a heartbeat stop narrow it or say how it ended", async () => {
    // Answers SIGINT with a `cancelled` finish line, after its server has gone.
    const s = await start('orphan-tool', {
      env: { FAKE_CLI_REPLY_ON_SIGINT: '1' },
      timing: { heartbeatMs: 300, surveyMs: 50, leftGraceMs: 200 },
    });
    const events = await collect(s.runtime.prompt(said('go')));
    expect(errorOf(events)?.message).toContain("the agent's server stopped answering");
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
    const pid = Number(readFileSync(join(s.cwd, 'tool.pid'), 'utf8'));
    await until(() => !alive(pid), 2_000);
    expect(reap(s.cwd, 'tool.pid')).toBe(false);
  });

  it('measures the heartbeat by a clock that does not jump when the machine wakes', async () => {
    // The server is alive; the wall clock leaps an hour, as after sleep, and the
    // cancel comes before the next heartbeat.
    const s = await start('background', { env: { FAKE_CLI_HEARTBEAT_MS: '800' }, timing: { heartbeatMs: 10_000, surveyMs: 50, interruptGraceMs: 100, killGraceMs: 200, leftGraceMs: 200 } });
    cleanups.push(() => {
      reap(s.cwd, 'server.pid');
    });
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    await iterator.next();
    await until(() => existsSync(join(s.cwd, 'tool.pid')));
    await new Promise((r) => setTimeout(r, 1_000));
    const real = Date.now.bind(Date);
    const leap = vi.spyOn(Date, 'now').mockImplementation(() => real() + 3_600_000);
    try {
      await s.runtime.cancel();
      for (let next = await iterator.next(); next.done !== true; next = await iterator.next());
    } finally {
      leap.mockRestore();
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(reap(s.cwd, 'tool.pid')).toBe(true);
  });

  it('lets a server that ends by itself after the agent end, rather than killing it', async () => {
    const s = await start('lingering-server', { timing: { interruptGraceMs: 5_000, killGraceMs: 10_000, leftGraceMs: 3_000 } });
    cleanups.push(() => {
      reap(s.cwd, 'server.pid');
    });
    await cancelled(s);
    // It ended a second after the agent, by itself, inside the wait.
    expect(readFileSync(join(s.cwd, 'server.log'), 'utf8')).toBe('exited\n');
  });

  it('kills a server still running once the wait after the agent ended is over', async () => {
    const s = await start('lingering-server', {
      env: { FAKE_CLI_SERVER_STAYS: '1' },
      timing: { interruptGraceMs: 5_000, killGraceMs: 10_000, leftGraceMs: 1_000 },
    });
    cleanups.push(() => {
      reap(s.cwd, 'server.pid');
    });
    const took = await cancelled(s);
    // The wait was had: not killed at once.
    expect(took).toBeGreaterThanOrEqual(900);
    const pid = Number(readFileSync(join(s.cwd, 'server.pid'), 'utf8'));
    await until(() => !alive(pid), 2_000);
    expect(alive(pid)).toBe(false);
  });

  it('sends one SIGINT when a heartbeat stop comes while a cancel is under way', async () => {
    const s = await start('signals', {
      env: { FAKE_CLI_HEARTBEATS: '3', FAKE_CLI_ON_SIGTERM: 'exit' },
      timing: { heartbeatMs: 300, interruptGraceMs: 1_500, killGraceMs: 10_000 },
    });
    const iterator = s.runtime.prompt(said('go'))[Symbol.asyncIterator]();
    await iterator.next();
    // After the heartbeats, before their stop would come.
    await new Promise((r) => setTimeout(r, 350));
    await s.runtime.cancel();
    const rest: DriverEvent[] = [];
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual([{ kind: 'turn-ended', terminal: 'cancelled' }]);
    expect(signals(s)).toBe('SIGINT\nSIGTERM\n');
  });

  it('kills no process noted earlier whose pid now names another', async () => {
    // Every look says each process started at another time, as a reused pid would.
    let looks = 0;
    const s = await start('stubborn', {
      timing: { interruptGraceMs: 100, killGraceMs: 200 },
      processStarts: (pids) => {
        looks += 1;
        return Promise.resolve(new Map(pids.map((p) => [p, `start ${String(looks)}`])));
      },
    });
    await cancelled(s);
    const pid = Number(readFileSync(join(s.cwd, 'tool.pid'), 'utf8'));
    await new Promise((r) => setTimeout(r, 300));
    const left = alive(pid);
    if (left) process.kill(pid, 'SIGKILL');
    expect(looks).toBeGreaterThan(1);
    expect(left).toBe(true);
  });
});

describe('CLI driver: a session bytesec still counts as running', () => {
  it('continues the session once the hold has cleared, after a wait, with only the new message', async () => {
    const s = await start('basic', {
      sessions: heldStore(1),
      providerSessionId: 'ses_stuck',
      replay: [said('asked before')],
      stuckRetryMs: [300, 20, 20],
    });
    const began = Date.now();
    const events = await collect(s.runtime.prompt(said('asking now')));
    expect(Date.now() - began).toBeGreaterThanOrEqual(300);

    expect(errorOf(events)).toBeUndefined();
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    const runs = s.invocations();
    expect(runs.map((r) => r.session)).toEqual(['ses_stuck', 'ses_stuck']);
    expect(runs[1]?.prompt).toBe('asking now');
    expect(observed(events)).toEqual({ kind: 'session-observed', providerSessionId: 'ses_stuck', mode: 'resumed' });
  });

  it('runs the turn in a new session with the transcript when the session is still held after every retry', async () => {
    const s = await start('basic', {
      sessions: heldStore(true),
      providerSessionId: 'ses_stuck',
      replay: [said('asked before')],
      env: { FAKE_CLI_REFUSAL: 'noisy' },
      stuckRetryMs: [20, 20, 20],
    });
    const events = await collect(s.runtime.prompt(said('asking now')));

    // A typed line nobody shows came first each time; nothing was shown, so nothing ran.
    expect(errorOf(events)).toBeUndefined();
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    const runs = s.invocations();
    expect(runs.map((r) => r.session)).toEqual(['ses_stuck', 'ses_stuck', 'ses_stuck', 'ses_stuck', null]);
    expect(runs[4]?.prompt).toContain('> asked before');
    const seen = observed(events);
    expect(seen?.mode).toBe('replayed');
    expect(seen?.providerSessionId).not.toBe('ses_stuck');
    expect(seen?.detail).toBe(
      'provider session ses_stuck is held by a turn the agent still counts as running (activity state conflict), ' +
        'still after 3 more tries, so the conversation was replayed',
    );

    // The new session is the one continued from now on.
    await collect(s.runtime.prompt(said('and now')));
    expect(s.invocations()[5]?.session).toBe(seen?.providerSessionId);
  });

  it("does not run a held session's turn again once it has shown anything", async () => {
    const s = await start('basic', {
      sessions: heldStore(true),
      providerSessionId: 'ses_stuck',
      env: { FAKE_CLI_REFUSAL: 'spoken' },
      stuckRetryMs: [20],
    });
    const events = await collect(s.runtime.prompt(said('asking now')));
    expect(s.invocations()).toHaveLength(1);
    expect(errorOf(events)?.message).toContain('activity state conflict');
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'ambiguous' });
  });

  it('takes a session for held only when the conflict is the last line', async () => {
    const s = await start('basic', {
      sessions: heldStore(true),
      providerSessionId: 'ses_stuck',
      env: { FAKE_CLI_REFUSAL: 'trailing' },
      stuckRetryMs: [20],
    });
    await collect(s.runtime.prompt(said('asking now')));
    expect(s.invocations()).toHaveLength(1);
  });

  it("does not run a held session's turn again once it is cancelled", async () => {
    const s = await start('basic', {
      sessions: heldStore(true),
      providerSessionId: 'ses_stuck',
      env: { FAKE_CLI_REFUSAL: 'slow' },
      stuckRetryMs: [20],
    });
    const turn = collect(s.runtime.prompt(said('hello')));
    // As for a refused session: the fake ignores the stop and still exits 1 with
    // the conflict, so only the cancel says not to run the turn again.
    await until(() => s.invocations().length > 0);
    await s.runtime.cancel();
    expect(await turn).toEqual([{ kind: 'turn-ended', terminal: 'cancelled' }]);
    expect(s.invocations()).toHaveLength(1);
  });

  it('ends the wait at once on a cancel, starting nothing more', async () => {
    const s = await start('basic', { sessions: heldStore(true), providerSessionId: 'ses_stuck', stuckRetryMs: [20_000] });
    const turn = collect(s.runtime.prompt(said('hello')));
    await until(() => s.invocations().length > 0);
    // Past the refusal, into the wait.
    await new Promise((r) => setTimeout(r, 300));
    const began = Date.now();
    await s.runtime.cancel();
    expect(await turn).toEqual([{ kind: 'turn-ended', terminal: 'cancelled' }]);
    expect(Date.now() - began).toBeLessThan(2_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(s.invocations()).toHaveLength(1);
  });

  it('ends the wait at once on a close', async () => {
    const s = await start('basic', { sessions: heldStore(true), providerSessionId: 'ses_stuck', stuckRetryMs: [20_000] });
    const turn = collect(s.runtime.prompt(said('hello')));
    await until(() => s.invocations().length > 0);
    await new Promise((r) => setTimeout(r, 300));
    await s.runtime.close();
    expect(await turn).toEqual([{ kind: 'turn-ended', terminal: 'cancelled', detail: 'runtime closed' }]);
    expect(s.invocations()).toHaveLength(1);
  });
});
