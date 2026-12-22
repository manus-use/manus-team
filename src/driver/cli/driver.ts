import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Readable, Writable } from 'node:stream';
import type {
  AgentRuntime,
  Driver,
  DriverEvent,
  PromptInput,
  StartMode,
  StartOptions,
  StartResult,
} from '../types.js';
import type { TurnTerminal } from '../../types.js';
import { buildEnv } from '../env.js';
import { isResumableProviderId } from '../../provider-id.js';

/**
 * The CLI driver: one process per *turn*, driven by argv, read back as NDJSON.
 *
 * This exists because an agent's ACP server can be broken while its command line
 * works perfectly. ACP is the primary driver and stays that way -- it is the only
 * one that can carry a permission request, and the only one that keeps a session
 * alive between turns. This is the fallback for when it is unavailable, and it is
 * a genuinely worse thing. Three properties are worth knowing before choosing it:
 *
 * 1. **No approvals.** The command line has no permission protocol: the agent
 *    never asks, it just acts. So this driver can never emit a
 *    `permission-request`, the `operate` tier stops gating tool use, and approval
 *    cards stop appearing. That is not a limitation to work around -- it is a
 *    security posture, which is why `agent.unsupervised` has to be written down
 *    in the config before this driver will load at all.
 * 2. **Resume per process.** Each turn is a fresh process, which continues the
 *    provider's own session: the driver reads the id the agent writes to
 *    `--session-id-file` and passes it back as `--session` on the next turn, which
 *    then carries only the new message. When the agent refuses the id, the turn is
 *    run again with the conversation composed into the prompt as a transcript --
 *    `resume: native -> replay`, the one degrade this layer sanctions -- which
 *    recovers what was *said* but not the tool state behind it.
 * 3. **No cooperative cancel.** Cancelling means killing the process, so work
 *    already done stands.
 *
 * The wire format below is ByteSec's `run --format json` stream, verified against
 * 0.7.2 rather than inferred, and its sessions against 0.7.4 (the native-resume spike).
 * Everything specific to it -- the flag spellings, the event names, the stderr
 * of a refused session -- stops at this file, in the same way ACP stops at
 * `../acp`.
 */

export interface CliDriverConfig {
  command: string;
  /**
   * Leading arguments, from `agent.args`: the subcommand and any model choice.
   * The driver appends the flags it depends on for parsing.
   */
  args: readonly string[];
  /** Injected at spawn. Where credentials go; never a file in the workspace. */
  env?: Readonly<Record<string, string>>;
  /** Test seam. See MAX_PROMPT_BYTES. */
  maxPromptBytes?: number;
  /** Test seam: the watchdog's and the stop's timings, in milliseconds. See `Timing`. */
  timing?: Partial<Timing>;
  /**
   * Test seam: why bytesec says a session's last turn failed, from its local
   * trace. See `traceError`.
   */
  traceError?: (sessionId: string) => Promise<string | undefined>;
  /** Test seam: the waits before a held session is tried again. See STUCK_RETRY_MS. */
  stuckRetryMs?: readonly number[];
  /**
   * Test seam: when each of `pids` started, or undefined when that cannot be
   * told. See `startTimes`.
   */
  processStarts?: (pids: readonly number[]) => Promise<Map<number, string> | undefined>;
  /**
   * Test seam: the pids whose parent is one of `pids`, or undefined when that
   * cannot be told. See `childPids`.
   */
  childPids?: (pids: readonly number[]) => Promise<number[] | undefined>;
}

/** How long the driver waits on an agent before it stops it, or signals it again (`#watch`, `#kill`). */
interface Timing {
  /** With no heartbeat on stderr, once the first has come. See HEARTBEAT_MS. */
  heartbeatMs: number;
  /** After SIGINT, before SIGTERM. See INTERRUPT_GRACE_MS. */
  interruptGraceMs: number;
  /** After SIGTERM, before SIGKILL. See KILL_GRACE_MS. */
  killGraceMs: number;
  /** The least time between two looks at an attempt's processes. See SURVEY_MS. */
  surveyMs: number;
  /** How old the last heartbeat may be at a stop before the server is taken for gone. See SERVER_GONE_MS. */
  serverGoneMs: number;
  /** After an agent ends on a stop's signal, for what it had to end by itself. See LEFT_GRACE_MS. */
  leftGraceMs: number;
}

/**
 * How often bytesec is asked for a heartbeat, as `BYTESEC_DEBUG_MEMORY_LOG_INTERVAL`.
 * Its server then writes one JSON line to stderr at that interval for the whole
 * turn, through model calls and tools that print nothing, and never to stdout.
 */
const HEARTBEAT_INTERVAL_S = 10;
const HEARTBEAT_INTERVAL = `${String(HEARTBEAT_INTERVAL_S)}s`;

/** What a heartbeat line holds, and no other line bytesec writes. */
const HEARTBEAT_MARK = '"component":"bytesec-server-memory-diagnostics"';

/**
 * Six missed heartbeats. A server that has written none for this long is not
 * thinking or running a tool slowly: it has stopped, and the turn will not end
 * by itself.
 */
const HEARTBEAT_MS = 60_000;

/**
 * SIGINT, then SIGTERM this much later. SIGINT is bytesec's own clean cancel:
 * measured on 0.7.4, `run` ended in about 0.1 s, exit 130, with the tool it was
 * running killed and `context canceled` in its timing log.
 */
const INTERRUPT_GRACE_MS = 5_000;

/**
 * SIGTERM, then SIGKILL this much later: 15 s after the SIGINT in all. Longer
 * than the ACP driver's 2 s, because `run` forwards SIGTERM to its server and
 * gives it 30 s to shut down cleanly, and a SIGKILL of `run` stops neither the
 * server's work nor the tool it is running (each tool is in a process group of
 * its own), which is why the stop also kills the tree it noted (`#kill`).
 */
const KILL_GRACE_MS = 10_000;

/**
 * How often, at most, an attempt's processes are looked at while its heartbeat
 * comes (`#survey`). When bytesec's server dies, the tool it was running is left
 * to init, in a process group of its own, and is no longer under `run`: only a
 * look taken before then finds it. Under the heartbeat's interval, so a beat
 * that comes a little early is not skipped.
 */
const SURVEY_MS = HEARTBEAT_INTERVAL_S * 800;

/**
 * Two and a half heartbeats. A stop whose last heartbeat is older than this,
 * whoever asked for it, finds the server gone or stopped, as the heartbeat stop
 * does, and stops what it left (`#kill`).
 */
const SERVER_GONE_MS = HEARTBEAT_INTERVAL_S * 2500;

/**
 * How long, after an agent has ended on SIGINT or SIGTERM by itself, the
 * processes a stop would kill are given to end by themselves first: bytesec's
 * server may still be closing the turn in its store, which a SIGKILL would cut
 * short. At the SIGKILL there is no such wait.
 */
const LEFT_GRACE_MS = 5_000;

/** How often, in that wait, whether they have ended is checked. */
const LEFT_POLL_MS = 100;

/** The most processes an attempt keeps track of; the oldest seen goes first. */
const SEEN_MAX = 512;

const TIMING: Timing = {
  heartbeatMs: HEARTBEAT_MS,
  interruptGraceMs: INTERRUPT_GRACE_MS,
  killGraceMs: KILL_GRACE_MS,
  surveyMs: SURVEY_MS,
  serverGoneMs: SERVER_GONE_MS,
  leftGraceMs: LEFT_GRACE_MS,
};

/**
 * The waits before a held session (RESUME_STUCK) is tried again, one try after
 * each, six minutes in all. bytesec clears the hold by itself, once it has
 * marked the lost turn as lost: seen about six minutes after a kill, so the
 * last try comes about then. Past it, the turn runs in a new session with the
 * transcript, as for a refused one.
 */
const STUCK_RETRY_MS: readonly number[] = [60_000, 120_000, 180_000];

