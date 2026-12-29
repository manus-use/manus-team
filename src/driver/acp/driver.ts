import { rmSync } from 'node:fs';
import { codexSettings, type CodexMode } from '../../config.js';
import { stageCodexSkills } from '../../render/native.js';
import { codexAction, codexTools, TOOL_INSTRUCTIONS } from './codex-tools.js';
import {
  client,
  PROTOCOL_VERSION,
  RequestError,
  type ClientCapabilities,
  type ClientConnection,
  type ContentBlock,
  type NewSessionResponse,
  type PermissionOption as AcpPermissionOption,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk';
import type {
  AgentRuntime,
  Driver,
  DriverEvent,
  PermissionOutcome,
  PromptInput,
  StartMode,
  StartOptions,
  StartResult,
} from '../types.js';
import type { PermissionOption, TurnTerminal } from '../../types.js';
import {
  NO_PROBE_REFUSAL,
  POSTURE_MISMATCH,
  codexModeMatches,
  cutMode,
  midSessionRefusal,
  postureOf,
  postureRefusal,
  reportedMode,
  updatedMode,
  type ModeSource,
} from './posture.js';
import { spawnAgent, type SpawnedAgent } from './spawn.js';
import { PRODUCT_NAME } from '../../identity.js';
import { redactKnownSecrets } from '../../secrets.js';

/**
 * The ACP driver.
 *
 * The gateway is the ACP **client**, which means it does not merely call the
 * agent -- it must also *serve* client methods, because the agent calls back into
 * us for permissions. Forgetting that inverts the mental model and makes the
 * permission flow look like an outbound call it is not.
 *
 * Everything ACP-specific stops at this file. What leaves is `DriverEvent`.
 */

export interface AcpDriverConfig {
  command: string;
  args: readonly string[];
  /** Injected at spawn. Where credentials go; never a file in the workspace. */
  env?: Readonly<Record<string, string>>;
  clientName?: string;
  codexMode?: CodexMode;
  /**
   * The role's declaration that its agent acts without asking, from its
   * `agent.unsupervised` (the ACP supervision spec §3.1): checked against the
   * mode the agent reports at every start of a session. Absent, false.
   */
  unsupervised?: boolean;
  /** How long the probe before a resume waits for its `session/close` (§3.2). Absent, 10 s. */
  probeCloseMs?: number;
}

/** How long the probe before a resume waits for its own `session/close` to be answered. */
export const PROBE_CLOSE_MS = 10_000;

/**
 * Why an unsupervised role's new session is not given its earlier prompts
 * (§3.4): replayed live to an agent that does not ask, they would be carried out
 * again rather than refused.
 */
export const NO_REPLAY = 'no replay for an agent that does not ask for approvals';

/** A resume a supervised role makes with no probe, since the agent cannot close one (§3.2). */
export const UNCHECKED_RESUME = 'the agent does not offer session/close, so its approval posture was not checked before the resume';

/**
 * Undefined once `request` succeeds; the agent's answer, as one line, when it
 * answers with an error. Anything else, such as the connection closing, is
 * rethrown.
 */
async function refusal(method: string, request: Promise<unknown>): Promise<string | undefined> {
  const answer = await answerTo(method, request);
  return 'refused' in answer ? answer.refused : undefined;
}

/** As `refusal`, keeping what the agent answered when it succeeds. */
async function answerTo<T>(method: string, request: Promise<T>): Promise<{ value: T } | { refused: string }> {
  try {
    return { value: await request };
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    // An object's reason is kept too, as JSON: the cut below bounds it.
    const data =
      typeof error.data === 'string' ? `: ${error.data}` : error.data === undefined ? '' : `: ${safeJson(error.data)}`;
    // The agent's words, bound for the log and an event: masked, on one line.
    const line = `${method} refused (${error.code}): ${error.message}${data}`;
    return { refused: redactKnownSecrets(line).replace(/\s+/g, ' ').trim().slice(0, 500) };
  }
}

/** What `within` gives for a promise that did not settle in time. */
const TIMED_OUT = Symbol('timed out');

/** `promise`, or `TIMED_OUT` once `ms` have passed; a later rejection is not left unhandled. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  promise.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** JSON for a value that may not serialize (a cycle, a BigInt): none then. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/**
 * Capabilities we actually advertise.
 *
 * All false, deliberately. Advertising a capability we do not serve is not a
 * harmless overstatement -- the agent will call the method, and get an error in
 * the middle of a turn instead of taking the fallback path it would have taken
 * had we been honest at initialize time.
 */
const CLIENT_CAPABILITIES: ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
};

