import type { PermissionOption } from '../types.js';

/**
 * The outbound port. Lark and Telegram implement this interface so the core
 * never imports a vendor SDK type, and so tests can drive a fake that records
 * call order.
 *
 * Lark accepts send UUIDs. Telegram does not. Retrying an ambiguous send
 * can duplicate a reply, even though the inbound intent was claimed once.
 */

/**
 * The longest text a channel sends as one message, with its uuid. Every reply the
 * router sends is cut to it, and every batch of notices (at most 3,800) fits; a
 * send that stays in its thread is cut to it by the adapter, so it is never
 * split. A longer text is split by the SDK, at its own 3,500, without one.
 */
export const ONE_MESSAGE = 4_000;

export interface SendTarget {
  /** The chat; or, when `receiveIdType` is `union_id`, the person. */
  chatId: string;
  /** Feishu thread id, or '' for chat scope. */
  threadId: string;
  /**
   * A message to post as a quoted reply to, at chat scope.
   *
   * Set for group chats outside a thread, where an answer at chat scope says
   * nothing about which question it answers. Ignored inside a thread, which
   * already groups the conversation.
   */
  replyTo?: string;
  /**
   * With `replyTo`, at chat scope: the reply opens a thread on that message, with
   * Lark's `reply_in_thread`, rather than quoting it (spec §19.4: a task's
   * "Created" reply).
   */
  replyInThread?: boolean;
  /**
   * In a thread: the thread's root message, which the send replies to, with
   * `reply_in_thread` (spec §19.4). Absent, the send replies to `threadId` as a
   * message id, as before.
   */
  root?: string;
  /**
   * A reply whose message is gone is not moved to its chat, and the refusal
   * reaches the caller (spec §19.2, §19.4): a person's card in a thread, and the
   * threaded "Created" reply.
   */
  stayInThread?: boolean;
  /**
   * How `chatId` names who receives the message: absent, a chat; `union_id`, a
   * person, sent a direct message (spec §9.2). Lark takes the type per message,
   * so a person need not have opened a chat with the bot first.
   */
  receiveIdType?: 'union_id';
}

/** A direct message to a person, by union_id (spec §9.2). */
export function personTarget(unionId: string): SendTarget {
  return { chatId: unionId, threadId: '', receiveIdType: 'union_id' };
}

/**
 * A button on a card. `value` round-trips through the client and Lark does not
 * verify it: a pointer at most, never a claim about who pressed it.
 */
export interface CardButton {
  label: string;
  style: 'primary' | 'danger' | 'default';
  value: Readonly<Record<string, string>>;
}

/**
 * A card a person acts on (spec §9.2): markdown, already escaped and masked by
 * whoever rendered it; a box whose text the buttons submit with them, for a
 * summary or a reason; and the buttons -- none once it has been acted on.
 */
export interface CardView {
  markdown: string;
  input?: { placeholder: string };
  buttons: readonly CardButton[];
  /**
   * How many times the card has been redrawn live after a press it refused. The
   * buttons' names carry it, so a press of the redrawn card is not taken for the
   * press before it by a channel that drops a press it has seen.
   */
  attempt?: number;
  /**
   * Who acted on the card, by open_id, when no name is known for them: shown
   * under the markdown through Lark's own person element, which draws their name.
   */
  byOpenId?: string;
}

export interface SendResult {
  messageId: string;
  /** True when the platform returned an existing message for a repeated uuid. */
  deduped: boolean;
  /**
   * The thread the message is in, as the platform answered: absent for a message
   * in no thread, a direct message among them (spec §19.2, §19.7).
   */
  threadId?: string;
  /**
   * For a text sent with buttons: true when it went as a card carrying them,
   * false when the platform refused the card and the text went alone, without
   * them. Absent for any other send.
   */
  card?: boolean;
}

/**
 * A reply card's three parts (channel spec §4.5), each already escaped and masked
 * by the renderer, and each '' when it has nothing to show.
 *
 * Three, not one text, because Lark's client animates an element by its diff: a
 * new text that starts with the old one has only its tail typed, and anything
 * else is typed again from the start. With the tool line first in one text,
 * every tool event rewrote the start of the card, and the whole answer was typed
 * out again each time.
 */
export interface CardParts {
  /** The turn's tool calls on one line. Rewritten as they change, on its own. */
  tools: string;
  /** The agent's answer. Only grows at its end while the turn streams, bar the cases §4.5 lists. */
  answer: string;
  /** The error, the approval wait, the terminal, the retry hint, or the placeholder: the lines that come and go. */
  status: string;
}

/**
 * A card being written to, as a session rather than a handle.
 *
 * The session holds what the card's updates need and nothing persists: the
 * card's next sequence, and what each element was last given, so only a part
 * that changed is written (channel spec §4.5).
 *
 * The consequence, stated plainly because it constrains recovery: a card session
 * cannot outlive the process that opened it. After a restart the old card can no
 * longer be written to, so a new one is opened and the content re-rendered from
 * `cursor_seq`. The log is what makes that lossless.
 */
export interface CardSession {
  /** The IM message carrying the card. Persisted so a stale card can be identified. */
  readonly messageId: string;
  /** Locally observed open time, for the 14-day expiry check. */
  readonly createdAt: number;

  /**
   * Replace the card's content, part by part.
   *
   * Full replacement, not append. Renders are computed from the log and are
   * idempotent, so a retry after an ambiguous failure re-sends the same state
   * rather than appending it twice.
   */
  set(parts: CardParts): Promise<void>;