/** How much of the end of bytesec's timing log is read for a reason. It grows to MBs on a long turn. */
const TIMING_TAIL_BYTES = 256 * 1024;

/** How long `bytesec-server session trace` may take before the turn ends without it. */
const TRACE_TIMEOUT_MS = 10_000;

/** The most `bytesec-server session trace` may print. A longer trace gives no reason. */
const TRACE_MAX_BYTES = 16 * 1024 * 1024;

/** What bytesec records as a turn's error when it was stopped: our stop, not its reason. */
const CANCELED = /^context cancel+ed$/i;

/**
 * Every process under `pid`, its children's children included, by `pgrep -P`,
 * and how many of them are its own children; empty when there are none, and
 * undefined when a level cannot be listed: a tree half seen is unknown, and a
 * stop must not take it for a server gone.
 * bytesec runs each tool command in a process group of its own, so a kill of
 * the agent's group would miss it.
 */
async function descendants(
  pid: number,
  list: (pids: readonly number[]) => Promise<number[] | undefined> = childPids,
): Promise<{ pids: number[]; children: number } | undefined> {
  const out: number[] = [];
  let children = 0;
  let level: number[] = [pid];
  // One pgrep a level, however wide. Bounded: a tree deeper than this is not an agent's.
  for (let depth = 0; depth < 8 && level.length > 0; depth += 1) {
    const next = await list(level);
    if (next === undefined) return undefined;
    level = next;
    if (depth === 0) children = level.length;
    out.push(...level);
  }
  return { pids: out, children };
}

/**
 * The pids whose parent is one of `pids`, by `pgrep -P`: empty on its exit 1,
 * which is none, and undefined on any other failure (a timeout, a fork that
 * failed, a bad argument), which is unknown.
 */
function childPids(pids: readonly number[]): Promise<number[] | undefined> {
  return new Promise((resolve) => {
    execFile('pgrep', ['-P', pids.join(',')], { timeout: 2_000 }, (err, stdout) => {
      if (err !== null) {
        resolve(typeof err.code === 'number' && err.code === 1 ? [] : undefined);
        return;
      }
      resolve(
        stdout
          .split('\n')
          .map((line) => Number(line.trim()))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    });
  });
}

/**
 * When each of `pids` started, by `ps -o lstart=`: with its pid, which process it
 * is, so a pid the system has since handed to another is never taken for it. A
 * pid that is gone is left out; undefined when ps cannot say at all, which is
 * "unknown", never "gone".
 */
function startTimes(pids: readonly number[]): Promise<Map<number, string> | undefined> {
  if (pids.length === 0) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], { timeout: 2_000 }, (err, stdout) => {
      // Exit 1 is a pid asked for that is gone, the others still listed.
      if (err !== null && !(typeof err.code === 'number' && err.code === 1)) {
        resolve(undefined);
        return;
      }
      const out = new Map<number, string>();
      for (const line of String(stdout).split('\n')) {
        const m = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(line);
        if (m !== null) out.set(Number(m[1]), m[2] ?? '');
      }
      resolve(out);
    });
  });
}

/**
 * Why bytesec says the turn failed, from the end of the timing log it was asked
 * to write (`BYTESEC_TIMING_LOG`): the last `turn.error`, else the last
 * `model.request.error` with its attempt. Undefined when the file is missing or
 * holds neither. Only the tail is read, so its first line may be cut: that line,
 * and any other that is not one of its records, is skipped.
 *
 * Only this attempt's own records count. A tool the turn runs inherits the log,
 * so a `bytesec` it runs itself writes there too, under its own session: records
 * are taken for `session`, or, when that is not known, for the session of the
 * first `run.start` or `turn.start` record read.
 *
 * When the driver stopped the turn (`stoppedAt`), bytesec's errors say so,
 * `context canceled`, which is our stop and not the reason it was needed: an
 * error written from then on, or reading that, is passed over, so an earlier
 * failed model call says why, or nothing does.
 */
function timingReason(path: string, session: string | undefined, stoppedAt: number | undefined): string | undefined {
  let text: string;
  try {
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, TIMING_TAIL_BYTES);
      const buf = Buffer.alloc(length);
      const read = readSync(fd, buf, 0, length, size - length);
      text = buf.subarray(0, read).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const obj = JSON.parse(line) as unknown;
      if (typeof obj === 'object' && obj !== null && !Array.isArray(obj)) records.push(obj as Record<string, unknown>);
    } catch {
      // A cut first line, or no record.
    }
  }
  // With neither, every record is taken: nothing says which are another's.
  const ours = session ?? records.find((r) => r['phase'] === 'run.start' || r['phase'] === 'turn.start')?.['session_id'];
  let turn: string | undefined;
  let model: string | undefined;
  for (const record of records) {
    // `run_id` is an alias: bytesec's records carry `"run_id":"ses_..."`, the
    // session's id, as its `model.request.error` ones were seen to.
    if (typeof ours === 'string' && record['session_id'] !== ours && record['run_id'] !== ours) continue;
    const { phase, fields, attempt, unix_ms: at } = record;
    if (typeof fields !== 'object' || fields === null) continue;
    const raw = (fields as Record<string, unknown>)['error'];
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const error = raw.trim();
    // About our stop, either way, not about why it was needed.
    if (stoppedAt !== undefined && (CANCELED.test(error) || (typeof at === 'number' && at >= stoppedAt))) continue;
    if (phase === 'turn.error') turn = error;
    if (phase === 'model.request.error') {
      model = typeof attempt === 'number' ? `${error} (attempt ${String(attempt)})` : error;
    }
  }
  return (turn ?? model)?.slice(-500);
}

/**
 * Why bytesec's own trace of a session says this turn failed, as
 * `<name>: <message>`, from `bytesec-server session trace <id>`: the binary
 * beside the agent's command, local and read only. Only this attempt's messages
 * count (`traceReason`): an earlier turn's error is not this one's reason.
 * Undefined when there is no such binary, it fails, takes too long or prints
 * more than TRACE_MAX_BYTES, or the turn holds no error yet, as it may not
 * right after its server died.
 */
function traceError(
  command: string,
  sessionId: string,
  env: Readonly<Record<string, string>>,
  since: number,
): Promise<string | undefined> {
  const server = join(dirname(command), 'bytesec-server');
  try {
    accessSync(server, constants.X_OK);
  } catch {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile(
      server,
      ['session', 'trace', sessionId],
      { env, timeout: TRACE_TIMEOUT_MS, maxBuffer: TRACE_MAX_BYTES },
      // Its exit is not judged, as stderr has noise and stdout is what says,
      // except a trace too long to hold, which was cut. A defence: a cut trace
      // would not parse anyway, but a cut one that did is not to be read.
      (err, stdout) => {
        if (err !== null && (err as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve(undefined);
          return;
        }
        resolve(traceReason(String(stdout), since));
      },
    );
  });
}

/** How far bytesec-server's clock may be behind ours, for `traceReason`. */
const TRACE_SKEW_MS = 2_000;

/**
 * The last error of this attempt in a trace, as `<name>: <message>`. See
 * `traceError`. This attempt's messages are told by time, not by what was
 * asked, which a person may send twice: those whose `startTime`, else
 * `endTime`, else `time`, is no earlier than `since`, the attempt's spawn,
 * less TRACE_SKEW_MS. A trace with none, as when this turn is not in it yet,
 * gives no reason, and so does a message with no time it can read.
 */
