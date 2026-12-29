import { timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/open.js';
import { appendEvent, lastAgentEventAt, lastSeq, readEvents } from '../db/events.js';
import {
  bumpGeneration,
  clearProviderSessionId,
  getSession,
  observeProviderSessionId,
  setExecution,
  setState,
} from '../db/sessions.js';
import { createTurn, endTurn, getTurn, openTurns, setTurnState } from '../db/turns.js';
import {
  createApproval,
  getApproval,
  pendingForSession,
  resolveApproval,
  setApprovalCard,
} from '../db/approvals.js';
import { advanceCursor, resolveBinding, setActiveCard } from '../db/bindings.js';
import { CardWriter } from '../channel/card-writer.js';
import { forDisplay } from '../channel/escape.js';
import type { Channel, SendTarget } from '../channel/types.js';
import type {
  AgentRuntime,
  Driver,
  DriverEvent,
  PermissionOutcome,
  PromptInput,
} from '../driver/types.js';
import type {
  ApprovalRow,
  BindingKey,
  Event,
  NewEvent,
  Principal,
  RuntimePresence,
  SessionRow,
  TurnTerminal,
} from '../types.js';
import { BOOT_ID, approvalNonce, newApprovalId, newTurnId, replyUuid, sendUuid, turnIdempotencyKey } from './ids.js';
import type { LaunchSession } from '../render/types.js';
import { redactKnownSecrets } from '../secrets.js';
import { ChatQueue } from './chat-queue.js';
import { projectSessionStatus, type StatusView } from './status.js';
import type { Clock } from '../time.js';
import { systemClock } from '../time.js';

/**
 * The single writer for one session.
 *
 * Everything that mutates a session goes through one of these. That is what makes
 * `seq` allocation correct, serializes input arriving from several places at once,
 * and removes an entire class of interleaving bug rather than defending against it
 * case by case.
 *
 * Two things are deliberately **not** serialized, and the distinction is
 * load-bearing:
 *
 * - `submit` goes through the mailbox. Prompts must run in order.
 * - `cancel`, `resolveFromCard`, `status` and `close` **bypass** it. Each one
 *   exists to act on work that is currently in flight. A `/stop` queued behind the
 *   turn it cancels never runs; an approval queued behind the turn it would unblock
 *   deadlocks the session against itself.
 *
 * The bypassing methods are therefore written to be safe against concurrent turn
 * execution, which mostly means: re-read state after every `await`, and check the
 * generation before acting on anything decided before one.
 */

/** Prompts replayed when the agent cannot resume natively. See `#replayInputs`. */
export const REPLAY_MAX_TURNS = 50;

/** Why a session went cold when its runtime was closed for its posture (the ACP supervision spec §3.5). */
export const POSTURE_CLOSED = 'approval posture mismatch: the agent left approvals while it ran, so the next start makes a new session';

/** Queued prompts per session before submission is refused outright. */
export const MAX_MAILBOX_DEPTH = 32;

/**
 * Thrown when the mailbox is full.
 *
 * A distinct type because the caller must *tell the user*. A refusal that is
 * caught and logged is worse than no cap at all: the message is gone and the only
 * record is in a file nobody is reading.
 */
export class MailboxFull extends Error {
  constructor(
    readonly sessionId: string,
    readonly depth: number,
  ) {
    super(`session ${sessionId} has ${depth} prompts queued; refusing more`);
    this.name = 'MailboxFull';
  }
}

/** Thrown when a session may not be started automatically. */
export class SessionHeld extends Error {
  constructor(readonly sessionId: string) {
    super(`session ${sessionId} is quarantined and will not be resumed automatically`);
    this.name = 'SessionHeld';
  }
}

export interface SubmitRequest {
  /** The inbound message that caused this turn. Keys idempotency. */
  messageId: string;
  appId: string;
  input: PromptInput;
  /** Origin of this prompt, even when /attach reuses another thread's actor. */
  chatBinding?: BindingKey;
  /** The message this turn's card should quote. See `SendTarget.replyTo`. */
  replyTo?: string;
  /** A turn the board woke (wake spec §6.2): recorded in its `turn_submitted`, and shown on its card. */
  origin?: { wake: { id: number; by: string; name: string } };
  /** Called once, just after `createTurn`: whether this submit made the turn, or found it made (wake spec §5.5). */
  onTurn?: (turn: { created: boolean }) => void;
  /** Called once, when the prompt is handed to the agent, after the runtime started (wake spec §5.5). */
  onPrompted?: () => void;
  /** Runtime-only context for this prompt. Never persist it in the user's message or replay it. */
  turnHint?: (turnId: string) => string;
}

/** How long a woken turn's setter's name may be in its `turn_submitted`: a name's cut in chat (kanban spec §9.3). */
const WAKE_NAME_MAX = 80;

/** A woken turn's setter's name as recorded (wake spec §6.1): masked, on one line, cut at 80. */
function wakeName(name: string): string {
  const line = redactKnownSecrets(name).replace(/\s+/g, ' ').trim();
  const chars = [...line];
  return chars.length <= WAKE_NAME_MAX ? line : `${chars.slice(0, WAKE_NAME_MAX - 1).join('')}…`;
}

export interface CardResolution {
  approvalId: string;
  optionId: string;
  /** From `action.value`. Untrusted; proves only which card this was rendered on. */
  nonce: string;
  /** Resolved from `operator.openId`, never from the card payload. */
  principal: Principal;
  via: string;
}

export interface ApprovalReport {
  kind: 'resolved' | 'already' | 'stale' | 'unknown' | 'bad_option';
  /** One line, safe to post back to the chat. */
  message: string;
  /**
   * Whether a blocked agent was actually released.
   *
   * False after a restart: the answer is recorded, but the RPC that was waiting
   * for it died with the process that owned it. Saying "done" in that case is a
   * lie the user will discover when nothing happens.
   */
  unblocked: boolean;
}

export interface SessionActorDeps {
  db: Db;
  sessionId: string;
  driver: Driver;
  channel: Channel;
  /** Where this session's card and approvals are posted. */
  key: BindingKey;
  target: SendTarget;
  /** Absolute, realpath-resolved workspace root. */
  cwd: string;
  /** Extra environment for this session's agent, passed to every start (spec §2.4 item 3). */
  env?: Readonly<Record<string, string>> | undefined;
  /** Extra arguments for this session's agent, passed to every start (plan R). */
  args?: readonly string[] | undefined;
  /** A rendered TRAE CLI run's system prompt and skills, passed to every start (traex renderer spec §5). */
  session?: LaunchSession | undefined;
  clock?: Clock;
  /** Metadata-only progress hook. Never given agent text or user content. */
  note?: (line: string) => void;
  /**
   * The agent's plan, as each `plan` update gave it, once it is in the log: how
   * a board run's todo list reaches its card from an ACP agent. A throw is noted
   * and does not touch the turn.
   */
  plan?: (raw: unknown) => void;
}

interface PendingPermission {
  approvalId: string;
  turnId: string;
  generation: number;
  settle: (outcome: PermissionOutcome) => void;
  settled: boolean;
}

export class SessionActor {
  readonly sessionId: string;
  readonly #db: Db;
  readonly #driver: Driver;
  readonly #channel: Channel;
  readonly #key: BindingKey;
  readonly #cwd: string;
  readonly #env: Readonly<Record<string, string>> | undefined;
  readonly #args: readonly string[] | undefined;
  readonly #session: LaunchSession | undefined;
  readonly #clock: Clock;
  readonly #note: (line: string) => void;
  readonly #plan: ((raw: unknown) => void) | undefined;
  readonly #cardWriter: CardWriter;

  #tail: Promise<void> = Promise.resolve();
  #depth = 0;
  readonly #chat: ChatQueue | undefined;
  #runtime: AgentRuntime | undefined;
  /** Keyed by approvalId. The gateway's half of a blocked agent RPC. */
  readonly #pending = new Map<string, PendingPermission>();
  #closed = false;

  constructor(deps: SessionActorDeps) {
    this.sessionId = deps.sessionId;
    this.#db = deps.db;
    this.#driver = deps.driver;
    this.#channel = deps.channel;
    this.#key = deps.key;
    this.#chat = (deps.key.channel === 'lark' || deps.key.channel === 'telegram') ? new ChatQueue() : undefined;
    this.#cwd = deps.cwd;
    this.#env = deps.env;
    this.#args = deps.args;
    this.#session = deps.session;
    this.#clock = deps.clock ?? systemClock;
    this.#note = deps.note ?? (() => undefined);
    this.#plan = deps.plan;

    const db = this.#db;
    const sessionId = this.sessionId;
    const key = this.#key;
    const clock = this.#clock;

    this.#cardWriter = new CardWriter({
      channel: deps.channel,
      target: deps.target,
      readEvents: (after, through) => readEvents(db, sessionId, after, through),
      onRendered: (through) => advanceCursor(db, key, sessionId, through),
      onCardChanged: (messageId) =>
        setActiveCard(db, key, sessionId, {
          cardId: null,
          messageId,
          createdAt: messageId === null ? null : clock.now(),
        }),
      sendUuid: (seq) => sendUuid(key.appId, sessionId, seq),
      clock,
      // Prefixed, because a card failure is otherwise indistinguishable in the log
      // from a session failure -- and they are fixed in different places.
      note: (line) => this.#note(`card ${sessionId}: ${line}`),
    });

    // Adopt the persisted render cursor, so a restart re-renders from where the
    // last card got to rather than from the top of the log.
    const binding = resolveBinding(db, key);
    if (binding !== undefined) this.#cardWriter.resumeFrom(binding.cursorSeq);
  }

  // -------------------------------------------------------------------------
  // Serialized: prompts
  // -------------------------------------------------------------------------

  /**
   * Queue a prompt. Resolves with the turn's terminal.
   *
   * Rejects only for refusals the user has to be told about -- a full mailbox, a
   * quarantined session. Everything else that goes wrong becomes a terminal, and
   * `ambiguous` is a terminal too.
   */
  submit(req: SubmitRequest): Promise<TurnTerminal> {
    return this.#enqueue(() => this.#runTurn(req), req);
  }

  /** Accepted chat prompts, including the running one, excluding internal cleanup. */
  get promptCount(): number {
    return this.#chat?.size ?? this.#depth;
  }

  /** All mailbox work. The waker must also wait for runtime cleanup. */
  get queued(): number {
    return this.#depth;
  }

  #enqueue<T>(fn: () => Promise<T>, prompt?: SubmitRequest): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(`session ${this.sessionId} is closed`));
    if (this.#depth >= MAX_MAILBOX_DEPTH) {
      return Promise.reject(new MailboxFull(this.sessionId, this.#depth));
    }
    this.#depth += 1;
    const finish = prompt && this.#chat?.accept({
      acceptedAt: this.#clock.now(),
      binding: prompt.chatBinding ?? this.#key,
      wake: prompt.origin !== undefined,
      replyTo: prompt.replyTo,
    });
    const work = this.#tail.then(fn);
    const result = finish ? work.finally(finish) : work;
    // A rejecting task must not poison the mailbox: the next prompt still runs.
    // A dead mailbox reproduces exactly the stuck-session failure the cap exists
    // to prevent, one level down.
    this.#tail = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.#depth -= 1;
      });
    return result;
  }

  /** A submitter's callback (wake spec §6.1): a throw from it is noted, and never fails the turn. */
  #callback(name: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.#note(`${name} threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #runTurn(req: SubmitRequest): Promise<TurnTerminal> {
    // A runtime that has closed since the last turn, its process gone or closed
    // by its driver, is torn down before the turn is made (the ACP supervision
    // spec §3.5): the turn is then made at the new generation, and starts a new
    // runtime, rather than be sent to one that cannot take it.
    if (this.#runtime?.closed === true) await this.#dropClosedRuntime();
    const session = this.#requireSession();
    const idempotencyKey = turnIdempotencyKey(req.appId, req.messageId);

    const { turn, created } = createTurn(
      this.#db,
      {
        sessionId: this.sessionId,
        turnId: newTurnId(),
        generation: session.generation,
        idempotencyKey,
      },
      this.#clock.now(),
    );

    this.#callback('onTurn', () => req.onTurn?.({ created }));

    // A redelivery that got past `seen_messages` lands here. The turn already
    // exists, so re-prompting would run the same instruction twice -- which for an
    // agent with write access is not a cosmetic duplicate.
    if (!created) {
      this.#note(`duplicate submit for turn ${turn.turnId}`);
      return turn.terminal ?? 'ambiguous';
    }

    const turnId = turn.turnId;
    const generation = turn.generation;
    this.#append({
      type: 'turn_submitted',
      actor: 'user',
      turnId,
      generation,
      // `replyTo` is in the log rather than held in memory so that a card
      // re-rendered after a restart still quotes the question it answers.
      payload: {
        text: req.input.text,
        paths: req.input.paths,
        messageId: req.messageId,
        ...(req.replyTo === undefined ? {} : { replyTo: req.replyTo }),
        ...(req.origin === undefined
          ? {}
          : { wake: { id: req.origin.wake.id, by: req.origin.wake.by, name: wakeName(req.origin.wake.name) } }),
      },
    });

    let promptSent = false;
    // False for a runtime closed for its posture, whose prompt() sends nothing (§3.2, §3.4).
    let delivered = true;
    let sawEvent = false;

    try {
      setTurnState(this.#db, this.sessionId, turnId, 'delivering');
      // The current turn is excluded from its own replay: it is appended to the log
      // before the runtime starts, and it is about to be sent as the prompt.
      const runtime = await this.#ensureRuntime(turnId);

      // Re-read after the await. `close` and `cancel` bypass the mailbox, so the
      // generation can have moved while the runtime was starting. Prompting a
      // runtime that a newer generation owns is how a retired session comes back
      // to life and writes to a workspace it no longer holds.
      const fresh = this.#requireSession();
      if (fresh.generation !== generation) {
        endTurn(this.#db, this.sessionId, turnId, 'cancelled', this.#clock.now());
        this.#append({
          type: 'turn_ended',
          actor: 'gateway',
          turnId,
          generation,
          // Never sent, so never replayed (the ACP supervision spec §3.4).
          payload: { terminal: 'cancelled', detail: 'superseded before delivery', delivered: false },
        });
        return 'cancelled';
      }

      setTurnState(this.#db, this.sessionId, turnId, 'running');
      promptSent = true;
      // A runtime closed for its posture sends nothing (the ACP supervision spec §3.5).
      delivered = runtime.closedReason !== 'posture';
      // The prompt reaches the runtime here: the waker counts its wake delivered
      // (wake spec §5.5), and only when the runtime will send it on.
      if (delivered) {
        this.#chat?.delivered(this.#clock.now());
        this.#callback('onPrompted', () => req.onPrompted?.());
      }

      let terminal: TurnTerminal | undefined;
      const input = req.turnHint === undefined ? req.input :
        { ...req.input, turnHint: req.turnHint(turnId) };
      for await (const event of runtime.prompt(input)) {
        sawEvent = true;
        const seen = await this.#onDriverEvent(event, turnId, generation);
        if (seen !== undefined) terminal = seen;
      }

      // A stream that ends without a terminal is not a completion. The driver is
      // contracted to emit one, so its absence means the iterator was torn down
      // under us and we do not know whether the work happened.
      const outcome = terminal ?? 'ambiguous';
      await this.#finishTurn(turnId, generation, outcome, terminal === undefined, promptSent && delivered);
      return outcome;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#append({
        type: 'agent_error',
        actor: 'gateway',
        turnId,
        generation,
        payload: { message, retryable: false },
      });

      // The distinction that decides whether this session is usable afterwards:
      // a failure before the prompt reached the runtime cannot have been acted on,
      // so it is a plain failure. A failure after it, with nothing coming back,
      // means we cannot tell whether the agent consumed the instruction -- and
      // guessing either way is worse than admitting it.
      const outcome: TurnTerminal = promptSent && !sawEvent ? 'ambiguous' : 'failed';
      await this.#finishTurn(turnId, generation, outcome, outcome === 'ambiguous', promptSent && delivered);

      if (err instanceof SessionHeld || err instanceof MailboxFull) throw err;
      return outcome;
    }
  }

  /**
   * Record a turn terminal and clean up after it.
   *
   * `quarantine` is passed rather than derived from `terminal` so the caller keeps
   * the decision: not every ambiguous terminal has the same cause, and holding a
   * session is a heavy enough consequence to be explicit at the call site.
   *
   * `delivered` is whether the prompt was sent: a turn ended without it is
   * marked `delivered: false`, and left out of a later replay (`#replayInputs`).
   */
  async #finishTurn(
    turnId: string,
    generation: number,
    terminal: TurnTerminal,
    quarantine: boolean,
    delivered: boolean,
  ): Promise<void> {
    // Anything still blocked belongs to a turn that is over. Left unresolved, the
    // agent waits forever on a decision nobody will now be asked for.
    this.#releasePending(turnId, 'turn ended');

    const now = this.#clock.now();
    endTurn(this.#db, this.sessionId, turnId, terminal, now, `${BOOT_ID}:${generation}`);
    this.#append({
      type: 'turn_ended',
      actor: 'gateway',
      turnId,
      generation,
      payload: { terminal, ...(delivered ? {} : { delivered: false }) },
    });

    if (quarantine) {
      // An archived or terminated session is final: nobody resumes it, so there
      // is nothing to hold it for, and overwriting that state would undo it.
      const state = this.#requireSession().state;
      if (state !== 'archived' && state !== 'terminated') {
        setState(this.#db, this.sessionId, 'quarantined', now);
        this.#append({
          type: 'session_state_changed',
          actor: 'gateway',
          generation,
          payload: { state: 'quarantined', reason: 'delivery to the agent was ambiguous' },
        });
      }
      // A quarantined session must not keep a runtime it may not use: the whole
      // point of the state is that resuming needs a human decision.
      await this.#teardownRuntime();
      return;
    }

    if (openTurns(this.#db, this.sessionId).length === 0) {
      // Only from a state idle can legitimately replace. A turn that failed
      // *because* the runtime would not start has already set `cold`, and
      // overwriting that with `idle` would leave the database claiming an attached
      // session with nothing attached -- which is the next boot's problem, since
      // that is the state reconciliation reads.
      const state = this.#requireSession().state;
      if (state === 'live' || state === 'initializing') {
        setState(this.#db, this.sessionId, 'idle', now);
      }
    }

    // A runtime that closed during the turn is torn down now, not at the next
    // message, and the session left cold (the ACP supervision spec §3.5).
    if (this.#runtime?.closed === true) await this.#dropClosedRuntime();
  }

  // -------------------------------------------------------------------------
  // Driver events
  // -------------------------------------------------------------------------

  /** Returns a terminal when the event was one. */
  async #onDriverEvent(
    event: DriverEvent,
    turnId: string,
    generation: number,
  ): Promise<TurnTerminal | undefined> {
    switch (event.kind) {
      case 'message-chunk':
        this.#append({
          type: 'agent_message_chunk',
          actor: 'agent',
          turnId,
          generation,
          payload: { text: event.text },
        });
        return undefined;

      case 'thought-chunk':
        this.#append({
          type: 'agent_thought_chunk',
          actor: 'agent',
          turnId,
          generation,
          payload: { text: event.text },
        });
        return undefined;

      case 'tool-call':
        this.#append({
          type: 'tool_call',
          actor: 'agent',
          turnId,
          generation,
          payload: {
            toolCallId: event.toolCallId,
            title: event.title,
            status: event.status,
            raw: event.raw,
          },
        });
        return undefined;

      case 'tool-call-update':
        this.#append({
          type: 'tool_call_update',
          actor: 'agent',
          turnId,
          generation,
          payload: { toolCallId: event.toolCallId, status: event.status, raw: event.raw },
        });
        return undefined;

      case 'plan':
        this.#append({ type: 'plan', actor: 'agent', turnId, generation, payload: event.raw });
        try {
          this.#plan?.(event.raw);
        } catch (err) {
          this.#note(`plan hook threw: ${err instanceof Error ? err.message : String(err)}`);
        }
        return undefined;

      case 'usage':
        this.#append({ type: 'usage', actor: 'agent', turnId, generation, payload: event.raw });
        return undefined;

      case 'error':
        this.#append({
          type: 'agent_error',
          actor: 'agent',
          turnId,
          generation,
          payload: { message: event.message, retryable: event.retryable },
        });
        return undefined;

      case 'permission-request':
        await this.#onPermissionRequest(event, turnId, generation);
        return undefined;

      case 'session-observed':
        // Observed, never assumed: on every sighting, what the agent reported.
        observeProviderSessionId(this.#db, this.sessionId, event.providerSessionId);
        this.#append({
          type: 'provider_session_observed',
          actor: 'agent',
          turnId,
          generation,
          payload: {
            providerSessionId: event.providerSessionId,
            mode: event.mode,
            ...(event.detail === undefined ? {} : { detail: event.detail }),
          },
        });
        if (event.detail !== undefined) this.#note(`provider session: ${event.detail}`);
        return undefined;

      case 'turn-ended':
        return event.terminal;
    }
  }

  /**
   * Ask the human, and park the agent until they answer.
   *
   * The approval is written to the log *before* the card is sent. That ordering is
   * what makes a crash between the two recoverable: an approval with no card is a
   * question we can re-ask, while a card with no approval is a button that resolves
   * nothing and cannot be told apart from a forged one.
   */
  async #onPermissionRequest(
    event: Extract<DriverEvent, { kind: 'permission-request' }>,
    turnId: string,
    generation: number,
  ): Promise<void> {
    const approvalId = newApprovalId();
    const now = this.#clock.now();

    createApproval(
      this.#db,
      {
        approvalId,
        sessionId: this.sessionId,
        turnId,
        generation,
        action: event.action,
        payload: event.raw,
        options: event.options,
      },
      now,
    );

    const pending: PendingPermission = {
      approvalId,
      turnId,
      generation,
      settle: event.resolve,
      settled: false,
    };
    this.#pending.set(approvalId, pending);

    this.#append({
      type: 'approval_requested',
      actor: 'agent',
      turnId,
      generation,
      payload: { approvalId, action: event.action, options: event.options },
    });
    setTurnState(this.#db, this.sessionId, turnId, 'awaiting_approval');

    try {
      const sent = await this.#channel.sendApprovalCard(
        { chatId: this.#key.conversationId, threadId: this.#key.threadId },
        {
          approvalId,
          action: event.action,
          options: event.options,
          nonce: approvalNonce(this.sessionId, approvalId, generation),
        },
        // One per approval: keyed on the time, two in one millisecond would share a
        // uuid, and Lark, which sends one message per uuid, would drop the second.
        sendUuid(this.#key.appId, approvalId, generation),
      );
      setApprovalCard(this.#db, approvalId, sent.messageId);
    } catch (err) {
      // We could not ask. Releasing the agent as cancelled is the honest outcome:
      // it will report that it was not permitted to proceed, which is true.
      // Leaving the request pending would hang the turn on a question that was
      // never visible to anyone.
      const message = err instanceof Error ? err.message : String(err);
      this.#append({
        type: 'agent_error',
        actor: 'gateway',
        turnId,
        generation,
        payload: { message: `could not post approval card: ${message}`, retryable: true },
      });
      this.#settle(pending, { kind: 'cancelled' });
    }
  }

  // -------------------------------------------------------------------------
  // Bypassing the mailbox: approvals, cancel, status, close
  // -------------------------------------------------------------------------

  /**
   * Apply a card-button click.
   *
   * Bypasses the mailbox on purpose: the turn this unblocks is the one holding the
   * mailbox. Queueing here is a deadlock with a ten-minute park timer on top of it.
   *
   * Three checks, in order, none redundant:
   *
   * 1. The nonce must match. It binds the boot id and the generation, so a button
   *    rendered before a restart fails here even when session state is otherwise
   *    unchanged.
   * 2. `resolveApproval` re-checks the generation against the log under a
   *    transaction. The nonce proves the card was not altered; only the log can say
   *    whether what it points at is still current.
   * 3. The option must be one the agent offered. Buttons are generated from its
   *    option set, but `action.value` is client-supplied and not verified by Lark.
   */
  resolveFromCard(res: CardResolution): ApprovalReport {
    const row = getApproval(this.#db, res.approvalId);
    if (row === undefined || row.sessionId !== this.sessionId) {
      // The session check matters: `approvalId` arrives from the client, so
      // without it a button from one chat could address another chat's approval.
      return { kind: 'unknown', message: 'That request no longer exists.', unblocked: false };
    }

    const expected = approvalNonce(this.sessionId, row.approvalId, row.generation);
    if (!constantTimeEqual(expected, res.nonce)) {
      return {
        kind: 'stale',
        message:
          'That button belongs to an earlier run of this session. Ask again and I will re-post it.',
        unblocked: false,
      };
    }

    const outcome = resolveApproval(
      this.#db,
      {
        approvalId: res.approvalId,
        optionId: res.optionId,
        // The **session's** current generation, not the approval's. The approval's
        // never changes, so passing it would make the CAS compare the row against
        // itself and always succeed. What has to be established is that the
        // session has not moved on since the card was rendered -- which is a fact
        // about the session, and one that `resolveApproval` re-checks inside its
        // own transaction.
        expectedGeneration: this.#requireSession().generation,
        resolvedBy: res.principal.unionId ?? res.principal.openId,
        resolvedVia: res.via,
      },
      this.#clock.now(),
    );

    switch (outcome.kind) {
      case 'unknown':
        return { kind: 'unknown', message: 'That request no longer exists.', unblocked: false };
      case 'already':
        return {
          kind: 'already',
          message: `Already answered (${forDisplay(optionLabel(outcome.approval, outcome.approval.optionId))}). The first answer stands.`,
          unblocked: false,
        };
      case 'stale':
        return {
          kind: 'stale',
          message:
            'That button belongs to an earlier run of this session. Ask again and I will re-post it.',
          unblocked: false,
        };
      case 'bad_option':
        return {
          kind: 'bad_option',
          message: 'That is not one of the offered options.',
          unblocked: false,
        };
      case 'resolved':
        break;
    }

    this.#append({
      type: 'approval_resolved',
      actor: 'user',
      turnId: outcome.approval.turnId,
      generation: outcome.approval.generation,
      payload: {
        approvalId: res.approvalId,
        optionId: res.optionId,
        // Audit-relevant: who, and through which channel. Both, always.
        resolvedBy: outcome.approval.resolvedBy,
        resolvedVia: outcome.approval.resolvedVia,
      },
    });

    // Redrawn on every resolution, including the one after a restart below: the
    // buttons are what has to stop working, whether or not anything is waiting.
    this.#redrawApproval(outcome.approval, res);

    const waiting = this.#pending.get(res.approvalId);
    if (waiting === undefined) {
      // Recorded but nothing to release. Happens after a restart: the answer is
      // durable, the RPC that wanted it is not.
      return {
        kind: 'resolved',
        message: 'Recorded. The agent that asked is no longer running, so start a new turn.',
        unblocked: false,
      };
    }

    this.#settle(waiting, { kind: 'selected', optionId: res.optionId });
    setTurnState(this.#db, this.sessionId, waiting.turnId, 'running');
    return {
      kind: 'resolved',
      message: `Sent: ${forDisplay(optionLabel(outcome.approval, res.optionId))}.`,
      unblocked: true,
    };
  }

  /**
   * Replace an answered card's buttons with its outcome.
   *
   * Not awaited: `resolveFromCard` is the path that releases a blocked agent, and
   * it must not wait on Feishu to do it. Best effort -- the answer is the decision
   * and is already durable; the card is only a picture of it.
   */
  #redrawApproval(approval: ApprovalRow, res: CardResolution): void {
    const messageId = approval.cardMessageId;
    if (messageId === null) return;
    void this.#channel
      .updateApprovalCard(messageId, {
        action: approval.action,
        choice: optionLabel(approval, res.optionId),
        answeredBy: res.principal.displayName ?? res.principal.openId,
        ...(res.principal.displayName === null || res.principal.displayName === undefined ? { byOpenId: res.principal.openId } : {}),
      })
      .catch((err: unknown) =>
        this.#note(
          `redrawing approval card ${messageId} failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  /**
   * Cancel the current turn.
   *
   * Cancellation is a terminal, not a deletion: the log keeps everything that
   * happened, and the turn ends `cancelled`. Pending approvals are released first,
   * because an agent blocked on a permission RPC cannot observe a cancel.
   */
  async cancel(): Promise<void> {
    this.#releaseAllPending('cancelled');
    const runtime = this.#runtime;
    if (runtime === undefined) return;
    try {
      await runtime.cancel();
    } catch (err) {
      this.#note(`cancel failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  status(): StatusView {
    const session = this.#requireSession();
    return projectSessionStatus({
      session,
      openTurns: openTurns(this.#db, this.sessionId),
      pending: pendingForSession(this.#db, this.sessionId),
      presence: this.presence,
      queuedPrompts: this.#chat?.size ?? 0,
      now: this.#clock.now(),
    });
  }

  chatProgress(view = this.status()): string {
    return this.#chat?.progress(view, this.#clock.now()) ?? view.detail;
  }

  queueSummary(view: StatusView): string {
    const idleAt = view.label === 'idle' || view.label === 'suspended'
      ? lastAgentEventAt(this.#db, this.sessionId) : undefined;
    return this.#chat?.summary(this.#clock.now(), idleAt) ?? '';
  }

  async checkQuietChat(): Promise<void> {
    if (this.#closed || !this.#chat || this.#pending.size > 0) return;
    const now = this.#clock.now();
    const due = this.#chat.warningDue(now);
    if (!due) return;
    const view = this.status();
    if ((view.label !== 'working' && view.label !== 'starting') ||
        view.generation !== due.generation || view.openTurns !== 1) return;
    const turn = getTurn(this.#db, this.sessionId, due.turnId);
    if (!turn || turn.generation !== due.generation ||
        (turn.state !== 'running' && turn.state !== 'delivering')) return;
    const { binding, replyTo } = due;
    if (binding.channel !== this.#key.channel || binding.appId !== this.#key.appId ||
        resolveBinding(this.#db, binding)?.sessionId !== this.sessionId) return;

    // Reserve before channel I/O. A timeout can mean the message landed.
    due.reserve();
    await this.#channel.sendText(
      {
        chatId: binding.conversationId, threadId: binding.threadId, stayInThread: true,
        ...(replyTo === undefined ? {} : { replyTo }),
      },
      `${this.#chat.progress(view, now)} Use \`/status\` to check the queue.`,
      replyUuid(binding.appId, due.turnId, 'chat-quiet'),
    );
  }

  get presence(): RuntimePresence {
    const runtime = this.#runtime;
    // A runtime that has closed is not live (the ACP supervision spec §3.5): the
    // session is there, its agent is not, and the next message starts one.
    if (runtime !== undefined) return runtime.closed ? 'cold' : 'live';
    return this.#requireSession().state === 'cold' ? 'cold' : 'absent';
  }

  /**
   * Release the session.
   *
   * Idempotent, and never throws. The process can die without this running at all,
   * so nothing here may be treated as a durability boundary -- it is a courtesy
   * that makes the visible state honest, not part of the recovery contract.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;

    this.#releaseAllPending('gateway shutting down');
    // Card first. Its close awaits the final write and freezes the typing
    // indicator; doing it after the runtime teardown would leave a card claiming
    // work is in progress for however long shutdown takes.
    // Reported, not just swallowed: the last write of the session is the one the
    // user is left looking at, so losing it is worth a line even though shutdown
    // carries on regardless.
    await this.#cardWriter
      .close()
      .catch((err: unknown) =>
        this.#note(`final card write failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    await this.#teardownRuntime();

    // No broker sidecar in this slice: the runtime dies with the gateway. Saying
    // 'live' in the database after that is a lie the next boot would act on.
    const session = getSession(this.#db, this.sessionId);
    if (session !== undefined && session.state !== 'quarantined' && session.state !== 'terminated') {
      setState(this.#db, this.sessionId, 'cold', this.#clock.now());
    }
  }

  // -------------------------------------------------------------------------
  // Runtime lifecycle
  // -------------------------------------------------------------------------

  /**
   * The attached runtime, starting one if there is none.
   *
   * `excludeTurnId` is the turn being delivered right now. Its `turn_submitted` is
   * already in the log, so without excluding it the prompt would be replayed as
   * history and *then* sent -- running one instruction twice against a workspace
   * the agent can write to.
   */
  async #ensureRuntime(excludeTurnId?: string): Promise<AgentRuntime> {
    const existing = this.#runtime;
    if (existing !== undefined) return existing;

    const session = this.#requireSession();
    // Quarantine outranks liveness. Auto-resuming here is precisely what the state
    // exists to prevent, and it is reachable from the ordinary "user sent a
    // message" path -- so the refusal has to live at the bottom, not in the router.
    if (session.state === 'quarantined') throw new SessionHeld(this.sessionId);

    setState(this.#db, this.sessionId, 'initializing', this.#clock.now());

    const replay = this.#replayInputs(excludeTurnId);
    try {
      const { runtime, result } = await this.#driver.start({
        cwd: this.#cwd,
        providerSessionId: session.providerSessionId ?? undefined,
        replay: replay.length === 0 ? undefined : replay,
        env: this.#env,
        args: this.#args,
        session: this.#session,
        onClosed: (reason) => this.#onRuntimeClosed(reason),
      });
      this.#runtime = runtime;

      // Observed, never assumed. Agents mint their own id and can rotate it, so
      // what gets stored is what the agent just reported -- not what we sent. An
      // empty one is none yet: the CLI driver learns it from a turn, and storing
      // '' would lose a seed the session was created with (spec §2.4 item 5).
      if (result.providerSessionId !== '') {
        observeProviderSessionId(this.#db, this.sessionId, result.providerSessionId);
      }
      setExecution(this.#db, this.sessionId, `${BOOT_ID}:${session.generation}`, this.#driver.id);
      setState(this.#db, this.sessionId, 'live', this.#clock.now());
      this.#append({
        type: 'session_state_changed',
        actor: 'gateway',
        generation: session.generation,
        payload: {
          state: 'live',
          mode: result.mode,
          driver: this.#driver.id,
          ...(result.detail === undefined ? {} : { detail: result.detail }),
        },
      });
      // The mode the agent reported, so that an agent whose no-approval mode is
      // not one the gateway knows can be seen (the ACP supervision spec §3.1).
      const agentMode = result.agentMode === undefined ? '' : `, mode ${JSON.stringify(result.agentMode)}`;
      this.#note(
        `runtime ${result.mode} (${this.#driver.id}${agentMode})` + (result.detail === undefined ? '' : `: ${result.detail}`),
      );
      return runtime;
    } catch (err) {
      // Failing to *start* is unambiguous: nothing was delivered, so this is cold
      // rather than quarantined. Conflating the two turns a bad binary path into a
      // session that needs manual rescue.
      setState(this.#db, this.sessionId, 'cold', this.#clock.now());
      throw err;
    }
  }

  /**
   * Tear down the runtime, bumping the generation first.
   *
   * The bump happens *before* teardown, deliberately. It is a fencing token: any
   * callback or timer still holding a reference revalidates its generation after
   * its next await, finds it stale, and declines to act. Bumping afterwards leaves
   * a window in which stale work still looks current.
   */
  async #teardownRuntime(): Promise<void> {
    const runtime = this.#runtime;
    if (runtime === undefined) return;
    this.#runtime = undefined;
    // Read before the close, whichever path tears it down (§3.5).
    const posture = runtime.closedReason === 'posture';

    const generation = bumpGeneration(this.#db, this.sessionId);
    this.#append({
      type: 'generation_bumped',
      actor: 'gateway',
      generation,
      payload: { generation, reason: 'runtime teardown' },
    });
    if (posture) this.#forgetPostureSession(generation);

    try {
      await runtime.close();
    } catch (err) {
      this.#note(`runtime close failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * A runtime its driver closed itself (the ACP supervision spec §3.5), most
   * often between turns, where no turn sees it: the provider session id cleared
   * at once, then a task on the mailbox tears the runtime down, if the one
   * attached when it runs is still closed: a turn queued before it may already
   * have started a newer, healthy one. A refused queueing, the actor closed or
   * its mailbox full, is caught: the next turn's check, or the release, tears
   * the runtime down instead.
   */
  #onRuntimeClosed(reason: 'posture'): void {
    if (reason === 'posture') clearProviderSessionId(this.#db, this.sessionId);
    this.#enqueue(async () => {
      const stillClosed = this.#runtime?.closed === true;
      if (stillClosed) await this.#dropClosedRuntime();
    }).catch((err: unknown) => {
      this.#note(`closed runtime left for the next turn or the release: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** A runtime that has closed (§3.5) torn down, and the session left cold unless it is held or over. */
  async #dropClosedRuntime(): Promise<void> {
    await this.#teardownRuntime();
    const state = this.#requireSession().state;
    if (state !== 'cold' && state !== 'quarantined' && state !== 'archived' && state !== 'terminated') {
      setState(this.#db, this.sessionId, 'cold', this.#clock.now());
    }
  }

  /**
   * After a runtime closed for its posture (the ACP supervision spec §3.2,
   * §3.5): the provider session id cleared, so the next start makes a new,
   * checked session rather than resume the one that left approvals, and the
   * reason noted and logged, the session cold unless it is held or over.
   */
  #forgetPostureSession(generation: number): void {
    clearProviderSessionId(this.#db, this.sessionId);
    this.#note('runtime closed for its approval posture: the provider session is dropped, and the next start makes a new session');
    const state = this.#requireSession().state;
    if (state === 'quarantined' || state === 'archived' || state === 'terminated') return;
    setState(this.#db, this.sessionId, 'cold', this.#clock.now());
    this.#append({
      type: 'session_state_changed',
      actor: 'gateway',
      generation,
      payload: { state: 'cold', reason: POSTURE_CLOSED },
    });
  }

  /**
   * Prior prompts, for a driver that cannot resume natively.
   *
   * Read from the log, because the log is the system of record and the driver is
   * not allowed its own idea of history.
   *
   * Capped, and the cap is lossy. An unbounded replay of a long session either
   * exceeds the agent's context or costs more than the turn it is preparing for.
   * The cap is reported through `note` rather than applied silently: truncated
   * history that nobody was told about looks exactly like an agent that forgot.
   */
  #replayInputs(excludeTurnId?: string): PromptInput[] {
    const events = readEvents(this.#db, this.sessionId, 0, lastSeq(this.#db, this.sessionId));
    // A turn whose prompt never reached the agent is not replayed as a live one
    // (the ACP supervision spec §3.4): its turn_ended says `delivered: false`. A
    // log written before the marker has none, and replays as it did.
    const undelivered = new Set<string>();
    for (const event of events) {
      if (event.type !== 'turn_ended' || event.turnId === null) continue;
      if ((event.payload as { delivered?: unknown } | null)?.delivered === false) undelivered.add(event.turnId);
    }
    const inputs: PromptInput[] = [];
    for (const event of events) {
      if (event.type !== 'turn_submitted') continue;
      if (excludeTurnId !== undefined && event.turnId === excludeTurnId) continue;
      if (event.turnId !== null && undelivered.has(event.turnId)) continue;
      const payload = event.payload as { text?: unknown; paths?: unknown } | null;
      const text = typeof payload?.text === 'string' ? payload.text : '';
      const paths = Array.isArray(payload?.paths)
        ? payload.paths.filter((p): p is string => typeof p === 'string')
        : [];
      inputs.push({ text, paths });
    }
    if (inputs.length > REPLAY_MAX_TURNS) {
      const dropped = inputs.length - REPLAY_MAX_TURNS;
      this.#note(`replay truncated: dropped the oldest ${dropped} of ${inputs.length} prompts`);
      return inputs.slice(-REPLAY_MAX_TURNS);
    }
    return inputs;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  #append(event: NewEvent): Event {
    const appended = appendEvent(this.#db, this.sessionId, event, this.#clock.now());
    this.#chat?.observe(appended);
    // Every append nudges the card. Coalescing makes that cheap, and it means the
    // card appears as soon as there is anything to say rather than after the first
    // token -- which is the difference between a bot that looks slow and one that
    // looks broken.
    this.#cardWriter.want(appended.seq);
    return appended;
  }

  /** Release one parked request. Idempotent per request. */
  #settle(pending: PendingPermission, outcome: PermissionOutcome): void {
    if (pending.settled) return;
    pending.settled = true;
    this.#pending.delete(pending.approvalId);
    try {
      pending.settle(outcome);
    } catch (err) {
      this.#note(`settling ${pending.approvalId} threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  #releasePending(turnId: string, reason: string): void {
    for (const pending of [...this.#pending.values()]) {
      if (pending.turnId !== turnId) continue;
      this.#note(`releasing ${pending.approvalId} as cancelled: ${reason}`);
      this.#settle(pending, { kind: 'cancelled' });
    }
  }

  #releaseAllPending(reason: string): void {
    for (const pending of [...this.#pending.values()]) {
      this.#note(`releasing ${pending.approvalId} as cancelled: ${reason}`);
      this.#settle(pending, { kind: 'cancelled' });
    }
  }

  #requireSession(): SessionRow {
    const session = getSession(this.#db, this.sessionId);
    if (session === undefined) throw new Error(`unknown session ${this.sessionId}`);
    return session;
  }

  /** For tests: force a card write without waiting out the coalesce window. */
  async flushCard(): Promise<void> {
    await this.#cardWriter.flushNow();
  }
}

/**
 * Compare two hex strings without leaking where they diverge.
 *
 * The length check is outside the constant-time compare because `timingSafeEqual`
 * throws on a length mismatch, and a length difference is not secret -- the nonce
 * length is fixed and public.
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * The label an option was shown under, falling back to its id.
 *
 * What the user saw on the button is what they recognize. The id is the agent's
 * internal name for it, and `allow_once` in a reply reads like a code, not an answer.
 */
function optionLabel(approval: ApprovalRow, optionId: string | null): string {
  if (optionId === null) return 'unknown';
  return approval.options.find((o) => o.optionId === optionId)?.name ?? optionId;
}