export function createAcpDriver(config: AcpDriverConfig): Driver {
  const codex = codexSettings({
    driver: 'acp', command: config.command, args: config.args,
    env: config.env ?? {}, unsupervised: config.unsupervised === true,
  }, config.codexMode);
  return {
    id: 'acp',
    async start(opts: StartOptions) {
      // ACP renderers supply session fields, not per-session command arguments.
      if (opts.args !== undefined && opts.args.length > 0) {
        throw new Error('the acp driver takes no per-session arguments; only a structured-cli agent is given them');
      }
      if (opts.session && (opts.session.codexSkills !== undefined) !== (codex.codexMode !== undefined)) {
        throw new Error('ACP session fields do not match the configured role renderer');
      }
      return startAcpSession({ ...config, ...codex }, opts);
    },
  };
}

// ---------------------------------------------------------------------------
// Session establishment
// ---------------------------------------------------------------------------

async function startAcpSession(
  config: AcpDriverConfig,
  opts: StartOptions,
): Promise<{ runtime: AgentRuntime; result: StartResult }> {
  const tools = config.codexMode ? codexTools(opts.env) : undefined;
  const proc = spawnAgent({
    command: config.command,
    args: config.args,
    cwd: opts.cwd,
    env: {
      ...config.env, ...opts.env,
      ...(tools ? { CODEX_CONFIG: tools } : {}),
      ...(config.codexMode ? { INITIAL_AGENT_MODE: config.codexMode, NO_BROWSER: '1' } : {}),
    },
  });

  const runtime = new AcpRuntime(proc);

  try {
    const result = await runtime.establish(config, opts, tools !== undefined);
    return { runtime, result };
  } catch (err) {
    // A half-established runtime must never escape. Two-phase start means the
    // caller gets a usable runtime or an error, never something it has to probe.
    await runtime.close();
    // The agent's words, bound for the log and the turn's card: masked, the
    // whole message, since an exit's error carries a slice of its stderr too.
    const tail = proc.stderrTail().trim();
    throw new Error(
      redactKnownSecrets(
        `ACP session failed to start: ${err instanceof Error ? err.message : String(err)}` +
          (tail === '' ? '' : `\nagent stderr:\n${tail}`),
      ),
      { cause: err },
    );
  }
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/**
 * A queue that lets a push-model callback feed a pull-model async iterator.
 *
 * The ACP SDK delivers `session/update` as notification callbacks; the core wants
 * `for await`. Something has to bridge them, and it has to buffer, because the
 * agent does not wait for us to be ready to read.
 */
class EventQueue {
  #buffer: DriverEvent[] = [];
  #waiting: ((v: IteratorResult<DriverEvent>) => void) | undefined;
  #done = false;

  push(event: DriverEvent): void {
    if (this.#done) return;
    const waiting = this.#waiting;
    if (waiting !== undefined) {
      this.#waiting = undefined;
      waiting({ value: event, done: false });
      return;
    }
    this.#buffer.push(event);
  }

  /** Ends the iterator once the buffer drains. Buffered events are not discarded. */
  end(): void {
    this.#done = true;
    const waiting = this.#waiting;
    if (waiting !== undefined && this.#buffer.length === 0) {
      this.#waiting = undefined;
      waiting({ value: undefined, done: true });
    }
  }

  async next(): Promise<IteratorResult<DriverEvent>> {
    const buffered = this.#buffer.shift();
    if (buffered !== undefined) return { value: buffered, done: false };
    if (this.#done) return { value: undefined, done: true };
    return new Promise((resolve) => {
      this.#waiting = resolve;
    });
  }
}

/**
 * How long a failed prompt waits to find out whether the process died.
 *
 * The transport notices a dead child by its stdout closing, and rejects the
 * in-flight request with a generic "connection closed" before the `exit` event is
 * delivered. Reporting that verbatim throws away the stderr tail, which is the
 * only explanation an agent that dies mid-turn ever gives -- so a failing prompt
 * waits briefly for the exit before composing its message. Only ever reached on a
 * path that has already failed.
 */
const EXIT_GRACE_MS = 250;

class AcpRuntime implements AgentRuntime {
  #proc: SpawnedAgent;
  #conn: ClientConnection | undefined;
  #sessionId: string | undefined;
  /** The queue for the turn currently in flight. Only one exists at a time. */
  #turn: EventQueue | undefined;
  #closed = false;
  /** Set once the child is gone, so a failing prompt can tell why. */
  #exit: { code: number | null } | undefined;
  /** Updates delivered during the current turn. Zero of them is a signal. */
  #emitted = 0;
  /** stderr byte count when the current turn started, to scope the tail to it. */
  #stderrMark = 0;
  /** The role's declaration, from `AcpDriverConfig.unsupervised`: set first in `establish`, and read from here alone. */
  #unsupervised = false;
  #codexMode: CodexMode | undefined;
  #codexStartupConflict = false;
  #codexActions = new Map<string, string>();
  /** The start's `onClosed`, called when the runtime is closed for its posture. */
  #onClosed: ((reason: 'posture') => void) | undefined;
  /** Set when the driver closed the runtime itself (the ACP supervision spec §3.2). */
  #closedReason: 'posture' | undefined;
  /** What a turn on a runtime closed for its posture is told: the mid-session refusal. */
  #postureMessage: string | undefined;

  constructor(proc: SpawnedAgent) {
    this.#proc = proc;
  }

  get providerSessionId(): string {
    if (this.#sessionId === undefined) throw new Error('runtime not established');
    return this.#sessionId;
  }

  /** Closed once `close()` has begun or the process has exited (the ACP supervision spec §3.5). */
  get closed(): boolean {
    return this.#closed || this.#exit !== undefined;
  }

  get closedReason(): 'posture' | undefined {
    return this.#closedReason;
  }

  /**
   * initialize -> (resume | load | new), then prompt-ready.
   *
   * `resume: native -> replay` is the only automatic degrade permitted here. Both
   * `session/resume` and `session/load` are optional agent methods, so both are
   * capability-gated; an agent that advertises neither gets a fresh session plus
   * replay from the log, which is a *worse* outcome and therefore has to be
   * reported rather than hidden.
   */
  async establish(config: AcpDriverConfig, opts: StartOptions, withTools: boolean): Promise<StartResult> {
    this.#unsupervised = config.unsupervised === true;
    this.#codexMode = config.codexMode;
    this.#onClosed = opts.onClosed;
    const app = client({ name: config.clientName ?? PRODUCT_NAME })
      .onNotification('session/update', ({ params }) => {
        this.#onUpdate(params);
      })
      .onRequest('session/request_permission', async ({ params }) =>
        this.#onPermission(params),
      );

    const conn = app.connect(this.#proc.stream);
    this.#conn = conn;

    // A dead process is otherwise indistinguishable from a slow one: the request
    // simply never resolves. Surface the exit instead of hanging.
    void this.#proc.exited.then((code) => {
      this.#exit = { code };
      const queue = this.#turn;
      if (queue !== undefined) {
        queue.push(this.#exitError(code));
        // Ambiguous, not failed. The process is gone, so we cannot establish
        // whether the prompt was consumed before it died -- and that distinction
        // is exactly what gates quarantine rather than a blind retry.
        queue.push({ kind: 'turn-ended', terminal: 'ambiguous' });
        queue.end();
      }
      conn.close();
    });

    const init = await conn.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: CLIENT_CAPABILITIES,
    });

    const caps = init.agentCapabilities ?? {};
    const canResume = caps.sessionCapabilities?.resume != null;
    const canLoad = caps.loadSession === true;
    const canClose = caps.sessionCapabilities?.close != null;
    const codex = this.#codexMode !== undefined;
    const adapter = init.agentInfo?.name;
    if (codex && adapter !== '@agentclientprotocol/codex-acp') {
      throw new Error('Expected @agentclientprotocol/codex-acp. Check the codex-acp executable.');
    }
    if (!codex && (adapter === '@agentclientprotocol/codex-acp' || adapter === '@zed-industries/codex-acp' || adapter === 'codex-acp')) {
      throw new Error('Configure agent.command as codex-acp so the gateway can enforce its permission mode');
    }
    const text = withTools
      ? [opts.session?.systemPrompt, TOOL_INSTRUCTIONS].filter(Boolean).join('\n\n')
      : opts.session?.systemPrompt;
    const prompt = text === undefined ? {} : { systemPrompt: { mode: 'append', content: [{ type: 'text', text }] } };
    const skills = opts.session?.codexSkills;
    let additionalDirectories: string[] | undefined;
    const sessionCaps = caps.sessionCapabilities;
    if (codex && text && !(sessionCaps && 'systemPrompt' in sessionCaps && sessionCaps.systemPrompt)) {
      throw new Error('Codex ACP adapter lacks systemPrompt support. Upgrade the adapter.');
    }
    if (skills?.files.length) {
      if (!caps.sessionCapabilities?.additionalDirectories) {
        throw new Error('Codex ACP adapter lacks additionalDirectories support. Upgrade the adapter.');
      }
      const dir = stageCodexSkills(skills.root, skills.key, skills.files);
      additionalDirectories = [dir];
      void this.#proc.exited.then(() => rmSync(dir, { recursive: true, force: true })).catch(() => {
        // An abandoned disposable copy must never be reused.
      });
    }

    // An agent may refuse the id: one another agent made, before the role changed
    // agents, or one its own store no longer has. A refusal is an error response,
    // so the next way is tried, ending in a fresh session and replay. A dead
    // process is not a refusal (its request rejects with a plain Error) and
    // still fails the start: a fresh session would hide the crash.
    const refused: string[] = [];
    // The skill selection on every way in: it does not survive a resume or a
    // load on its own (traex renderer spec §2, §5).
    const meta = codex
      ? { ...prompt, ...(additionalDirectories ? { additionalDirectories } : {}) }
      : opts.session === undefined ? {} : { _meta: { trae: { options: { skills: [...opts.session.skills] } } } };
    if (opts.providerSessionId !== undefined && (canResume || canLoad)) {
      // Some agents omit a mode on restore. Check the process with a probe
      // first (§3.2). Codex must also confirm the mode on the actual session.
      let probed: string | undefined;
      let unchecked: { detail?: string } = {};
      if (canClose) probed = await this.#probe(conn, config, opts.cwd);
      else if (codex) throw new Error('Codex ACP requires session/close to verify a resume');
      else if (this.#unsupervised) throw new Error(NO_PROBE_REFUSAL);
      else unchecked = { detail: UNCHECKED_RESUME };
      // The mode a resume or load answers with, if any, is checked too. An
      // agent may answer either with a null result, which carries no mode.
      const resumed = (answer: ModeSource | null, id: string): StartResult => {
        this.#sessionId = id;
        return { providerSessionId: id, mode: 'resumed', ...unchecked, ...this.#checkPosture(answer ?? {}, probed) };
      };
      if (canResume) {
        const answer = await answerTo(
          'session/resume',
          conn.agent.request('session/resume', {
            sessionId: opts.providerSessionId,
            cwd: opts.cwd,
            ...meta,
          }),
        );
        if ('value' in answer) return resumed(answer.value, opts.providerSessionId);
        refused.push(answer.refused);
      }
      if (canLoad) {
        // `session/load` replays the agent's own history back at us as
        // notifications. We deliberately do not forward them: the log is the
        // system of record, and re-emitting history as if it were new output
        // would duplicate everything the user has already read.
        const answer = await answerTo(
          'session/load',
          conn.agent.request('session/load', {
            sessionId: opts.providerSessionId,
            cwd: opts.cwd,
            mcpServers: [],
            ...meta,
          }),
        );
        if ('value' in answer) return resumed(answer.value, opts.providerSessionId);
        refused.push(answer.refused);
      }
    }

    if (opts.providerSessionId !== undefined && !canResume && !canLoad) {
      refused.push('the agent offers neither session/resume nor session/load');
    }

    // TRAE retains instructions on resume. Codex receives them on all paths.
    const created: NewSessionResponse = await conn.agent.request('session/new', {
      cwd: opts.cwd,
      mcpServers: [],
      ...meta,
      ...prompt,
    });
    this.#sessionId = created.sessionId;
    // Checked before any prompt, a replayed one included (the ACP supervision
    // spec §3.2): a refused start closes this session and sends nothing.
    const agentMode = this.#checkPosture(created);

    // Never for an unsupervised role, on any path to a new session (§3.4).
    const unreplayed = (codex || this.#unsupervised) && (opts.replay ?? []).length > 0;
    if (unreplayed) refused.push(codex ? 'Codex started fresh without replaying past actions' : NO_REPLAY);
    const mode: StartMode = !unreplayed && (await this.#maybeReplay(opts)) ? 'replayed' : 'fresh';
    // A start never returns a runtime closed for its posture (§3.2).
    if (this.#postureMessage !== undefined) throw new Error(this.#postureMessage);
    return {
      providerSessionId: created.sessionId,
      mode,
      ...(refused.length === 0 ? {} : { detail: refused.join('; ') }),
      ...agentMode,
    };
  }

  /**
   * The probe before a resume or a load (the ACP supervision spec §3.2): a new
   * session with the session's `cwd` and nothing else, its mode read, and the
   * session closed, then the rule applied to that mode. A probe that cannot be
   * made or closed fails the start: it never falls through to a resume or a
   * fresh session. `#sessionId` is unset meanwhile, so its updates are dropped.
   */
  async #probe(conn: ClientConnection, config: AcpDriverConfig, cwd: string): Promise<string | undefined> {
    const probe: NewSessionResponse = await conn.agent.request('session/new', { cwd, mcpServers: [] });
    const reported = reportedMode(probe);
    const ms = config.probeCloseMs ?? PROBE_CLOSE_MS;
    const closed = await within(refusal('session/close', conn.agent.request('session/close', { sessionId: probe.sessionId })), ms);
    if (closed === TIMED_OUT) throw new Error(`the posture probe's session/close was not answered within ${ms / 1000} s`);
    if (closed !== undefined) throw new Error(`the posture probe could not be closed: ${closed}`);
    this.#checkPosture(probe);
    return reported;
  }

  /**
   * Refuse a session whose agent's mode is not the posture the role declares
   * (the ACP supervision spec §3.1), by throwing; else the mode, as the start
   * note gives it, for `StartResult.agentMode`.
   */
  #checkPosture(source: ModeSource, probed?: string): { agentMode?: string } {
    if (this.#codexMode && (this.#codexStartupConflict || !codexModeMatches(source, this.#codexMode))) {
      throw new Error(`${POSTURE_MISMATCH}: Codex did not confirm ${this.#codexMode} mode`);
    }
    const reported = reportedMode(source) ?? probed;
    const refusal = postureRefusal(this.#unsupervised, reported);
    if (refusal !== undefined) throw new Error(refusal);
    return reported === undefined ? {} : { agentMode: cutMode(reported) };
  }

  /**
   * Replay prior prompts into a fresh session.
   *
   * Replayed prompts are driven to completion and their output is discarded: the
   * user has already seen it, and re-rendering it would look like the agent
   * repeating itself. What we are buying is the agent's *internal* state, not its
   * output.
   */
  async #maybeReplay(opts: StartOptions): Promise<boolean> {
    const replay = opts.replay ?? [];
    if (replay.length === 0) return false;
    for (const input of replay) {
      for await (const event of this.prompt(input)) {
        // Intentionally drained without forwarding. A permission request is
        // refused: the prompt already did its work when it was first sent, and
        // nobody is shown a card while a session starts, so an unanswered
        // request would block the start forever.
        // Once, never `reject_always`: that would leave a rule in the new session
        // refusing the tool in later, live turns without a card.
        if (event.kind === 'permission-request') {
          const once = event.options.find((o) => o.kind === 'reject_once');
          event.resolve(once === undefined ? { kind: 'cancelled' } : { kind: 'selected', optionId: once.optionId });
        }
      }
      // A session that left approvals during replay fails the start (§3.2).
      if (this.#postureMessage !== undefined) throw new Error(this.#postureMessage);
      // Replay is part of the start: a process that died during it leaves no
      // runtime to hand back, so the start fails as it would during resume.
      if (this.#exit !== undefined) throw new Error(this.#exitError(this.#exit.code).message);
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Prompting
  // -------------------------------------------------------------------------

  prompt(input: PromptInput): AsyncIterable<DriverEvent> {
    const refused = this.#postureMessage;
    if (refused !== undefined) {
      // Closed for its posture: nothing is sent, and the turn fails with why,
      // rather than end ambiguous on a connection that is gone (§3.2).
      const ended = new EventQueue();
      ended.push({ kind: 'error', message: refused, retryable: false });
      ended.push({ kind: 'turn-ended', terminal: 'failed' });
      ended.end();
      return { [Symbol.asyncIterator]: () => ({ next: () => ended.next() }) };
    }
    const conn = this.#conn;
    const sessionId = this.#sessionId;
    if (conn === undefined || sessionId === undefined) {
      throw new Error('runtime not established');
    }
    if (this.#turn !== undefined) {
      // Serialization is the session actor's job. If two prompts reach here the
      // actor is broken, and continuing would interleave two turns' output into
      // one stream with no way to tell them apart afterwards.
      throw new Error('a turn is already in flight on this runtime');
    }

    const queue = new EventQueue();
    this.#codexActions.clear();
    this.#turn = queue;
    this.#emitted = 0;
    this.#stderrMark = this.#proc.stderrBytes();

    const blocks: ContentBlock[] = [{ type: 'text', text: input.text }];
    if (input.turnHint !== undefined) blocks.push({ type: 'text', text: '\n\n' + input.turnHint });
    for (const path of input.paths) {
      // Paths, not bytes. See PromptInput.
      blocks.push({ type: 'resource_link', uri: `file://${path}`, name: path });
    }

    void (async () => {
      try {
        const response = await conn.agent.request('session/prompt', {
          sessionId,
          prompt: blocks,
        });
        const silent = this.#silentTurnError();
        if (silent !== undefined) queue.push(silent);
        queue.push({ kind: 'turn-ended', terminal: terminalFor(response.stopReason) });
      } catch (err) {
        // Whether this was the agent failing a request or the process dying under
        // it decides what the user is told, and the two arrive in either order.
        const exit = await this.#awaitExit();
        queue.push(
          exit === undefined
            ? {
                kind: 'error',
                message: err instanceof Error ? err.message : String(err),
                retryable: false,
                raw: err,
              }
            : { ...this.#exitError(exit.code), raw: err },
        );
        // The request threw, so we know it did not complete -- but not whether
        // the agent acted on it first. Ambiguous is the honest terminal.
        queue.push({ kind: 'turn-ended', terminal: 'ambiguous' });
      } finally {
        queue.end();
        if (this.#turn === queue) this.#turn = undefined;
      }
    })();

    return {
      [Symbol.asyncIterator]: () => ({ next: () => queue.next() }),
    };
  }

  /** The exit, if the process is already gone or goes within the grace period. */
  async #awaitExit(): Promise<{ code: number | null } | undefined> {
    if (this.#exit !== undefined) return this.#exit;
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), EXIT_GRACE_MS);
      timer.unref();
    });
    try {
      await Promise.race([this.#proc.exited, grace]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return this.#exit;
  }

  /**
   * The diagnostic for a turn that reported success and produced nothing.
   *
   * An agent can fail internally and still answer `session/prompt` with
   * `end_turn`: a bad model id, an expired credential, a tool that threw. The
   * protocol says the turn ended, the card says "finished with no output", and
   * the explanation is sitting in stderr where nobody sees it. That combination
   * -- a clean terminal, zero updates, and stderr written *during the turn* --
   * is not a turn with nothing to say, so hand over what the agent said.
   *
   * Only what the turn itself wrote. The tail is a ring buffer that outlives the
   * turn, so a start-up banner ("Authenticated as ...") is still in it long
   * afterwards, and quoting that as the reason for a later empty turn sends
   * someone off debugging their credentials. Nothing written during the turn
   * means no evidence, and saying nothing beats inventing a cause.
   *
   * Not an error terminal either: the agent claimed success and we have no
   * standing to overrule it. This only adds the evidence.
   */
  #silentTurnError(): Extract<DriverEvent, { kind: 'error' }> | undefined {
    if (this.#emitted > 0) return undefined;
    const added = this.#proc.stderrBytes() - this.#stderrMark;
    if (added <= 0) return undefined;
    const tail = this.#proc.stderrTail();
    const during = tail.slice(Math.max(0, tail.length - added)).trim();
    if (during === '') return undefined;
    return {
      kind: 'error',
      message:
        'the agent reported success but produced no output, and wrote: ' + during.slice(-500),
      // Nothing here says the work was impossible -- a bad model id is fixed by
      // configuration, and the same prompt then succeeds.
      retryable: true,
    };
  }

  #exitError(code: number | null): Extract<DriverEvent, { kind: 'error' }> {
    const tail = this.#proc.stderrTail().trim();
    return {
      kind: 'error',
      message:
        `agent process exited (code ${String(code)}) mid-turn` +
        (tail === '' ? '' : `: ${tail.slice(-500)}`),
      // Retryable: nothing about a dead process says the work itself was
      // impossible. Whether it is retried is the core's decision, not ours.
      retryable: true,
    };
  }

  #onUpdate(params: SessionNotification): void {
    // During a probe or load, ignore history but check Codex mode announcements.
    // Once established, only the active session can change its posture.
    if (this.#sessionId !== undefined && params.sessionId !== this.#sessionId) return;
    const mode = updatedMode(params.update);
    // A conflicting Codex announcement must not be hidden by a later response,
    // including when an update precedes the session id in the handshake.
    if (this.#codexMode && (params.update.sessionUpdate === 'config_option_update'
      ? !codexModeMatches(params.update, this.#codexMode, false)
      : params.update.sessionUpdate === 'current_mode_update' && mode !== this.#codexMode)) {
      if (this.#sessionId === undefined) this.#codexStartupConflict = true;
      else this.#closeForPosture(mode ?? '');
      return;
    }
    if (this.#sessionId === undefined) return;
    if (!this.#codexMode && !this.#unsupervised && mode !== undefined && postureOf(mode) === 'bypass') {
      this.#closeForPosture(mode);
    }
    const queue = this.#turn;
    // Updates outside a turn are dropped rather than buffered. They arrive during
    // `session/load` replay, and buffering them would deliver the agent's entire
    // history as the first thing the next turn emits.
    if (queue === undefined) return;
    if (this.#codexMode && params.update.sessionUpdate === 'tool_call') {
      const call = params.update;
      this.#codexActions.set(call.toolCallId, codexAction(call.title, call.rawInput));
    }
    const event = toDriverEvent(params.update);
    if (event !== undefined) {
      this.#emitted += 1;
      queue.push(event);
    }
  }

  /**
   * Close the runtime for its posture (the ACP supervision spec §3.2): marked
   * closed before anything else, so no later prompt reaches the agent; an open
   * turn ended `failed` with why; the process killed at once, with no courtesy
   * `session/close`, which an agent acting without approvals need not answer
   * promptly; and the start's `onClosed` told.
   */
  #closeForPosture(mode: string): void {
    if (this.#closedReason !== undefined) return;
    this.#closedReason = 'posture';
    this.#closed = true;
    const message = this.#codexMode
      ? `${POSTURE_MISMATCH}: Codex changed its configured ${this.#codexMode} mode. The session was stopped.`
      : midSessionRefusal(mode);
    this.#postureMessage = message;
    const open = this.#turn;
    if (open !== undefined) {
      this.#turn = undefined;
      open.push({ kind: 'error', message, retryable: false });
      open.push({ kind: 'turn-ended', terminal: 'failed' });
      open.end();
    }
    void this.#proc.kill({ immediate: true });
    try {
      this.#onClosed?.('posture');
    } catch {
      // The caller's: a throw must not reach the transport that delivered the update.
    }
  }

  /**
   * Serve `session/request_permission`.
   *
   * This blocks the agent until it resolves. That is the mechanism, not a
   * side-effect, and it is why every path out of here must eventually answer:
   * an exception that escapes without answering does not fail the turn, it hangs
   * the agent indefinitely.
   */
  #onPermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    return new Promise<RequestPermissionResponse>((resolve) => {
      const answer = (outcome: PermissionOutcome): void => {
        resolve({
          outcome:
            outcome.kind === 'cancelled'
              ? { outcome: 'cancelled' }
              : { outcome: 'selected', optionId: outcome.optionId },
        });
      };

      const queue = this.#turn;
      if (queue === undefined || params.sessionId !== this.#sessionId) {
        // No turn to attribute this to, or one for another session, and therefore
        // nobody to ask. Cancel rather than leave the agent blocked on a question
        // that will never be shown.
        answer({ kind: 'cancelled' });
        return;
      }

      // Never persist an approval across users of a shared Codex account.
      const options = this.#codexMode
        ? params.options.filter((o) => o.kind === 'allow_once' || o.kind === 'reject_once')
        : params.options;
      if (this.#codexMode && !options.length) return answer({ kind: 'cancelled' });
      let answered = false;
      queue.push({
        kind: 'permission-request',
        requestId: String(params.toolCall.toolCallId),
        action: this.#codexActions.get(params.toolCall.toolCallId) ?? params.toolCall.title ?? String(params.toolCall.toolCallId),
        options: options.map(toPermissionOption),
        raw: params,
        resolve: (outcome) => {
          // Guarded because the core reaches this from several places -- a click, a
          // text reply, cancellation, teardown -- and a double-resolve would
          // otherwise silently keep the first answer while the second path
          // believes it succeeded.
          if (answered) return;
          answered = true;
          answer(this.#codexMode && outcome.kind === 'selected' && !options.some((o) => o.optionId === outcome.optionId)
            ? { kind: 'cancelled' } : outcome);
        },
      });
    });
  }

  async cancel(): Promise<void> {
    const conn = this.#conn;
    const sessionId = this.#sessionId;
    if (conn === undefined || sessionId === undefined) return;
    try {
      await conn.agent.notify('session/cancel', { sessionId });
    } catch {
      // Best-effort. The turn's terminal comes from the prompt response, which
      // reports `cancelled` on its own; a failed notify does not change that.
    }
  }

  /**
   * Idempotent, never throws.
   *
   * `session/close` is attempted as a courtesy and its result is ignored. It is
   * not a durability boundary: the process can die without it, so nothing may
   * treat a successful close as evidence a turn completed.
   */
  async close(): Promise<void> {
    if (this.#closedReason === 'posture') {
      // Already killed, with no session/close sent; only the kill is awaited (§3.2).
      await this.#proc.kill({ immediate: true });
      try {
        this.#conn?.close();
      } catch {
        // Already closed.
      }
      return;
    }
    if (this.#closed) return;
    this.#closed = true;

    // Settle an open turn *before* any teardown. Killing the process first lets
    // the transport's own "connection closed" rejection reach the queue, and that
    // path reports `ambiguous` -- which would quarantine a session over a shutdown
    // we chose ourselves. Closing is a decision, so the terminal is `cancelled`.
    const open = this.#turn;
    if (open !== undefined) {
      this.#turn = undefined;
      open.push({ kind: 'turn-ended', terminal: 'cancelled', detail: 'runtime closed' });
      open.end();
    }

    const conn = this.#conn;
    const sessionId = this.#sessionId;
    if (conn !== undefined && sessionId !== undefined) {
      try {
        const closing = conn.agent.request('session/close', { sessionId });
        if (this.#codexMode) await within(closing, PROBE_CLOSE_MS);
        else await closing;
      } catch {
        // Optional method, possibly unimplemented, possibly a dead connection.
      }
    }
    try {
      conn?.close();
    } catch {
      // Already closed.
    }
    await this.#proc.kill();
  }
}

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

function toPermissionOption(o: AcpPermissionOption): PermissionOption {
  return { optionId: o.optionId, name: o.name, kind: o.kind };
}

/**
 * ACP `stopReason` -> our terminal.
 *
 * `refusal` maps to `completed`, not `failed`: the agent ran and declined, which
 * is a legitimate outcome to show the user, not an error to retry. Retrying a
 * refusal just produces the same refusal.
 */
function terminalFor(stop: StopReason): TurnTerminal {
  switch (stop) {
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'ambiguous';
  }
}

/** Returns undefined for updates the gateway has no projection for. */
function toDriverEvent(update: SessionUpdate): DriverEvent | undefined {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = textOf(update.content);
      return text === undefined ? undefined : { kind: 'message-chunk', text };
    }
    case 'agent_thought_chunk': {
      const text = textOf(update.content);
      return text === undefined ? undefined : { kind: 'thought-chunk', text };
    }
    case 'tool_call':
      return {
        kind: 'tool-call',
        toolCallId: String(update.toolCallId),
        title: update.title,
        status: update.status ?? 'pending',
        raw: update,
      };
    case 'tool_call_update':
      return {
        kind: 'tool-call-update',
        toolCallId: String(update.toolCallId),
        status: update.status ?? 'pending',
        raw: update,
      };
    case 'plan':
    case 'plan_update':
      return { kind: 'plan', raw: update };
    case 'usage_update':
      return { kind: 'usage', raw: update };
    default:
      // Unknown update types are dropped, not errors. The protocol grows by
      // adding them, and an exhaustive switch that throws would make every SDK
      // upgrade a breaking change.
      return undefined;
  }
}

function textOf(content: ContentBlock): string | undefined {
  return content.type === 'text' ? content.text : undefined;
}