function traceReason(stdout: string, since: number): string | undefined {
  let messages: unknown[];
  try {
    const trace = JSON.parse(stdout) as { messages?: unknown };
    messages = Array.isArray(trace.messages) ? (trace.messages as unknown[]) : [];
  } catch {
    return undefined;
  }
  const fields = (m: unknown): Record<string, unknown> =>
    typeof m === 'object' && m !== null ? (m as Record<string, unknown>) : {};
  const timeOf = (m: unknown): number => {
    const { startTime, endTime, time } = fields(m);
    const stamp = [startTime, endTime, time].find((t) => typeof t === 'string' && t !== '');
    return typeof stamp === 'string' ? Date.parse(stamp) : Number.NaN;
  };
  const last = messages
    .filter((m) => timeOf(m) >= since - TRACE_SKEW_MS)
    .map((m) => fields(m)['error'])
    .findLast((e) => typeof e === 'object' && e !== null);
  if (last === undefined) return undefined;
  const { name, message } = fields(last);
  const label = typeof name === 'string' && name !== '' ? name : 'error';
  const text = typeof message === 'string' ? message : '';
  return `${label}${text === '' ? '' : `: ${text}`}`.slice(0, 500);
}

/** `promise`, or undefined once `ms` have passed or it has failed. Never rejects. */
function within<T>(promise: Promise<T | undefined>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

/**
 * How large a composed prompt may get.
 *
 * The prompt travels in argv, and argv has a hard kernel limit (1 MiB on Darwin,
 * ~2 MiB on Linux) beyond which the spawn fails with `E2BIG` -- an error that
 * reads like a broken binary rather than a long conversation. Well under it, so
 * the transcript is trimmed on our terms and with an explanation.
 */
const MAX_PROMPT_BYTES = 96 * 1024;

/** Enough stderr to explain a failure, bounded so a chatty agent cannot grow it. */
const STDERR_TAIL_BYTES = 8192;

/** How long a finished turn waits for the tail of stderr. See `drain`. */
const STDERR_DRAIN_MS = 100;

/** The oldest bytesec whose `--session` continues a conversation (architecture §6.3). */
export const RESUME_MIN_VERSION = '0.7.4';

/**
 * The last line of stderr when bytesec 0.7.4 will not continue a session: an id
 * its store does not hold, or one made as another agent. Both exit 1 before the
 * turn starts, with nothing on stdout (the native-resume spike). Matched only as the whole
 * last line, so a turn that merely mentions it is not taken for a refusal.
 */
const RESUME_REFUSED = /^turn \d+: (persistence: session not found|unknown agent: \S+)$/;

/**
 * bytesec 0.7.4's error when the session asked for is marked, in its own store,
 * as still running a turn: one whose process was stopped before bytesec could
 * close it. Every later turn of that session fails the same way, exit 1, with
 * nothing shown, until bytesec marks the lost turn as lost by itself, minutes
 * later. Refused at admission, before the model is called, so nothing ran.
 * Matched as the last line of stderr that is not a logger's JSON.
 */
const RESUME_STUCK =
  /^turn \d+: .*\bpersistence: (activity state conflict): .*\bwork_activities\.executing_agent_session_id\b/;

/** The id the agent wrote, or undefined when it wrote none, or nothing usable. */
function readSessionId(path: string): string | undefined {
  try {
    const id = readFileSync(path, 'utf8').trim();
    return isResumableProviderId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The `session_id` of a typed event on stdout: which session the agent says it is in. */
function typedSessionId(line: string): string | undefined {
  try {
    const obj = JSON.parse(line) as unknown;
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return undefined;
    const { type, session_id: id } = obj as Record<string, unknown>;
    return typeof type === 'string' && typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The last non-empty line of stderr, without colour codes. */
function lastLine(stderr: string): string {
  return (
    stderr
      .replace(ANSI, '')
      .split('\n')
      .map((line) => line.trim())
      .findLast((line) => line !== '') ?? ''
  );
}

/** The last non-empty line of stderr that is not JSON, without colour codes: a logger's line may follow the error. */
function lastPlainLine(stderr: string): string {
  return (
    stderr
      .replace(ANSI, '')
      .split('\n')
      .map((line) => line.trim())
      .findLast((line) => line !== '' && !line.startsWith('{')) ?? ''
  );
}

/** Resolve once the stream has ended, or once the wait stops being worth it. */
async function drain(stream: Readable): Promise<void> {
  if (stream.readableEnded) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, STDERR_DRAIN_MS);
    timer.unref();
    stream.once('end', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createCliDriver(config: CliDriverConfig): Driver {
  return {
    id: 'structured-cli',
    async start(opts: StartOptions) {
      // Only an ACP agent takes a system prompt and a skill selection: starting
      // without them would quietly run the role another way than it was rendered.
      if (opts.session !== undefined) {
        throw new Error('the structured-cli driver takes no session fields; only an acp agent is given them');
      }
      // Resolved here rather than at the first prompt. A command that does not
      // exist is a configuration mistake, and reporting it at start leaves the
      // session cold; reporting it mid-turn looks like the agent failing, and
      // failing mid-turn is what quarantines a session.
      const command = resolveExecutable(config.command, process.env['PATH']);

      const runtime = new CliRuntime({ ...config, command }, opts);
      return { runtime, result: runtime.startResult() };
    },
  };
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/** One prompt and what the agent said back, for the transcript. */
interface Exchange {
  prompt: string;
  /** Empty when this turn predates the runtime and only the prompt is known. */
  answer: string;
}

/** One attempt's process: stdin a pipe nothing is written to (`#attempt`). */
type Child = ChildProcessByStdio<Writable, Readable, Readable>;

/** What an attempt's heartbeats and looks at its processes said of its server. */
interface Health {
  /**
   * When the last heartbeat came, if one has, by the monotonic clock: the wall
   * clock jumps when a machine wakes from sleep, which is no silence of the
   * server's.
   */
  lastBeat?: number;
  /** Whether a look found the agent with a child of its own: bytesec's server. */
  hadServer: boolean;
  /** Whether the finish line has come: the server's exit after it is the turn's end. */
  finished?: boolean;
}

/** A stop under way (`#kill`). */
interface Stop {
  /** Whether it stops every process the attempt was seen to have, not only those under it now. */
  orphans: boolean;
  /** Undefined, or false once the stop is no longer wanted: only a watch's stop has one. */
  still: (() => boolean) | undefined;
  done: Promise<void>;
}

/** Why an attempt ran nothing: the reason, and whether the session is held rather than refused. */
interface Declined {
  reason: string;
  stuck: boolean;
}

class CliRuntime implements AgentRuntime {
  /** The fence label for the transcript, unguessable so it cannot be forged. */
  readonly #nonce: string;

  #config: CliDriverConfig & { command: string };
  #cwd: string;
  #env: Readonly<Record<string, string>>;
  /** This session's own arguments, after the configured ones (StartOptions.args). */
  #args: readonly string[];
  #history: Exchange[];
  #maxPromptBytes: number;
  #timing: Timing;
  #stuckRetryMs: readonly number[];
  /** The provider session the next turn continues, if there is one. */
  #resume: string | undefined;
  /** Cleared once the agent answers `--session` with another session: it does not resume. */
  #native = true;
  /** The last id the agent reported, or the one this runtime was started to continue. */
  #providerSessionId: string;

  /** Set synchronously by `prompt`, so a second caller is refused, not queued. */
  #inflight = false;
  #child: Child | undefined;
  /**
   * The processes each attempt's agent has had, by pid, with when each started
   * (`#survey`): kept past the agent's own exit, for `#kill` to stop what it left.
   */
  #seen = new WeakMap<Child, Map<number, string>>();
  /** When the driver first signalled each attempt's process, for one it stopped itself (`#kill`). */
  #stoppedAt = new WeakMap<Child, number>();
  /** What says whether each attempt's server is still there, for a stop to tell (`#kill`). */
  #health = new WeakMap<Child, Health>();
  /** The stop under way of each attempt's process: one at a time (`#kill`). */
  #stops = new WeakMap<Child, Stop>();
  #processStarts: (pids: readonly number[]) => Promise<Map<number, string> | undefined>;
  #childPids: (pids: readonly number[]) => Promise<number[] | undefined>;
  /** Ends the wait before a held session is tried again, when there is one (`#pause`). */
  #wake: (() => void) | undefined;
  #cancelled = false;
  #closed = false;
  /** Distinguishes "the user cancelled" from "we tore the runtime down". */
  #closedDuringTurn = false;

  constructor(config: CliDriverConfig & { command: string }, opts: StartOptions) {
    this.#config = config;
    this.#cwd = opts.cwd;
    this.#env = opts.env ?? {};
    this.#args = opts.args ?? [];
    this.#maxPromptBytes = config.maxPromptBytes ?? MAX_PROMPT_BYTES;
    this.#timing = { ...TIMING, ...config.timing };
    this.#stuckRetryMs = config.stuckRetryMs ?? STUCK_RETRY_MS;
    this.#processStarts = config.processStarts ?? startTimes;
    this.#childPids = config.childPids ?? childPids;
    this.#nonce = randomUUID().slice(0, 8);
    // The id the session observed before, or was seeded with (spec §2.4 item 5).
    // Empty until the first turn reports one otherwise: the agent mints it.
    this.#resume = isResumableProviderId(opts.providerSessionId) ? opts.providerSessionId : undefined;
    this.#providerSessionId = this.#resume ?? '';

    // Prior prompts come from the event log, which is the system of record. Their
    // answers do not: the log has them, but the driver is not allowed its own idea
    // of history and `StartOptions.replay` carries prompts only. So an inherited
    // turn contributes what was asked, and this runtime fills in both halves for
    // every turn it runs itself.
    this.#history = (opts.replay ?? []).map((input) => ({
      prompt: renderInput(input),
      answer: '',
    }));
  }

  get providerSessionId(): string {
    return this.#providerSessionId;
  }

  /**
   * Closed only once `close()` has been called (the ACP supervision spec §3.5):
   * the end of a turn's process does not close the runtime, which keeps the
   * session's history for the next turn.
   */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * What the first turn will do: continue a provider session (`resumed`), carry
   * the history as a transcript (`replayed`), or neither. Nothing is spawned
   * yet, so `resumed` is an intent; each turn reports what it actually did with
   * `session-observed`, a refused id included.
   */
  startResult(): StartResult {
    return {
      providerSessionId: this.#providerSessionId,
      mode: this.#resume !== undefined ? 'resumed' : this.#history.length === 0 ? 'fresh' : 'replayed',
    };
  }

  prompt(input: PromptInput): AsyncIterable<DriverEvent> {
    if (this.#closed) throw new Error('runtime is closed');
    if (this.#inflight) {
      // Serialization is the session actor's job. If two prompts reach here the
      // actor is broken, and continuing would interleave two turns' output into
      // one stream with no way to tell them apart afterwards.
      throw new Error('a turn is already in flight on this runtime');
    }
    this.#inflight = true;
    this.#cancelled = false;
    this.#closedDuringTurn = false;
    return this.#run(input);
  }

  async *#run(input: PromptInput): AsyncGenerator<DriverEvent> {
    try {
      const resume = this.#native ? this.#resume : undefined;
      // A resumed turn carries only the new message: the provider has the rest.
      const composed = resume === undefined ? this.#compose(input) : this.#alone(input);
      if (composed === undefined) {
        const size = Buffer.byteLength(renderCurrentInput(input), 'utf8');
        yield {
          kind: 'error',
          message:
            `this message is ${String(size)} bytes, and the agent is invoked with the ` +
            `prompt on its command line, which caps it at ${String(this.#maxPromptBytes)}. ` +
            'Attach it as a file instead.',
          // Nothing about retrying makes the message shorter.
          retryable: false,
        };
        // It never reached the agent, so nothing happened and nothing is unclear.
        yield { kind: 'turn-ended', terminal: 'failed' };
        return;
      }

      if (this.#cancelled) {
        // Cancelled between the synchronous `prompt` call and the first `next`.
        yield { kind: 'turn-ended', terminal: 'cancelled' };
        return;
      }

      yield* this.#runTurn(input, composed, resume, undefined, 0);
    } finally {
      this.#inflight = false;
      this.#child = undefined;
    }
  }

  /**
   * One turn, in one process -- or more, when the agent will not continue the
   * session it was given: a session it refuses is run again at once with the
   * transcript, and one it holds (RESUME_STUCK) is tried again, after each of
   * the waits in STUCK_RETRY_MS, before it is given up as refused. Both are safe
   * because an attempt that declines runs nothing (`#attempt`).
   *
   * Every attempt, a retry of a held session too, has a directory of its own
   * under the system's temporary directory for the id file and bytesec's timing
   * log, never the workspace, where they would show in the agent's checkout, and
   * the directory is removed once the attempt is over. A gateway that dies
   * mid-turn leaves it behind; it holds only the id and the run's timings, which
   * are no secret.
   */
  async *#runTurn(
    input: PromptInput,
    composed: string,
    resume: string | undefined,
    refused: string | undefined,
    retries: number,
  ): AsyncGenerator<DriverEvent> {
    let dir: string;
    try {
      dir = mkdtempSync(join(tmpdir(), 'mt-session-id-'));
    } catch (err) {
      yield {
        kind: 'error',
        message: `could not make a directory for the agent's session id: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      };
      // Nothing was started, so nothing is unclear.
      yield { kind: 'turn-ended', terminal: 'failed' };
      return;
    }
    let declined: Declined | undefined;
    try {
      declined = yield* this.#attempt(input, composed, resume, refused, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    if (declined === undefined) return;

    // Held, and not tried every time yet: the same session, later, with only the
    // new message, as if the hold had never been. A cancel or a close ends the
    // wait at once, and the turn with it.
    const wait = declined.stuck ? this.#stuckRetryMs[retries] : undefined;
    if (wait !== undefined) await this.#pause(wait);

    // A defence before the fallback, and the way out of the wait above: nothing
    // runs after a stop.
    if (this.#closed) {
      yield { kind: 'turn-ended', terminal: 'cancelled', detail: 'runtime closed' };
      return;
    }
    if (this.#cancelled) {
      yield { kind: 'turn-ended', terminal: 'cancelled' };
      return;
    }
    if (wait !== undefined) {
      yield* this.#runTurn(input, composed, resume, refused, retries + 1);
      return;
    }
    const reason =
      declined.stuck && retries > 0
        ? `${declined.reason}, still after ${String(retries)} more ${retries === 1 ? 'try' : 'tries'}`
        : declined.reason;
    this.#resume = undefined;
    yield* this.#runTurn(input, this.#compose(input) ?? composed, undefined, reason, 0);
  }

  /** Resolve after `ms`, or at once on a cancel or a close. */
  async #pause(ms: number): Promise<void> {
    if (this.#cancelled || this.#closed) return;
    await new Promise<void>((resolve) => {
      // Not unref'd: this wait is the turn, and a close ends it.
      const timer = setTimeout(() => done(), ms);
      const done = (): void => {
        clearTimeout(timer);
        this.#wake = undefined;
        resolve();
      };
      this.#wake = done;
    });
  }

  /**
   * Run the agent once. Returns why it would not continue `resume`, refused or
   * held, when it declined and yielded nothing; otherwise undefined, having
   * yielded the whole turn.
   */
  async *#attempt(
    input: PromptInput,
    composed: string,
    resume: string | undefined,
    refused: string | undefined,
    dir: string,
  ): AsyncGenerator<DriverEvent, Declined | undefined> {
    const idFile = join(dir, 'session-id');
    // Whether this attempt carries a transcript, before it adds its own exchange.
    const carried = resume === undefined && this.#history.length > 0;
    const args = [
      ...this.#config.args,
      // This session's own, such as the native agent a kanban run is given. After
      // the subcommand and model the operator configured, before the driver's
      // flags, so none of them can displace the parsing contract or the prompt.
      ...this.#args,
      // The parsing contract. Passed by the driver rather than left to the
      // operator's `agent.args`, because the driver cannot read `text` output and
      // a missing flag here is a turn that produces nothing at all.
      '--format',
      'json',
      // Per session, so it cannot live in the configured args.
      '--dir',
      this.#cwd,
      // The provider session to continue, and where the agent says which one it
      // ran in (native resume). Written at the process's start, even for a turn that
      // then fails, and with the id asked for even when that id is refused.
      ...(resume === undefined ? [] : ['--session', resume]),
      '--session-id-file',
      idFile,
      // Unsupervised, explicitly. There is no channel on which a permission
      // request could be answered -- nothing is ever written to stdin -- so an
      // agent that stopped to ask would hang the turn until something killed it.
      // `agent.unsupervised` is what the operator wrote down; this is that
      // decision, carried out.
      '-y',
      // Without this a message beginning with `-` is parsed as flags, and the
      // agent prints its own help instead of answering.
      '--',
      composed,
    ];

    const timingLog = join(dir, 'timing.ndjson');
    // The driver's own asks of bytesec, under the operator's and the session's
    // environment, so a value either sets wins: a heartbeat on stderr for the
    // watchdog (`#watch`), a timing log to say why a turn failed (`timingReason`),
    // and the end of the turn when stdin closes, which it does when the gateway
    // dies. An agent that knows none of them ignores them.
    const env = buildEnv(process.env, {
      BYTESEC_DEBUG_MEMORY_LOG_INTERVAL: HEARTBEAT_INTERVAL,
      BYTESEC_TIMING_LOG: timingLog,
      BYTESEC_PARENT_LIFELINE: 'stdin',
      ...(this.#config.env ?? {}),
      ...this.#env,
    });
    // A log the operator moved elsewhere is theirs: it may hold other runs' records.
    const ownTimingLog = env['BYTESEC_TIMING_LOG'] === timingLog;

    // When this attempt began, to tell its messages in bytesec's trace from earlier ones.
    const began = Date.now();
    const child = spawn(this.#config.command, args, {
      cwd: this.#cwd,
      env,
      // stdin is a pipe the driver never writes to and holds open until the
      // attempt is over: bytesec's lifeline (`BYTESEC_PARENT_LIFELINE=stdin`).
      // If the gateway dies, the pipe closes and bytesec ends the turn cleanly,
      // its tool stopped, rather than running on with nobody to read it. The
      // trade: anything that reads fd 0 and inherits it, the agent or a tool it
      // runs, now waits on it where it used to see end of file at once, and only
      // a cancel or the run's runtime limit ends that, as its heartbeats keep
      // coming. bytesec's tools are believed to get a stdin of their own, which
      // is not verified. The prompt travels in argv, and `-y` means nothing
      // should ask.
      stdio: ['pipe', 'pipe', 'pipe'],
      // No shell. The prompt is user-authored text; a shell here would make every
      // backtick in a Lark message a command.
      shell: false,
    }) as Child;
    this.#child = child;
    // Written to never, but a child that exits at once closes its end, and a
    // stream error with no listener would take the gateway down.
    child.stdin.on('error', () => {});

    const watch = this.#watch(child);
    // Ended on every way out, a permission stop and an abandoned stream included:
    // a timer left behind would stop a later turn's process, and the lifeline is
    // let go so a process still running ends by itself.
    try {
      let stderr = '';
      /** The part of stderr after its last newline, for a heartbeat split across chunks. */
      let partial = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
        const lines = (partial + chunk).split('\n');
        // Bounded: a heartbeat is short, and a line this long is not one.
        partial = (lines.pop() ?? '').slice(-STDERR_TAIL_BYTES);
        if (lines.some((line) => line.includes(HEARTBEAT_MARK))) watch.heartbeat();
      });

      const exited = new Promise<number | null>((resolve) => {
        // Settled on `exit` rather than `close`, then given a moment for the last
        // stderr chunk. `exit` can outrun the pipe, and stderr is the only
        // explanation a failed turn ever gives -- but waiting for `close` would hang
        // forever whenever a background task the agent started inherited the pipe.
        const settle = (code: number | null): void => {
          void drain(child.stderr).then(() => resolve(code));
        };
        child.once('exit', (code) => settle(code));
        child.once('error', (err) => {
          // Spawn itself failed -- the binary went away between start and now. The
          // message is the only evidence there will be.
          stderr = `${stderr}${err.message}\n`.slice(-STDERR_TAIL_BYTES);
          settle(null);
        });
      });

      let summary: TurnSummary | undefined;
      let said = false;
      /** Any event passed on: a held session's refusal shows none. */
      let shown = false;
      /** Any JSON line on stdout, recognized or not: a refused resume prints none. */
      let started = false;
      /** The session the agent's first typed event naming a resumable id says it is in. */
      let streamedId: string | undefined;
      // Which session the run was in. Given --session, the agent writes back the
      // id it was given whether or not it continued that session, so only its own
      // stream is evidence; without one, the file it wrote is.
      const ranIn = (): string | undefined => (resume === undefined ? readSessionId(idFile) : streamedId);

      const lines = createInterface({ input: child.stdout });
      try {
        for await (const line of lines) {
          if (line.trim().startsWith('{')) {
            started = true;
            // The first id it could resume: one it could not does not hide a later one.
            if (streamedId === undefined) {
              const id = typedSessionId(line.trim());
              if (isResumableProviderId(id)) streamedId = id;
            }
          }
          const parsed = parseLine(line);
          if (parsed === undefined) continue;
          if (parsed === 'permission') {
            // Not expected -- `-y` exists precisely so this cannot happen -- but if a
            // future version asks anyway, there is no channel to answer on and the
            // process would wait for an answer that can never arrive. Stopping it is
            // strictly better than a turn that hangs until something else notices.
            await this.#kill(child);
            // Which session it was in, as for any other turn: the provider's session
            // holds what it did before it asked, which the next turn should continue.
            const stopped = this.#observe(ranIn(), resume, refused, carried);
            if (stopped !== undefined) yield stopped;
            yield {
              kind: 'error',
              message:
                'the agent stopped to ask for permission, which this driver has no way to ' +
                'answer. The turn was stopped rather than left waiting. Use the acp driver ' +
                'for work that needs approval.',
              retryable: false,
            };
            // It had already started acting, and we killed it partway.
            yield { kind: 'turn-ended', terminal: 'ambiguous' };
            return undefined;
          }
          if ('finish' in parsed) {
            // Not one written after a stop of ours began: that is the agent's
            // reply to the stop, which the stop's own account outranks, and the
            // end of a turn it says came is no server's ordinary exit. Measured
            // on 0.7.4, SIGINT ends a run with no finish line at all.
            if (this.#stoppedAt.has(child)) continue;
            // Keep the last. One invocation is one prompt and therefore one turn,
            // but a stream that somehow reports two should be judged on the later.
            summary = parsed;
            this.#healthOf(child).finished = true;
            // The turn is over by its own account; a server quiet after it is not lost.
            watch.end();
            continue;
          }
          if (parsed.kind === 'message-chunk') said = true;
          shown = true;
          yield parsed;
        }
      } finally {
        lines.close();
      }

      const code = await exited;
      // Now as well as in the finally: the turn's own events may be slow to be taken.
      watch.end();
      const lost = watch.stopped();
      // A stop of the watch's is over, what the agent left killed, before the turn is.
      await watch.settled();

      // Refused before the turn started: exit 1, no JSON on stdout at all, and one
      // of the two measured refusals as stderr's last line. Nothing ran, so running
      // the turn again with the transcript cannot run anything twice. Anything else
      // -- any JSON line, another exit, other stderr, a cancel -- is the turn's own
      // outcome, never run again (G6).
      if (resume !== undefined && !started && code === 1 && !this.#cancelled && !this.#closedDuringTurn) {
        const refusal = RESUME_REFUSED.exec(lastLine(stderr));
        if (refusal !== null) {
          return { reason: `provider session ${resume} could not be resumed (${refusal[1] ?? ''})`, stuck: false };
        }
      }
      // Held by a turn bytesec thinks is still running (RESUME_STUCK): refused at
      // admission, so nothing ran either. Typed lines the driver shows nothing for,
      // as a capacity queue's, may come first; anything shown, a finish line, or a
      // stop of the watchdog's is the turn's own outcome.
      if (
        resume !== undefined &&
        !shown &&
        summary === undefined &&
        !lost &&
        code === 1 &&
        !this.#cancelled &&
        !this.#closedDuringTurn
      ) {
        const stuck = RESUME_STUCK.exec(lastPlainLine(stderr));
        if (stuck !== null) {
          return {
            reason: `provider session ${resume} is held by a turn the agent still counts as running (${stuck[1] ?? ''})`,
            stuck: true,
          };
        }
      }

      const seen = this.#observe(ranIn(), resume, refused, carried);
      if (seen !== undefined) yield seen;

      // Streamed nothing, but reported an answer. Some builds do not stream at all,
      // and a card reading "finished with no output" next to a summary that holds
      // the whole reply is a gateway bug, not an agent one.
      if (!said && summary !== undefined && summary.content !== '') {
        yield { kind: 'message-chunk', text: summary.content };
        said = true;
      }

      if (summary !== undefined) {
        this.#remember(input, summary.content);
      }

      // Teardown beats cancellation beats what the agent said: closing is a decision
      // of ours, and reporting the killed process as `ambiguous` would quarantine a
      // session over a shutdown we chose.
      if (this.#closedDuringTurn) {
        yield { kind: 'turn-ended', terminal: 'cancelled', detail: 'runtime closed' };
        return undefined;
      }
      if (this.#cancelled && summary === undefined) {
        yield { kind: 'turn-ended', terminal: 'cancelled' };
        return undefined;
      }

      // bytesec's own account of why, which stderr may not hold: read only when
      // the turn did not end well, and never from a log the operator moved.
      const timing =
        ownTimingLog && (summary === undefined || terminalFor(summary.finish) === 'failed')
          ? timingReason(timingLog, ranIn() ?? resume, this.#stoppedAt.get(child))
          : undefined;

      if (summary === undefined) {
        let message: string;
        if (lost) {
          const session = ranIn() ?? resume;
          // The trace only when the timing log said nothing: it is another process.
          const reason =
            timing ??
            (session === undefined
              ? undefined
              : await this.#traceError(
                  session,
                  buildEnv(process.env, { ...(this.#config.env ?? {}), ...this.#env }),
                  began,
                ));
          message =
            `the agent's server stopped answering (no heartbeat for ` +
            `${String(Math.round(this.#timing.heartbeatMs / 1000))} s), so the turn was stopped` +
            (reason !== undefined
              ? `: ${reason}`
              : errorSuffix(stderr) +
                (session === undefined ? '' : `; \`bytesec-server session trace ${session}\` may say why`));
        } else {
          message =
            `agent process exited (code ${String(code)}) without finishing the turn` +
            (timing !== undefined ? `: ${timing}` : errorSuffix(stderr));
        }
        yield {
          kind: 'error',
          message,
          // Nothing about a dead process says the work itself was impossible.
          // Whether it is retried is the core's decision, not ours.
          retryable: true,
        };
        // Ambiguous, not failed: the process is gone, so whether it acted on the
        // prompt first is exactly what we cannot establish -- and that distinction
        // is what gates quarantine rather than a blind retry.
        yield { kind: 'turn-ended', terminal: 'ambiguous' };
        return undefined;
      }

      const terminal = terminalFor(summary.finish);
      if (terminal === 'failed') {
        // The summary says it failed and carries no reason; the reason is on stderr,
        // where a card will never look for it, or else in the timing log.
        const fromStderr = errorSuffix(stderr);
        yield {
          kind: 'error',
          message: `the agent reported a failed turn${fromStderr !== '' ? fromStderr : timing !== undefined ? `: ${timing}` : ''}`,
          retryable: true,
        };
      }
      yield {
        kind: 'turn-ended',
        terminal,
        ...(terminal === 'ambiguous' ? { detail: `unrecognized finish "${summary.finish}"` } : {}),
      };
      return undefined;
    } finally {
      watch.end();
      child.stdin.destroy();
    }
  }

  /**
   * The heartbeat watch of one attempt. bytesec's server writes a heartbeat to
   * stderr every HEARTBEAT_INTERVAL for the whole turn, through model calls and
   * tools that print nothing. Once the first has come, a gap of `heartbeatMs`
   * means the server has stopped and the turn will not end by itself, so its
   * process is stopped, as a cancel stops it, rather than holding the session,
   * and a board run its slot, until something else gives up. Before the first,
   * nothing is armed: an agent that writes none is never stopped this way. The
   * finish line ends the watch, as the end of the attempt does.
   *
   * A heartbeat is also when the attempt's processes are looked at
   * (`#survey`), at most every `surveyMs`: while it comes, the server is alive
   * and its tools are still under it, to be found.
   *
   * The stop is of this attempt's own process, never whatever turn holds the
   * runtime by the time the timer fires, and, as the server is gone, it stops
   * every process the attempt was seen to have (`#kill`). `stopped()` says
   * whether it stopped it, a signal sent: a process that ended by itself in the
   * meantime was not stopped. `settled()` is done once that stop is.
   */
  #watch(child: Child): { heartbeat(): void; end(): void; stopped(): boolean; settled(): Promise<void> } {
    const ms = this.#timing.heartbeatMs;
    let timer: NodeJS.Timeout | undefined;
    let ended = false;
    let stopping: Promise<void> | undefined;
    let surveyed = -Infinity;
    let surveying = false;
    return {
      heartbeat: () => {
        if (ended) return;
        this.#healthOf(child).lastBeat = performance.now();
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (ended) return;
          stopping = this.#kill(child, { orphans: true, still: () => !ended });
        }, ms);
        timer.unref();
        // One at a time, and not often: a slow ps is skipped, not queued.
        if (!surveying && Date.now() - surveyed >= this.#timing.surveyMs) {
          surveyed = Date.now();
          surveying = true;
          void this.#survey(child).finally(() => {
            surveying = false;
          });
        }
      },
      end: () => {
        ended = true;
        clearTimeout(timer);
      },
      stopped: () => stopping !== undefined && this.#stoppedAt.has(child),
      settled: () => stopping ?? Promise.resolve(),
    };
  }

  /** The health record of `child`, made on first use. */
  #healthOf(child: Child): Health {
    let health = this.#health.get(child);
    if (health === undefined) {
      health = { hadServer: false };
      this.#health.set(child, health);
    }
    return health;
  }

  /**
   * Note the processes under `child` now, with when each started, beside those
   * noted before, and return the ones under it now, with how many are its own
   * children. One no longer under it is kept in the note: that is the tool a
   * dead server left to init. Never throws; a look that cannot be made notes
   * nothing, and returns undefined.
   */
  async #survey(child: Child): Promise<{ under: Map<number, string>; children: number } | undefined> {
    const pid = child.pid;
    if (pid === undefined) return undefined;
    try {
      const tree = await descendants(pid, this.#childPids);
      if (tree === undefined) return undefined;
      const { pids, children } = tree;
      if (children > 0) this.#healthOf(child).hadServer = true;
      if (pids.length === 0) return { under: new Map(), children };
      const starts = await this.#processStarts(pids);
      if (starts === undefined) return undefined;
      let seen = this.#seen.get(child);
      if (seen === undefined) {
        seen = new Map();
        this.#seen.set(child, seen);
      }
      for (const [p, start] of starts) {
        // Seen again is seen last, so the oldest is the one dropped.
        seen.delete(p);
        seen.set(p, start);
        if (seen.size > SEEN_MAX) {
          const oldest = seen.keys().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
      }
      return { under: new Map(starts), children };
    } catch {
      return undefined;
    }
  }

  /**
   * SIGKILL every process in `targets` that is still the process noted: its pid
   * there and started when it was. One gone, or a pid since handed to another,
   * is dropped and left alone; when ps cannot say, nothing is killed.
   */
  async #sweep(targets: Map<number, string> | undefined): Promise<void> {
    if (targets === undefined || targets.size === 0) return;
    const pids = [...targets.keys()];
    let now: Map<number, string> | undefined;
    try {
      now = await this.#processStarts(pids);
    } catch {
      now = undefined;
    }
    if (now === undefined) return;
    for (const pid of pids) {
      const same = now.get(pid) === targets.get(pid);
      targets.delete(pid);
      if (!same) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone since.
      }
    }
  }

  /**
   * Why bytesec's trace of the session says it failed (`traceError`), or
   * undefined. Never throws, and never waits longer than TRACE_TIMEOUT_MS.
   */
  #traceError(sessionId: string, env: Readonly<Record<string, string>>, since: number): Promise<string | undefined> {
    try {
      const traced = this.#config.traceError?.(sessionId) ?? traceError(this.#config.command, sessionId, env, since);
      return within(traced, TRACE_TIMEOUT_MS);
    } catch {
      return Promise.resolve(undefined);
    }
  }

  /**
   * The provider session this attempt ran in, as the agent reported it, and how
   * the turn reached the conversation; the next turn continues it. Undefined when
   * the agent reported none -- an agent that cannot resume, whose next turn
   * replays, or a resumed run that printed no typed event, whose next turn
   * continues the same session.
   *
   * Kept after a failed or cancelled turn too: the provider's session holds what
   * that turn did, which a transcript of what was said does not. An agent that
   * answers `--session` with another session did not continue the conversation
   * -- bytesec 0.7.2 did that -- so this runtime stops asking it to.
   */
  #observe(
    observed: string | undefined,
    resume: string | undefined,
    refused: string | undefined,
    carried: boolean,
  ): DriverEvent | undefined {
    if (!isResumableProviderId(observed)) return undefined;
    this.#providerSessionId = observed;
    let mode: StartMode;
    let detail: string | undefined;
    if (resume !== undefined && observed !== resume) {
      this.#native = false;
      mode = 'fresh';
      detail =
        `asked to continue provider session ${resume}, the agent ran in ${observed} instead, ` +
        'so later turns carry the conversation as a transcript';
    } else if (resume !== undefined) {
      mode = 'resumed';
    } else {
      mode = carried ? 'replayed' : 'fresh';
      if (refused !== undefined) {
        detail = `${refused}, so ${carried ? 'the conversation was replayed' : 'this turn started a new conversation'}`;
      }
    }
    if (this.#native) this.#resume = observed;
    return { kind: 'session-observed', providerSessionId: observed, mode, ...(detail === undefined ? {} : { detail }) };
  }

  /** Record the exchange, so the next turn can be told about it. */
  #remember(input: PromptInput, answer: string): void {
    this.#history.push({ prompt: renderInput(input), answer: answer.trim() });
  }

  /** The message alone, for a resumed turn; undefined when it does not fit. */
  #alone(input: PromptInput): string | undefined {
    const message = renderCurrentInput(input);
    return Buffer.byteLength(message, 'utf8') > this.#maxPromptBytes ? undefined : message;
  }

  /**
   * The prompt as the agent will receive it: the conversation, then the message.
   *
   * Undefined when the message alone does not fit, which is the one case trimming
   * cannot fix.
   */
  #compose(input: PromptInput): string | undefined {
    const message = renderCurrentInput(input);
    if (Buffer.byteLength(message, 'utf8') > this.#maxPromptBytes) return undefined;

    // Oldest first out. Recent turns are what a follow-up question refers to, and
    // dropping the tail to keep the head would strand the pronoun in "and the
    // other one?" with nothing to point at.
    let from = 0;
    for (;;) {
      const text = renderPrompt(this.#nonce, this.#history.slice(from), message);
      if (Buffer.byteLength(text, 'utf8') <= this.#maxPromptBytes) return text;
      from += 1;
      if (from >= this.#history.length) return message;
    }
  }

  async cancel(): Promise<void> {
    this.#cancelled = true;
    this.#wake?.();
    await this.#kill();
  }

  /** Idempotent, never throws. Not a durability boundary. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#inflight) this.#closedDuringTurn = true;
    this.#wake?.();
    await this.#kill();
  }

  /**
   * Stop the in-flight process, if there is one, or the one given: SIGINT, which
   * is bytesec's own cancel; SIGTERM, for a process still running
   * `interruptGraceMs` later; and SIGKILL for one still running `killGraceMs`
   * after that. Its stdin, the lifeline, is closed with the first signal, which
   * asks bytesec to end the turn the same way. When the first was sent is kept
   * (`#stoppedAt`): what bytesec logs from then on is about the stop.
   *
   * One stop at a time for a process: a second asked for while one is under
   * way sends nothing more and waits for the same end, though it may widen what
   * the first stops to the orphans below.
   *
   * Its processes are looked at once more before the first signal (`#survey`),
   * and killed at the SIGKILL and again once the agent has exited (`#sweep`),
   * after up to `leftGraceMs` for them to end by themselves when the agent ended
   * on our signal rather than being killed (`#outlived`), so
   * a tool command it was running does not outlive the stop: an agent killed
   * outright cannot stop it. Which processes depends on whether bytesec's server
   * is still there to have them. With it alive, only those under the agent at
   * the stop: one the agent started in the background, and that has left its
   * tree, is its own business. With it gone, every process the attempt was seen
   * to have, as the tool a dead server was running is left to init and is no
   * longer under it. The server is taken for gone, whoever asked for the stop,
   * on a heartbeat stop (`orphans`), on a last heartbeat older than
   * `serverGoneMs`, or when the agent had a child before and has none now, the
   * last only from a look that could be made. Never once the finish line has
   * come: at the end of a turn the server exits before the agent does, and a
   * stop in that gap is not of a server that died. A turn that ended by itself
   * leaves its processes alone, as does one that ends while it is being looked
   * at (`still`).
   *
   * Killing is the only cancel available: there is no protocol on which to ask
   * politely. Whatever the agent had already done stands, which is why a cancelled
   * turn is a terminal and not a deletion.
   */
  async #kill(
    child = this.#child,
    opts: { orphans?: boolean; still?: () => boolean } = {},
  ): Promise<void> {
    if (child === undefined) return;
    // Before the exit check: a stop still sweeping after the exit is waited for.
    const running = this.#stops.get(child);
    if (running !== undefined) {
      if (opts.orphans === true) running.orphans = true;
      // Wanted by this caller whatever the first one's watch says now.
      if (opts.still === undefined) running.still = undefined;
      return running.done;
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    const stop: Stop = { orphans: opts.orphans === true, still: opts.still, done: Promise.resolve() };
    this.#stops.set(child, stop);
    // Forgotten once over, however it ended: a wait ended by an `error` with no
    // exit leaves a process a later stop must be free to signal.
    stop.done = this.#stop(child, stop).finally(() => {
      if (this.#stops.get(child) === stop) this.#stops.delete(child);
    });
    return stop.done;
  }

  /** The stop itself, once: see `#kill`. */
  async #stop(child: Child, stop: Stop): Promise<void> {
    const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
    const health = this.#healthOf(child);
    // Before the look below, which may find the server for the first time.
    const hadServer = health.hadServer;
    const now = await this.#survey(child);
    // Not made: a later stop of a process still running is a new one.
    if (gone() || stop.still?.() === false) return;
    const silent = health.lastBeat !== undefined && performance.now() - health.lastBeat > this.#timing.serverGoneMs;
    const serverless = hadServer && now !== undefined && now.children === 0;
    if (silent || serverless) stop.orphans = true;
    const targets = (): Map<number, string> | undefined =>
      stop.orphans && !health.finished ? this.#seen.get(child) : now?.under;

    this.#stoppedAt.set(child, Date.now());
    child.kill('SIGINT');
    child.stdin.destroy();
    let killed: Promise<void> | undefined;
    const timers = [
      setTimeout(() => {
        if (!gone()) child.kill('SIGTERM');
      }, this.#timing.interruptGraceMs),
      setTimeout(() => {
        if (!gone()) child.kill('SIGKILL');
        killed = this.#sweep(targets());
      }, this.#timing.interruptGraceMs + this.#timing.killGraceMs),
    ];
    for (const timer of timers) timer.unref();
    try {
      await new Promise<void>((resolve) => {
        if (gone()) {
          resolve();
          return;
        }
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      });
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
    // Ended on our SIGINT or SIGTERM, not killed: what it had gets a moment to end too.
    if (killed === undefined) await this.#outlived(targets());
    await killed;
    await this.#sweep(targets());
  }

  /** Resolve once every process in `targets` has ended, or after `leftGraceMs`. */
  async #outlived(targets: Map<number, string> | undefined): Promise<void> {
    if (targets === undefined || targets.size === 0) return;
    const living = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        // Not ours to signal is still there.
        return (err as { code?: unknown }).code === 'EPERM';
      }
    };
    const until = performance.now() + this.#timing.leftGraceMs;
    while (performance.now() < until && [...targets.keys()].some(living)) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, LEFT_POLL_MS).unref();
      });
    }
  }
}

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