  /**
   * Final content, then freeze. Idempotent; must not throw on a second call.
   *
   * One-way, and the card is dead afterwards: a Feishu streaming card is one
   * stream, and closing it is what stops the typing indicator. A `set` after this
   * is **inert** -- it neither updates the card nor reports a failure, because
   * there is nothing left to fail against. A caller that keeps a finished session
   * and keeps writing to it therefore loses every later write silently, which is
   * why the writer opens a new card per turn rather than reusing this one.
   */
  finish(parts: CardParts): Promise<void>;
}

export interface ApprovalCardSpec {
  approvalId: string;
  /** Agent-authored. Rendered as `plain_text`; see escape.ts. */
  action: string;
  options: readonly PermissionOption[];
  /** Opaque pointer round-tripped through the client. Never an identity claim. */
  nonce: string;
}

/**
 * What a resolved approval card is rewritten to show.
 *
 * Gateway-authored except `action`, which is the agent's request text and is
 * rendered as `plain_text` for the same reason the original card renders it so.
 */
export interface ApprovalOutcomeView {
  action: string;
  /** The label of the option chosen, as it appeared on its button. */
  choice: string;
  /** Display name of whoever answered, or their id when no name is known. */
  answeredBy: string;
  /**
   * Their open_id, given when no name is known: the card then shows them through
   * Lark's own person element, which draws their name, rather than the raw id.
   */
  byOpenId?: string;
}

/** How a text is sent, beside its buttons. */
export interface SendTextOptions {
  /** Preserve columns in a plain-text command reply on channels with native text entities. */
  preformatted?: boolean;
  /**
   * Send it as a card even with no buttons, a card with no actions, so it can be
   * redrawn later (wake spec §5.9: a notice whose block's Unblock button the
   * waker deferred). A channel that cannot make one sends the text, and says so
   * with `card: false`.
   */
  card?: boolean;
}

export interface Channel {
  readonly id: string;

  /**
   * Plain text message. Used for rejections, errors, command output and the
   * board's notices; with buttons under it, a card (spec §9.2: a blocked task's
   * Unblock); with `opts.card`, a card even with none (wake spec §5.9).
   */
  sendText(target: SendTarget, text: string, uuid: string, buttons?: readonly CardButton[], opts?: SendTextOptions): Promise<SendResult>;

  /** Open a streaming card, showing `initial`. */
  openCard(target: SendTarget, initial: CardParts, uuid: string): Promise<CardSession>;

  /** Post an approval card with one button per offered option. */
  sendApprovalCard(target: SendTarget, spec: ApprovalCardSpec, uuid: string): Promise<SendResult>;

  /**
   * Rewrite an approval card once it has been answered: the outcome in place of
   * the buttons. Without this the buttons stay live forever, and every later click
   * produces a chat message explaining that it did nothing.
   */
  updateApprovalCard(messageId: string, view: ApprovalOutcomeView): Promise<void>;

  /** Post a board card: a task for its assignee, a review for its reviewer (spec §9.2). */
  sendCard(target: SendTarget, view: CardView, uuid: string): Promise<SendResult>;

  /** Redraw a board card once it has been acted on, so its buttons stop working. */
  updateCard(messageId: string, view: CardView): Promise<void>;

  /** Add the bot's reaction to a message. */
  react(messageId: string, emoji: string): Promise<void>;

  /** Remove the bot's own reaction. A reaction that is not there is not an error. */
  unreact(messageId: string, emoji: string): Promise<void>;

  /**
   * A group's members, by union_id (spec §19.3): whether a person's card can go
   * in a task's thread there. Throws when they cannot be read.
   */
  chatMembers(chatId: string): Promise<ChatMembers>;
}

/**
 * A group's members, by union_id (spec §19.3), as far as they were read:
 * `complete` false when the lookup stopped before the last of them.
 */
export interface ChatMembers {
  unionIds: ReadonlySet<string>;
  complete: boolean;
}

/**
 * A send that failed in a way the caller must branch on.
 *
 * The distinction that matters is not HTTP status. Feishu reports rate limiting
 * three different ways -- HTTP 429, HTTP 400 with code 99991400, and a business
 * error inside a 2xx body -- so anything branching on status alone will treat a
 * throttle as a permanent failure and drop the message.
 */
export class ChannelError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly retryable: boolean,
    /** Milliseconds to wait, when the platform told us. */
    readonly retryAfterMs?: number,
  ) {
    super(`${message} (code ${code})`);
    this.name = 'ChannelError';
  }
}

/** Codes that mean the card we were writing to no longer exists. */
export const CARD_GONE_CODES: ReadonlySet<number> = new Set([
  230011, // message withdrawn
  200750, // card entity expired or not found
  200740, // card entity not found
  300311, // card entity no longer updatable
]);

/**
 * Codes worth retrying.
 *
 * `230049` is the interesting one: it means a send with the same uuid is already
 * in flight. The correct response is to retry with the **same** uuid so the two
 * converge on one message -- minting a fresh uuid would turn one message into two.
 *
 * `230020` is the chat's rate limit. The SDK's own send reads it as a gone
 * message instead and moves a reply to its chat; the Lark adapter does not, and
 * retries it here (see `WITHDRAWN_CODES` there).
 */
export const RETRYABLE_CODES: ReadonlySet<number> = new Set([230049, 230020, 99991400]);