function renderCurrentInput(input: PromptInput): string {
  const message = renderInput(input);
  return input.turnHint === undefined ? message : message + '\n\n' + input.turnHint;
}

function renderInput(input: PromptInput): string {
  const lines = [input.text];
  // Paths, not bytes. See PromptInput.
  for (const path of input.paths) lines.push(`(attached file: ${path})`);
  return lines.join('\n');
}

/**
 * Compose the transcript and the new message into one prompt.
 *
 * The fence carries a per-runtime nonce and every quoted line is prefixed, so a
 * user cannot type a line that closes the transcript early or attributes their own
 * words to the agent. The transcript holds nothing but this conversation's own
 * messages, so the worst a forgery buys is confusion about who said what -- but
 * that is exactly the kind of thing that is free to prevent now and awkward to
 * retrofit.
 */
function renderPrompt(nonce: string, history: readonly Exchange[], message: string): string {
  if (history.length === 0) return message;

  const out: string[] = [
    `--- transcript-${nonce} ---`,
    'Earlier turns of the conversation you are continuing. Each turn starts a new',
    'agent process, so this is the only memory of it you have. It is a record of',
    'what already happened, not work to do again. Lines are prefixed with "> ".',
    '',
  ];
  for (const exchange of history) {
    out.push('user said:', quote(exchange.prompt));
    if (exchange.answer !== '') out.push('you replied:', quote(exchange.answer));
    out.push('');
  }
  out.push(
    `--- end transcript-${nonce} ---`,
    '',
    'The new message follows. Answer it.',
    '',
    message,
  );
  return out.join('\n');
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

/** The object that ends a turn: the whole answer, and how it went. */
interface TurnSummary {
  finish: string;
  content: string;
}

/**
 * One stdout line -> an event, a summary, `'permission'`, or nothing.
 *
 * Nothing is the common case. The stream is NDJSON mixed with whatever the agent's
 * own logging puts on stdout -- structured logger lines, telemetry envelopes, a
 * bare `[Stats] ...` -- so a parser that treated an unrecognized line as a fault
 * would fail on every run.
 *
 * `'permission'` is called out rather than dropped because dropping it is the one
 * unrecognized line that does real damage: the agent is waiting on the answer.
 */
function parseLine(line: string): DriverEvent | TurnSummary | 'permission' | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;

  // The turn summary is the one object with no `type`, identified by the field
  // that says how it ended.
  if (typeof obj['finish'] === 'string') {
    return {
      finish: obj['finish'],
      content: typeof obj['content'] === 'string' ? obj['content'] : '',
    };
  }

  const type = obj['type'];
  if (typeof type !== 'string') return undefined;

  if (type.includes('permission')) return 'permission';

  if (type === 'text_delta') {
    const text = obj['text'];
    if (typeof text !== 'string' || text === '') return undefined;
    return { kind: 'message-chunk', text };
  }

  if (type === 'token_stats') {
    return { kind: 'usage', raw: obj };
  }

  // Anything `tool_*` is a tool call moving through its states. Matched on the
  // prefix rather than an exhaustive list because the states that matter most are
  // the failure ones, and a `tool_*` name nobody enumerated would otherwise leave
  // a tool showing as still running for the rest of the conversation.
  if (type.startsWith('tool_')) {
    const id = firstString(obj['part_id'], obj['message_id']) ?? type;
    const status = firstString(obj['status']) ?? type.slice('tool_'.length);
    if (type === 'tool_running') {
      return {
        kind: 'tool-call',
        toolCallId: id,
        title: firstString(obj['tool']) ?? 'tool',
        status,
        raw: obj,
      };
    }
    return { kind: 'tool-call-update', toolCallId: id, status, raw: obj };
  }

  // Dropped, not an error. The format grows by adding types, and a switch that
  // threw would make every agent upgrade a breaking change.
  return undefined;
}

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/**
 * `finish` -> our terminal.
 *
 * An unrecognized value is `ambiguous` rather than assumed benign: the whole point
 * of the grade is that "we do not know how this ended" is a distinct state from
 * both success and failure, and it is the one that gates quarantine.
 */
function terminalFor(finish: string): TurnTerminal {
  switch (finish.toLowerCase()) {
    case 'completed':
    case 'stop':
    case 'refusal':
      return 'completed';
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'aborted':
      return 'cancelled';
    default:
      return 'ambiguous';
  }
}

// ---------------------------------------------------------------------------
// stderr
// ---------------------------------------------------------------------------

/** Colour codes, which an agent writes whether or not stderr is a terminal. */
const ANSI = /\u001B\[[0-9;]*m/g;

/**
 * The explanation, dug out of stderr.
 *
 * A failed turn arrives as `finish: "error"` and nothing else -- no message, no
 * code. The reason is on stderr, buried in start-up banners and structured logger
 * lines, and without this the user reads "the agent failed" and has nowhere to go.
 *
 * JSON lines are skipped: the agent's own logger writes there, and its `warn`
 * about an unrelated background sync is not the reason this turn failed.
 */
function errorSuffix(stderr: string): string {
  const candidates = stderr
    .replace(ANSI, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('{'));

  const explicit = candidates
    .map((line) => /terminated in error state:\s*(.+)$/.exec(line)?.[1])
    .findLast((match) => match !== undefined);
  const chosen =
    explicit ?? candidates.findLast((line) => /error|fail|refus/i.test(line)) ?? candidates.at(-1);

  if (chosen === undefined) return '';
  return `: ${chosen.slice(-500)}`;
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/**
 * Find the executable, or say so now.
 *
 * `spawn` resolves a bare name on PATH itself, but only when it runs -- which is
 * mid-turn, where the failure reads as the agent breaking rather than as a name
 * that was never going to resolve. Checked without spawning anything: probing with
 * `--version` would mean inventing a flag the configured binary may not have.
 */
export function resolveExecutable(command: string, path: string | undefined): string {
  const executable = (candidate: string): boolean => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (command.includes('/') || isAbsolute(command)) {
    if (executable(command)) return command;
    throw new Error(`the agent command ${JSON.stringify(command)} is not an executable file`);
  }

  const dirs = (path ?? '').split(delimiter).filter((dir) => dir !== '');
  for (const dir of dirs) {
    const candidate = join(dir, command);
    if (executable(candidate)) return candidate;
  }
  throw new Error(
    `the agent command ${JSON.stringify(command)} was not found on PATH ` +
      `(${String(dirs.length)} entries searched). Use an absolute path if it is not on PATH.`,
  );
}
