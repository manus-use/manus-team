import { timingSafeEqual } from 'node:crypto';
import { forDisplay } from '../channel/escape.js';
import { mentionedPerson } from '../channel/mentions.js';
import type { CardView } from '../channel/types.js';
import { boardCardNonce } from '../core/ids.js';
import type { InboundCardAction, KanbanAnswer } from '../core/router.js';
import type { BindingKey, InboundMention, InboundMessage, Principal, Tier } from '../types.js';
import {
  isPerson,
  parseKanban,
  tooBig,
  typed,
  type BoardCommand,
  type KanbanCommand,
  type NewTaskCommand,
  type ReportCommand,
  type ReviewCommand,
  type ParamPair,
  type WorkflowCommand,
} from './chat-parse.js';
import {
  label,
  chatStats,
  renderBoards,
  renderCardOutcome,
  renderGateFailure,
  renderGates,
  renderHelp,
  renderInstance,
  renderInstances,
  renderList,
  renderStats,
  renderPreview,
  renderStarted,
  startedReply,
  renderWorkflows,
  renderReviewCard,
  renderShow,
  renderTaskCard,
  personText,
  tooDeepLine,
  titleText,
  type CardFacts,
  type NameOf,
} from './chat-render.js';
import { visible } from '../names.js';
import { redactKnownSecrets } from '../secrets.js';
import { CARD_SEND_MS } from './cards.js';
import { personPrincipal, type PeopleDirectory } from './people.js';
import type { KanbanService, WorkflowMade } from './service.js';
import { paramsLine } from './workflow.js';
import {
  DEFAULT_BOARD,
  REPORTED_OUTCOMES,
  type Assignee,
  type BoardRow,
  type ChatAt,
  type CreatedVia,
  type PersonReportsAs,
  type Refusal,
  type Reporter,
  type Result,
  type RunRow,
  type TaskRow,
} from './types.js';

/**
 * `/kanban` in chat (spec §9.1): a parsed command, checked against the sender's
 * tier, done through `KanbanService` and nothing else, and answered as text the
 * router sends. It never touches the chat's session, so a busy session never
 * refuses it: it is control-plane, like `/status`.
 *
 * A person is recorded as `lark:<union_id>` (spec §3.1), the identity the board
 * knows people by; a sender whose union_id is unknown can read the board but not
 * change it. A person is named by @-mention: the message carries the mentioned
 * people's ids, so there is no name to resolve or confuse. Each sender, and each
 * person a command mentions, is noted in the people directory, which is how a
 * person named later by principal alone is checked for talk tier (spec §4.2).
 *
 * Anyone at talk tier may comment, and everyone sees comments in `/kanban task show`;
 * only an operator's, or the task's named assignee's or reviewer's, may steer
 * its agent (spec §9.1, §7.5). A named assignee reports on their own task, and a
 * named reviewer answers its review, with talk tier: being named is the
 * authorization. An operator may answer any review.
 *
 * The buttons of a person's cards (spec §9.2) arrive here too, from the router,
 * which dispatches on the card's `kind`: who pressed comes from the callback's
 * operator, never from the payload, and the action is re-checked against the
 * card's run inside the board's transaction.
 */

export interface KanbanChatDeps {
  service: KanbanService;
  /** The sender's tier, as the router's authorizer decides it. */
  hasTier(principal: Principal, tier: Tier): boolean;
  /** Who the gateway has seen: each sender, mention and card presser is noted here. */
  people: PeopleDirectory;
  /** This bot: a card's nonce is bound to it. */
  appId: string;
  /** Redraw a card once acted on, so its buttons stop working: the Lark adapter's. */
  redraw?: (messageId: string, view: CardView) => Promise<void>;
  /**
   * A notice's Unblock was pressed, and its block lifted by the press or before
   * it: the notice's message is redrawn from its record (spec §9.2, amended by
   * the unblock redraw). Bounded and never rejecting: `UnblockRedraws.redrawMessage`.
   */
  liftedNotice?: (messageId: string) => Promise<void>;
  /**
   * A progress card's redraws (progress cards spec §8): after a Stop press's
   * stop, `ProgressCards.redrawNow`; for a press on an ended run,
   * `redrawEnded`; for a press refused for operate tier, `refusedTier`, which
   * bumps the Stop button's try. Bounded and never rejecting; absent with
   * progress cards off, when a Stop press still stops and nothing redraws.
   */
  progressRedraw?: (runId: string) => Promise<void>;
  progressEnded?: (messageId: string, runId: string) => Promise<void>;
  progressRefused?: (messageId: string, runId: string) => Promise<void>;
  /** Metadata, masked: a press whose work in the background failed. */
  note?: (line: string) => void;
  /** How long a redraw is waited for; `REDRAW_MS` unless a test says otherwise. */
  redrawTimeoutMs?: number;
  /** After a change that can make a task claimable: the dispatcher's pass. */
  changed?: () => void;
  /** After a change that decided an agent run: the dispatcher cancels its turn and closes it. */
  cancel?: (runId: string) => void;
  /** How long a task is held while its "Created" reply is under way (spec §19.4); `CARD_SEND_MS` unless a test says otherwise. */
  holdMs?: number;
  /** `kanban.wake.enabled` and the gateway's zone, for `task show`'s Wake line (wake spec §10); absent, on, in the process's zone. */
  wake?: { enabled: boolean; zone: string };
}

/** A run's own report: a run decided so is still being tidied up by its agent, and may be stopped as a typed stop would (progress cards spec §8.1). */
const REPORTED: ReadonlySet<string> = new Set(REPORTED_OUTCOMES);

/** Who may run each command (spec §9.1, §10); a person's own reports check who is named, below. */
const TIERS: Readonly<Record<KanbanCommand['verb'], Tier>> = {
  help: 'talk',
  stats: 'talk',
  new: 'operate',
  list: 'talk',
  show: 'talk',
  assign: 'operate',
  link: 'operate',
  workspace: 'operate',
  comment: 'talk',
  unblock: 'operate',
  // Turning a wake on or off needs talk tier (wake spec §3.1, D14).
  wake: 'talk',
  stop: 'operate',
  archive: 'operate',
  'gate add': 'operate',
  'gate list': 'talk',
  'gate remove': 'operate',
  done: 'talk',
  block: 'talk',
  review: 'talk',
  approve: 'talk',
  changes: 'talk',
  'board list': 'talk',
  // Moving a chat onto a board changes where its tasks go, and so which workspace
  // an agent may run in: an operator's, as creating a task is (spec §16).
  'board create': 'operate',
  'board use': 'operate',
  'board set': 'operate',
  'board archive': 'operate',
  // A start starts agents, unsupervised, in workspaces, as task new does; a preview makes nothing (workflows spec §6).
  'workflow list': 'talk',
  'workflow instances': 'talk',
  'workflow show': 'talk',
  'workflow preview': 'talk',
  'workflow start': 'operate',
  'workflow archive': 'operate',
};

/** The chat a command came from, for the board it is on: its conversation, whatever the thread (spec §16). */
function chatAt(key: BindingKey): ChatAt {
  return { channel: key.channel, appId: key.appId, conversationId: key.conversationId };
}

/** A board, by name, as a reply names it. */
function boardName(board: BoardRow | string): string {
  return `**${label(typeof board === 'string' ? board : board.name)}**`;
}

/** The board's principal for a chat sender: `lark:<union_id>`, or undefined when Lark gave none. */
export function principalOf(sender: Principal): string | undefined {
  return sender.unionId === null || sender.unionId === '' ? undefined : `lark:${sender.unionId}`;
}

const NO_UNION_ID =
  'Lark did not say who you are (no union_id came with the message), and the board records who changes it. Ask the operator to check the app can read user ids.';

/** A refusal, in words for chat: the board's message, on one line, since it can quote what the sender typed. */
function refused(r: Refusal): string {
  if (r.code === 'gate_failed' && r.gate !== undefined) return renderGateFailure(r.gate);
  return `Not done: ${label(r.message, 600)}`;
}

/** A refusal as a card's note, which heads it "Not done." itself: said once. */
function cardNote(r: Refusal): string {
  const why = refused(r).replace(/^Not done: /, '');
  return why.charAt(0).toUpperCase() + why.slice(1);
}

/** The board's own ids, a task's, a run's and an instance's, are code; anything else the sender typed is escaped like any text. */
function id(taskId: string): string {
  return /^[krw]_[0-9a-z]+$/.test(taskId) ? `\`${taskId}\`` : forDisplay(taskId);
}

/** An instance's id, `w_…` (workflows spec §9): what `KanbanAnswer.thread` names for a start, where it names a task for `task new`. */
function isInstance(id: string): boolean {
  return id.startsWith('w_');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function field(value: Record<string, unknown>, name: string): string | undefined {
  const raw = value[name];
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

function seen(p: Principal | InboundMention): { openId: string | null; unionId: string | null; name: string | null } {
  return 'key' in p
    ? { openId: p.openId, unionId: p.unionId, name: p.name }
    : { openId: p.openId, unionId: p.unionId, name: p.displayName };
}

/** Whether this principal is the person named here. */
function isNamed(a: Assignee | null, principal: string): boolean {
  return a?.kind === 'human' && a.name === principal;
}

type Named = { ok: true; name: string } | { ok: false; reply: string };

/** The longest a card's redraw is waited for. */
export const REDRAW_MS = 10_000;

/** The reviewer a done was sent to instead (spec §5.3): a task that names one is reviewed, not done. */
function sentForReview(verb: ReportCommand['verb'], task: TaskRow): Assignee | undefined {
  return verb === 'done' && task.phase === 'review' && task.reviewer !== null ? task.reviewer : undefined;
}

function outOfDate(taskId: string): string {
  return `That card is out of date: ${id(taskId)} has moved on. \`/kanban task show ${taskId}\` says where it is.`;
}

/** A press being acted on: the card's message, its run, and the attempt its redraw gets. */
interface Press {
  messageId: string;
  run: RunRow;
  attempt: number;
}

export class KanbanChat {
  readonly #deps: KanbanChatDeps;
  /** Presses being worked on in the background. */
  readonly #pending = new Set<Promise<void>>();
  /** The cards a press is being worked on for, by message: a second press waits for the first. */
  readonly #busy = new Set<string>();
  /** Aborted when the gateway stops: a report's gates are killed, and nothing is applied (spec §7.7). */
  readonly #stopping = new AbortController();
  /** Tasks whose "Created" reply is under way, each until its timer lapses (spec §19.4). Memory only. */
  readonly #holds = new Map<string, NodeJS.Timeout>();

  constructor(deps: KanbanChatDeps) {
    this.#deps = deps;
  }

  #note(line: string): void {
    try {
      this.#deps.note?.(line);
    } catch {
      // Nowhere left to say it.
    }
  }

  /** Run `/kanban <arg>` from this message, bound at `key`; the reply to send, and for a task given a thread, the task. */
  async run(arg: string, message: InboundMessage, key: BindingKey): Promise<KanbanAnswer> {
    this.#names = undefined;
    const answer = await this.#run(arg, message, key);
    return typeof answer === 'string' ? { text: answer } : answer;
  }

  /**
   * Whether a task is held while its "Created" reply is under way (spec §19.4):
   * the card poster passes over its runs, so its card does not go by direct
   * message in the moment before its subscription moves to its thread.
   */
  held(taskId: string): boolean {
    return this.#holds.has(taskId);
  }

  /**
   * Where a fresh task's "Created" reply went (spec §19.4, §19.7): in thread
   * `threadId`, its subscription moves there, with the command message as its
   * root; with none -- the reply failed, or was sent quoted -- it stays at chat
   * scope. A move that comes after the hold lapsed still applies. The hold ends
   * either way, once the move is written.
   */
  threaded(taskId: string, key: BindingKey, messageId: string, threadId: string | undefined): void {
    // An instance's reply is its every member's (workflows spec §9): all moved in one call, and all released.
    const ids = isInstance(taskId) ? this.#members(taskId) : [taskId];
    try {
      if (threadId === undefined || threadId === '') return;
      const r = this.#deps.service.threadSubscriptions(ids, chatAt(key), threadId, messageId);
      if (!r.ok) {
        const what = isInstance(taskId) ? `instance ${taskId}'s tasks stay` : `task ${taskId} stays`;
        this.#note(`kanban: ${what} at chat scope: ${isInstance(taskId) ? 'their subscriptions were' : 'its subscription was'} not moved to thread ${threadId} (${r.code})`);
      }
    } finally {
      for (const id of ids) this.#release(id);
    }
  }

  /** An instance's members' task ids, or none for an id that is no instance's. */
  #members(instanceId: string): string[] {
    const r = this.#deps.service.instance(instanceId);
    return r.ok ? r.view.members.map((m) => m.taskId) : [];
  }

  /** A task held until `threaded`, or `holdMs` at most. */
  #hold(taskId: string): void {
    const timer = setTimeout(() => this.#holds.delete(taskId), this.#deps.holdMs ?? CARD_SEND_MS);
    timer.unref();
    this.#holds.set(taskId, timer);
  }

  #release(taskId: string): void {
    clearTimeout(this.#holds.get(taskId));
    this.#holds.delete(taskId);
  }

  async #run(arg: string, message: InboundMessage, key: BindingKey): Promise<string | KanbanAnswer> {
    // The message's mention names, so a param's `@Alice Smith` is read whole (workflows spec §6).
    const parsed = parseKanban(arg, (message.mentions ?? []).flatMap((m) => (m.name === null ? [] : [m.name])));
    if (!parsed.ok) return parsed.usage;
    const command = parsed.command;
    // Noted first: an @-mention in this very command is checked for talk tier through it.
    this.#deps.people.saw(seen(message.sender));
    for (const m of message.mentions ?? []) this.#deps.people.saw(seen(m));
    const tier = TIERS[command.verb];
    if (tier === 'operate' && !this.#deps.hasTier(message.sender, 'operate')) {
      return `\`${typed(command.verb)}\` changes the board, and needs operator permission.`;
    }
    switch (command.verb) {
      case 'help':
        return renderHelp();
      case 'stats': {
        const service = this.#deps.service;
        const selected = command.board ?? service.chatBoard(chatAt(key)).name;
        if (!service.boardNamed(selected)) return refused({ ok: false, code: 'unknown_board', message: `there is no board ${visible(selected)}` });
        const stats = service.stats(selected, command.workflow, { requesters: true });
        return renderStats(chatStats(stats, command.offset, (id) => this.#deps.people.nameOf(id)));
      }
      case 'list': {
        // A board named by `--board`, archived ones included, the chat's own unchanged (workflows spec §19.5).
        if (command.board !== undefined) {
          const named = this.#deps.service.boardNamed(command.board);
          if (named === undefined) return refused({ ok: false, code: 'unknown_board', message: `there is no board ${visible(command.board)}` });
          return renderList(this.#deps.service.list(named.name), command.filter, named.name, this.#nameOf, { archived: named.archivedAt !== null });
        }
        // The chat's board alone (spec §16).
        const board = this.#deps.service.chatBoard(chatAt(key)).name;
        return renderList(this.#deps.service.list(board), command.filter, board, this.#nameOf);
      }
      case 'show': {
        // A task on any board, by id, with its board named (spec §16).
        const r = this.#deps.service.show(command.taskId);
        if (!r.ok) return refused(r);
        const gates = this.#deps.service.listGates(command.taskId);
        const wake = this.#deps.wake === undefined ? undefined : { ...this.#deps.wake, now: Date.now() };
        return renderShow(r.view, gates.ok ? gates.gates : [], this.#deps.service.chatBoard(chatAt(key)).name, this.#nameOf, wake);
      }
      case 'board list': {
        // This chat's own board is always listed, archived or not, so it is marked.
        const current = this.#deps.service.chatBoard(chatAt(key)).name;
        return renderBoards(this.#deps.service.boards({ archived: command.archived, including: current }), current);
      }
      case 'gate list': {
        const r = this.#deps.service.listGates(command.taskId);
        return r.ok ? renderGates(command.taskId, r.gates, this.#nameOf) : refused(r);
      }
      case 'workflow list':
      case 'workflow instances':
      case 'workflow show':
      case 'workflow preview':
        return this.#workflowRead(command, message, key);
      default:
        break;
    }
    // Everything below records who acted.
    const by = principalOf(message.sender);
    if (by === undefined) return NO_UNION_ID;
    // A change is made, then its reply rendered. Should the render throw after the
    // change succeeded, the router answers that the board could not do it: the
    // change stands though the reply says it was not done, and `/kanban task show` tells.
    return this.#change(command, by, message, key);
  }

  async #change(command: KanbanCommand, by: string, message: InboundMessage, key: BindingKey): Promise<string | KanbanAnswer> {
    const service = this.#deps.service;
    switch (command.verb) {
      case 'new':
        return this.#create(command, by, message, key);
      case 'assign': {
        const named = this.#named(command.assignee, message);
        if (!named.ok) return named.reply;
        const now = service.show(command.taskId);
        const current = now.ok ? now.view.task.assignee : null;
        if (current !== null && current.name === named.name) {
          return `${id(command.taskId)} is already assigned to ${this.#whom(current)}.`;
        }
        const r = service.assign(command.taskId, named.name, by);
        if (!r.ok) return refused(r);
        this.#decided(r.run);
        this.#changed();
        const whom = r.task.assignee === null ? 'nobody' : this.#whom(r.task.assignee);
        return `${id(command.taskId)} is now for ${whom}${r.run === undefined ? '' : `; its run ${id(r.run.runId)} was ${forDisplay(r.run.outcome ?? 'ended')}`}.`;
      }
      case 'link': {
        const r = service.link(command.parentId, command.childId, by);
        if (!r.ok) return refused(r);
        return r.added
          ? `${id(command.childId)} now waits for ${id(command.parentId)}.`
          : `${id(command.childId)} already waits for ${id(command.parentId)}.`;
      }
      case 'workspace': {
        const r = service.setWorkspace(command.taskId, command.workspace, by);
        if (!r.ok) return refused(r);
        this.#changed();
        return `${id(command.taskId)} works in ${label(command.workspace)}.`;
      }
      case 'comment': {
        // An operator's comment, and the named assignee's or reviewer's, may steer the
        // task's agent; anyone's is shown to people (spec §9.1, §7.5).
        const shown = service.show(command.taskId);
        const named = shown.ok && (isNamed(shown.view.task.assignee, by) || isNamed(shown.view.task.reviewer, by));
        const steers = named || this.#deps.hasTier(message.sender, 'operate');
        const r = service.comment(command.taskId, command.text, by, { steers });
        if (!r.ok) return refused(r);
        return steers
          ? `Comment added to ${id(command.taskId)}. An agent working on it gets it when its current turn ends; otherwise the next run reads it.`
          : `Comment added to ${id(command.taskId)}, for people: \`/kanban task show\` shows it. Only an operator's comment, or its assignee's or reviewer's, is given to the task's agent.`;
      }
      case 'unblock': {
        const r = service.unblock(command.taskId, by, command.comment);
        if (!r.ok) return refused(r);
        this.#changed();
        return `${id(command.taskId)} is unblocked, back to ${r.task.phase}.`;
      }
      case 'wake':
        // A role as its target gives the role work, so it needs operate tier (wake spec §19.1).
        if (command.role !== undefined && !this.#deps.hasTier(message.sender, 'operate')) {
          return '`/kanban task wake <task> <role>` gives a role work, and needs operator permission.';
        }
        return this.#wake(command.taskId, command.on, by, key, command.role);
      case 'stop': {
        const r = service.stop(command.taskId, by);
        if (!r.ok) return refused(r);
        this.#decided(r.run);
        this.#changed();
        return r.run.outcome === 'cancelled'
          ? `Stopped ${id(command.taskId)}: its run was cancelled, and the task is blocked (needs\\_input). \`/kanban task unblock ${command.taskId}\` runs it again.`
          : `${id(command.taskId)}'s run had already reported (${forDisplay(r.run.outcome ?? 'undecided')}); it is being closed, and the task keeps that outcome.`;
      }
      case 'archive': {
        const r = service.archive(command.taskId, by);
        if (!r.ok) return refused(r);
        this.#decided(r.run);
        this.#changed();
        return `Archived ${id(command.taskId)}.`;
      }
      case 'gate add': {
        const r = service.addGate(
          command.taskId,
          { command: command.command, ...(command.timeoutS === undefined ? {} : { timeoutS: command.timeoutS }) },
          by,
        );
        if (!r.ok) return refused(r);
        return `Gate ${r.gate.id} added to ${id(command.taskId)} (${r.gate.timeoutS} s): ${label(r.gate.command, 600)}`;
      }
      case 'gate remove': {
        const r = service.removeGate(command.taskId, command.gateId, by);
        if (!r.ok) return refused(r);
        return `Gate ${r.gate.id} removed from ${id(command.taskId)}: ${label(r.gate.command, 600)}`;
      }
      case 'done':
      case 'block':
      case 'approve':
      case 'changes':
        return this.#report(command, by, message.sender);
      case 'review':
        return this.#review(command, by, message);
      case 'board create':
      case 'board use':
      case 'board set':
      case 'board archive':
        return this.#board(command, by, key);
      case 'workflow start':
        return this.#startWorkflow(command, by, message, key);
      case 'workflow archive': {
        const r = service.archiveWorkflow(command.instanceId, by);
        if (!r.ok) return refused(r);
        if (r.archived.length === 0) return `Every task of ${id(r.instance.instanceId)} is archived already; nothing changed.`;
        for (const run of r.runs) this.#decided(run);
        this.#changed();
        const n = r.archived.length;
        return `Archived ${n} task${n === 1 ? '' : 's'} of ${id(r.instance.instanceId)} (${label(r.instance.name ?? '(no workflow)')}). Its related tasks are left as they are.`;
      }
      default:
        return renderHelp();
    }
  }

  /** `/kanban workflow list`, `instances`, `show` and `preview` (workflows spec §10): talk tier, and making nothing. */
  #workflowRead(command: WorkflowCommand, message: InboundMessage, key: BindingKey): string {
    const service = this.#deps.service;
    const board = service.chatBoard(chatAt(key));
    const nameOf = this.#nameOf;
    switch (command.verb) {
      case 'workflow list': {
        const list = service.workflows();
        const byName = new Map(list.usable.map((w) => [w.name, w]));
        return renderWorkflows(list, (name) => {
          const w = byName.get(name);
          return w === undefined ? '' : paramsLine(w);
        });
      }
      case 'workflow instances': {
        // A board named by `--board`, archived ones included, the chat's own unchanged, as task list's (workflows spec §19.5).
        let on = board.name;
        let named = false;
        if (command.board !== undefined) {
          const found = service.boardNamed(command.board);
          if (found === undefined) return refused({ ok: false, code: 'unknown_board', message: `there is no board ${visible(command.board)}` });
          on = found.name;
          named = true;
        }
        const r = service.instances(on, command.all);
        return renderInstances(r.instances, { board: on, all: command.all, total: r.total, read: r.read, nameOf, named });
      }
      case 'workflow show': {
        const r = service.instance(command.instanceId);
        if (!r.ok) return refused(r);
        return renderInstance(r.view, board.name, (a) => (a === null ? 'nobody' : this.#whom(a)), nameOf);
      }
      case 'workflow preview': {
        // The start's checks without the start, its key's but none (workflows spec §6).
        const r = service.previewWorkflow({
          workflow: command.name,
          params: { from: 'chat', pairs: command.pairs },
          personOf: (value) => this.#personOf(value, message),
          createdBy: principalOf(message.sender) ?? '',
          createdVia: this.#via(message, key),
          board: board.name,
        });
        if (!r.ok) return refused(r);
        return renderPreview(command.name, r.dag, (name) => this.#whom({ kind: name.includes(':') ? 'human' : 'role', name }), this.#nameOf, board.name, r.plan);
      }
      default:
        return renderHelp();
    }
  }

  /** Where a command came from, as the board records it: this chat, and in a group's thread its root (spec §19.4). */
  #via(message: InboundMessage, key: BindingKey): CreatedVia {
    return {
      kind: 'chat',
      channel: key.channel,
      appId: key.appId,
      conversationId: key.conversationId,
      threadId: key.threadId,
      ...(message.chatType !== 'group' || key.threadId === '' || message.rootId === undefined ? {} : { rootId: message.rootId }),
      chatType: message.chatType,
    };
  }

  /**
   * `/kanban workflow start` (workflows spec §6, §9): on the chat's board, keyed by
   * the message, every task followed by this chat. In a group at chat scope it
   * is answered in a thread of its own, the instance's, in both wordings, and
   * every member is held until the router says where its reply went.
   */
  #startWorkflow(
    command: { name: string; pairs: readonly ParamPair[]; wake?: true; wakeRole?: string },
    by: string,
    message: InboundMessage,
    key: BindingKey,
  ): string | KanbanAnswer {
    const board = this.#deps.service.chatBoard(chatAt(key));
    // A file naming its board is not decided by the chat's (workflows spec §19.2).
    const own = this.#deps.service.workflowBoard(command.name);
    if (board.archivedAt !== null && !(own.file === 'read' && own.board !== undefined)) {
      return `This chat is on board ${boardName(board)}, which is archived: \`/kanban board use <board>\` moves it to another first.`;
    }
    const r = this.#deps.service.startWorkflow({
      workflow: command.name,
      params: { from: 'chat', pairs: command.pairs },
      personOf: (value) => this.#personOf(value, message),
      idempotencyKey: `lark:${message.messageId}`,
      createdBy: by,
      createdVia: this.#via(message, key),
      board: board.name,
      // As the sender (wake spec §3.2): every member with `wake`, else the steps that ask for one.
      wake: { by, depth: 0, all: command.wake === true, ...(command.wakeRole === undefined ? {} : { role: command.wakeRole }) },
    });
    if (!r.ok) return refused(r);
    if (r.existing) return `Already started, as ${id(r.instance.instanceId)}.`;
    // Every member held from here, with no await before it, so the dispatcher's pass
    // below, and the card poster, find them held (workflows spec §9).
    const thread = message.chatType === 'group' && key.threadId === '';
    if (thread) for (const t of r.tasks) this.#hold(t.taskId);
    try {
      this.#changed();
      if (thread) return { text: this.#started(r, 'thread', board.name), quoted: this.#started(r, 'chat', board.name), thread: r.instance.instanceId };
      return this.#started(r, message.chatType === 'group' && key.threadId !== '' && message.rootId !== undefined ? 'thread' : 'chat', board.name);
    } catch (err) {
      if (thread) for (const t of r.tasks) this.#release(t.taskId);
      throw err;
    }
  }

  #started(made: WorkflowMade, where: 'thread' | 'chat', chatBoard: string): string {
    const reply = renderStarted(startedReply(made), where, (a) => this.#whom(a), this.#nameOf, chatBoard);
    // A start whose steps ask for a wake while wakes are off ends with the note (wake spec §3.4).
    return made.wakeNote === undefined ? reply : `${reply}\n\n${made.wakeNote}`;
  }

  /**
   * A param's `@Name`, for a person field, as the principal of the person the
   * message mentions by that name (workflows spec §6): as `assignee:` is read, but said
   * as a refusal the service gives, plain, for chat to escape.
   */
  #personOf(value: string, message: InboundMessage): Result<{ principal: string }> {
    const shown = value.slice(1).trim();
    const found = (message.mentions ?? []).filter((m) => m.name === shown || m.key === value);
    const unionIds = [...new Set(found.map((m) => m.unionId).filter((u): u is string => u !== null))];
    if (found.length === 0) {
      return { ok: false, code: 'invalid', message: `${value} is not someone this message mentions: type @ and pick them, so Lark says who they are` };
    }
    if (unionIds.length === 0) {
      return { ok: false, code: 'invalid', message: `Lark did not say who ${value} is (no union_id came with the mention); ask the operator to check the app can read user ids` };
    }
    if (unionIds.length > 1) return { ok: false, code: 'invalid', message: `more than one person mentioned is called ${value}; say which with lark:<union_id>` };
    return { ok: true, principal: personPrincipal(unionIds[0] ?? '') };
  }

  /** `/kanban board …` (spec §16): boards made, set and archived, and the chat moved onto one. */
  #board(command: BoardCommand, by: string, key: BindingKey): string {
    const service = this.#deps.service;
    switch (command.verb) {
      case 'board create': {
        const r = service.createBoard(command.board, by);
        if (!r.ok) return refused(r);
        return `Created board ${boardName(r.board)}. \`/kanban board use ${r.board.name}\` puts a chat on it.`;
      }
      case 'board use': {
        const r = service.useBoard(chatAt(key), command.board, by);
        if (!r.ok) return refused(r);
        return `This chat is on board ${boardName(r.board)} now: its \`/kanban task new\` adds tasks to it, and \`/kanban task list\` shows them.`;
      }
      case 'board set': {
        const r = service.setBoard(command.board, command.change, by);
        if (!r.ok) return refused(r);
        // A higher limit, or a workspace, can make a task claimable.
        this.#changed();
        const b = r.board;
        if (command.change.maxRunning !== undefined) {
          return b.maxRunning === null
            ? `Board ${boardName(b)} has no max\\_running of its own now: the gateway's kanban.max\\_running holds.`
            : `Board ${boardName(b)} runs at most ${b.maxRunning} agent${b.maxRunning === 1 ? '' : 's'} at once now.`;
        }
        return `Board ${boardName(b)}'s tasks work in ${label(b.workspace ?? 'default')} now, unless their own workspace, their role's or their parents' says otherwise.`;
      }
      case 'board archive': {
        const r = service.archiveBoard(command.board, by);
        if (!r.ok) return refused(r);
        return `Archived board ${boardName(r.board)}. Its tasks stay, and \`/kanban task show\` still shows them; nothing more is added to it.`;
      }
    }
  }

  /**
   * A person's report on their own task (spec §9.1): `done` and `block` by its
   * assignee while the work is open, `approve` and `changes` by its reviewer, or an
   * operator, while it waits for review. The board decides the person's open run.
   */
  async #report(command: ReportCommand, by: string, sender: Principal): Promise<string> {
    const shown = this.#deps.service.show(command.taskId);
    if (!shown.ok) return refused(shown);
    const task = shown.view.task;
    const allowed = this.#mayReport(command.verb, task, by, sender);
    if (allowed !== undefined) return allowed;
    const as = command.verb === 'done' || command.verb === 'block' ? 'assignee' : this.#answersAs(task, by);
    const r = await this.#apply(command.verb, task.taskId, this.#reporter(by, as, shown.view.runs), command.text);
    if (!r.ok) return refused(r);
    // An operator's answer in place of a role reviewer's run ended that run: its turn is cancelled.
    const ended = r.run?.outcome === 'superseded' && r.run.agentConfig !== null ? r.run : undefined;
    this.#decided(ended);
    this.#changed();
    const reviewer = sentForReview(command.verb, r.task);
    if (reviewer !== undefined) {
      return `Sent ${id(task.taskId)} for review to ${this.#whom(reviewer)}: the task names a reviewer, so done asks for review.`;
    }
    const reply = this.#reported(command.verb, task.taskId);
    return ended === undefined ? reply : `${reply.replace(/\.$/, '')}; the review run of ${this.#whom(ended.assignee)} was ended.`;
  }

  /** `/kanban task review`: the assignee asks for same-task review (spec §5.3), of a reviewer named here or on the task. */
  async #review(command: ReviewCommand, by: string, message: InboundMessage): Promise<string> {
    const shown = this.#deps.service.show(command.taskId);
    if (!shown.ok) return refused(shown);
    const task = shown.view.task;
    const allowed = this.#mayReport('review', task, by, message.sender);
    if (allowed !== undefined) return allowed;
    let reviewer: string | undefined;
    if (command.reviewer !== undefined) {
      const named = this.#named(command.reviewer, message);
      if (!named.ok) return named.reply;
      reviewer = named.name;
    }
    const r = await this.#deps.service.requestReview(
      task.taskId,
      this.#reporter(by, 'assignee', shown.view.runs),
      { summary: command.summary, ...(reviewer === undefined ? {} : { reviewer }) },
      { signal: this.#stopping.signal },
    );
    if (!r.ok) {
      return r.code === 'no_reviewer'
        ? `Nobody is named to review ${id(task.taskId)}: add a line \`reviewer: <role or @person>\`.`
        : refused(r);
    }
    this.#changed();
    return `${id(task.taskId)} is waiting for review, by ${r.task.reviewer === null ? 'nobody' : this.#whom(r.task.reviewer)}.`;
  }

  /**
   * A person reporting as they type it, bound to what was checked: the task's open
   * run as it was then, or none, and what they report as. Should either change
   * while the report's gates run -- the task reassigned, a run opened, the review
   * given to someone else -- the board refuses the report rather than decide work
   * that is no longer theirs (spec §9.2's re-check, for a typed report too).
   */
  #reporter(by: string, as: PersonReportsAs, runs: readonly RunRow[]): Reporter {
    const open = runs.find((r) => r.endedAt === null);
    return { kind: 'person', principal: by, runId: open?.runId ?? null, as };
  }

  /** Who answers a review: its named reviewer, or else an operator (checked before this). */
  #answersAs(task: TaskRow, by: string): PersonReportsAs {
    return isNamed(task.reviewer, by) ? 'reviewer' : 'operator';
  }

  /** Undefined when this person may make this report on this task now; otherwise why not. */
  #mayReport(verb: ReportCommand['verb'] | 'review', task: TaskRow, by: string, sender: Principal): string | undefined {
    if (verb === 'approve' || verb === 'changes') {
      if (!isNamed(task.reviewer, by) && !this.#deps.hasTier(sender, 'operate')) {
        return `\`${typed(verb)}\` answers a review, and is for ${id(task.taskId)}'s reviewer (${task.reviewer === null ? 'nobody' : this.#whom(task.reviewer)}) or an operator.`;
      }
      if (task.phase !== 'review') return `${id(task.taskId)} is not waiting for review: it is ${forDisplay(task.phase)}.`;
      return undefined;
    }
    if (!isNamed(task.assignee, by)) {
      return `\`${typed(verb)}\` is for the person a task is assigned to; ${id(task.taskId)} is for ${task.assignee === null ? 'nobody' : this.#whom(task.assignee)}.`;
    }
    // Its assignee reports on the work; once it is in review, the reviewer answers.
    if (task.phase !== 'open') return `${id(task.taskId)} is ${forDisplay(task.phase)}: \`${typed(verb)}\` reports on work being done.`;
    return undefined;
  }

  /** The report, through the board: on the person's open run, or the card's when `by` names one. */
  async #apply(
    verb: ReportCommand['verb'],
    taskId: string,
    by: Reporter,
    text: string,
  ): Promise<{ ok: true; task: TaskRow; run?: RunRow | undefined } | Refusal> {
    const service = this.#deps.service;
    switch (verb) {
      case 'done':
      case 'approve':
        return service.complete(taskId, by, { summary: text }, { signal: this.#stopping.signal });
      case 'block':
        // A person's block on their own task needs their input (spec §5.4).
        return service.block(taskId, by, { kind: 'needs_input', reason: text });
      case 'changes':
        return service.requestChanges(taskId, by, text);
    }
  }

  #reported(verb: ReportCommand['verb'], taskId: string): string {
    switch (verb) {
      case 'done':
        return `Done: ${id(taskId)} is complete.`;
      case 'approve':
        return `Approved: ${id(taskId)} is complete.`;
      case 'block':
        return `Blocked ${id(taskId)} (needs\\_input). An operator unblocks it with \`/kanban task unblock ${taskId} [comment]\`.`;
      case 'changes':
        return `Changes requested on ${id(taskId)}: it goes back to its assignee, with your reason.`;
    }
  }

  /**
   * A press of one of a person's card's buttons (spec §9.2), or of a notice's
   * Unblock: the board's answer, which the router notes in the log -- the chat is
   * told nothing, and the card shows what happened. The nonce must match the task and what
   * the card was for; who pressed is the callback's operator; the run is
   * re-checked in the board's transaction.
   *
   * **Answered at once.** Lark waits about three seconds for a callback's answer,
   * and the SDK answers only once this returns, so a report -- whose gates may
   * run for minutes -- is made in the background: the card is redrawn as being
   * worked on, and then with what happened. `idle()` waits for that work.
   *
   * **A card refused stays pressable.** The SDK drops a press it has seen -- the
   * same card, presser and button value -- for twelve hours, whatever the box
   * held. So a press this person may make that is refused for what it carried --
   * an empty box, a gate, a busy workspace -- redraws the card live, saying why,
   * with buttons whose value carries the next attempt. A card acted on, or out of
   * date, is redrawn without buttons. A press by the wrong person, or one whose
   * payload does not match, changes nothing.
   */
  async card(action: InboundCardAction): Promise<string> {
    this.#names = undefined;
    const v = action.value;
    const verb = field(v, 'act');
    const taskId = field(v, 'task');
    const nonce = field(v, 'nonce');
    const event = field(v, 'event');
    // What the card is for: its run, or for an Unblock, the event that blocked the task.
    const ref = verb === 'unblock' ? (event === undefined ? undefined : `event:${event}`) : field(v, 'run');
    if (verb === undefined || taskId === undefined || nonce === undefined || ref === undefined) {
      return 'That button is missing its payload.';
    }
    if (!constantTimeEqual(boardCardNonce(this.#deps.appId, taskId, ref), nonce)) {
      return 'That button does not match the card it is on.';
    }
    const presser = action.operator;
    if (!this.#deps.hasTier(presser, 'talk')) return 'You do not have talk tier here.';
    this.#deps.people.saw(seen(presser));
    const by = principalOf(presser);
    if (by === undefined) return NO_UNION_ID;
    if (verb === 'unblock') {
      if (!this.#deps.hasTier(presser, 'operate')) return 'Unblock changes the board, and needs operator permission.';
      const r = this.#deps.service.unblock(taskId, by, undefined, { blockedAt: Number(event) });
      if (!r.ok) {
        if (r.code !== 'stale' && r.code !== 'illegal_transition') return refused(r);
        // Lifted before this press, by an unblock or an archive: the card is redrawn as it stands, beside the reply.
        this.#liftedNotice(action.messageId);
        return `${id(taskId)} is not blocked as that notice said any more: \`/kanban task show ${taskId}\` says where it is.`;
      }
      this.#liftedNotice(action.messageId);
      this.#changed();
      return `${id(taskId)} is unblocked, back to ${r.task.phase}.`;
    }
    if (verb === 'stop') return this.#stopPress(action.messageId, taskId, ref, by, presser);
    if (verb !== 'done' && verb !== 'block' && verb !== 'approve' && verb !== 'changes') {
      return 'That button is not one the board knows.';
    }
    const shown = this.#deps.service.show(taskId);
    if (!shown.ok) return refused(shown);
    const { task } = shown.view;
    const run = shown.view.runs.find((r) => r.runId === ref);
    if (run === undefined) return 'That button is not for a run of this task.';
    const allowed = this.#mayPress(verb, run, by, presser);
    if (allowed !== undefined) return allowed;
    const tried = Number(field(v, 'try') ?? '0');
    const press: Press = { messageId: action.messageId, run, attempt: Number.isSafeInteger(tried) && tried >= 0 ? tried + 1 : 1 };
    // Redraws go in the background, each bounded: Lark waits about three seconds for this answer.
    if (run.endedAt !== null) {
      this.#track(this.#outOfDate(press, task).then(() => undefined));
      return outOfDate(task.taskId);
    }
    // A press while one is being worked on for this card would redraw over it.
    if (this.#busy.has(action.messageId)) return 'That card is being worked on: it shows the outcome when it is done.';
    const text = (action.input ?? '').trim();
    const empty =
      verb === 'block' && text === ''
        ? 'Type why it is blocked in the box, then press Block.'
        : verb === 'changes' && text === ''
          ? 'Type what needs changing in the box, then press Request changes.'
          : undefined;
    if (empty !== undefined) {
      this.#track(this.#redrawLive(press, empty));
      return empty;
    }
    // By chat name, two of one name told apart; one with no name is shown through Lark's person element, by open_id.
    const named = this.#nameOf(by) ?? presser.displayName ?? undefined;
    const name = named === undefined || named === '' ? undefined : label(named, 80);
    this.#busy.add(press.messageId);
    this.#track(this.#press(verb, press, by, name ?? { openId: presser.openId }, text).finally(() => this.#busy.delete(press.messageId)));
    return `${{ done: 'Completing', block: 'Blocking', approve: 'Approving', changes: 'Asking for changes on' }[verb]} ${id(taskId)}: the card shows how it goes.`;
  }

  /**
   * A progress card's Stop (progress cards spec §8): operate tier, read live;
   * the card's run, an agent's, of this task; then, for a run still open and
   * not ending already, the same stop as `/kanban task stop`, bound to the run,
   * and the card redrawn at once. A press on an ended run, or one whose run
   * ended before the stop, draws the card final with "This run has ended."
   * Answered at once: the redraws go on in the background.
   */
  #stopPress(messageId: string, taskId: string, runId: string, by: string, presser: Principal): string {
    if (!this.#deps.hasTier(presser, 'operate')) {
      this.#progress(() => this.#deps.progressRefused?.(messageId, runId));
      return 'Stop changes the board, and needs operator permission.';
    }
    const shown = this.#deps.service.show(taskId);
    if (!shown.ok) return refused(shown);
    const run = shown.view.runs.find((r) => r.runId === runId);
    if (run === undefined) return 'That button is not for a run of this task.';
    if (run.agentConfig === null) return "That button is not for an agent's run.";
    const ended = (): string => {
      this.#progress(() => this.#deps.progressEnded?.(messageId, runId));
      return `That run has ended: \`/kanban task show ${taskId}\` says where the task is.`;
    };
    if (run.endedAt !== null) return ended();
    if (run.outcome !== null && !REPORTED.has(run.outcome)) return 'That run is already ending.';
    const r = this.#deps.service.stop(taskId, by, { runId });
    if (!r.ok) return r.code === 'run_superseded' || r.code === 'no_open_run' ? ended() : refused(r);
    this.#decided(r.run);
    this.#changed();
    this.#progress(() => this.#deps.progressRedraw?.(runId));
    return r.run.outcome === 'cancelled'
      ? `Stopping ${id(taskId)}: the card shows how it goes.`
      : `${id(taskId)}'s run had already reported (${forDisplay(r.run.outcome ?? 'undecided')}); it is being closed, and the task keeps that outcome.`;
  }

  /** A progress card's redraw, in the background: Lark waits about three seconds for the press's answer. */
  #progress(redraw: () => Promise<void> | undefined): void {
    this.#track(Promise.resolve().then(async () => {
      await redraw();
    }));
  }

  /**
   * The report a press asked for, in the background: the card redrawn as worked
   * on while the report is made -- never holding it back -- then with the outcome,
   * once the first redraw has settled or been given up on, so the outcome is
   * always drawn after it.
   */
  async #press(verb: ReportCommand['verb'], press: Press, by: string, who: string | { openId: string }, text: string): Promise<void> {
    this.#names = undefined;
    const shown = this.#deps.service.show(press.run.taskId);
    const task = shown.ok ? shown.view.task : { taskId: press.run.taskId, title: '' };
    const working = this.#redraw(press.messageId, renderCardOutcome(task, 'Working on it…', undefined, this.#nameOf));
    let r: { ok: true; task: TaskRow; run?: RunRow | undefined } | Refusal;
    try {
      const as = verb === 'done' || verb === 'block' ? 'assignee' : press.run.assignee.name === by ? 'reviewer' : 'operator';
      r = await this.#apply(verb, press.run.taskId, { kind: 'person', principal: by, runId: press.run.runId, as }, text);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.#note(`kanban: a press on card ${press.messageId} failed: ${redactKnownSecrets(detail)}`);
      await working;
      await this.#redrawLive(press, `The board could not do that: ${label(detail, 600)}`);
      return;
    }
    await working;
    if (!r.ok) {
      if (r.code === 'run_superseded') await this.#outOfDate(press, task);
      else await this.#redrawLive(press, cardNote(r));
      return;
    }
    this.#changed();
    const byName = typeof who === 'string' ? ` by ${who}` : '';
    const reviewer = sentForReview(verb, r.task);
    const outcome = {
      done: reviewer === undefined ? `Done${byName}.` : `Sent for review to ${this.#whom(reviewer)}${byName}.`,
      approve: `Approved${byName}.`,
      block: `Blocked${byName}: ${label(text, 300)}`,
      changes: `Changes requested${byName}: ${label(text, 300)}`,
    }[verb];
    await this.#redraw(press.messageId, renderCardOutcome(task, outcome, typeof who === 'string' ? undefined : who.openId, this.#nameOf));
  }

  /** A card for a run that is over: redrawn so, and said so. */
  async #outOfDate(press: Press, task: { taskId: string; title: string }): Promise<string> {
    await this.#redraw(press.messageId, renderCardOutcome(task, 'This card is out of date: the task has moved on since it was sent.', undefined, this.#nameOf));
    return outOfDate(task.taskId);
  }

  /** The card redrawn as it was, from the board as it is, with why the press did nothing, and buttons of the next attempt. */
  async #redrawLive(press: Press, note: string): Promise<void> {
    this.#names = undefined;
    const reading = this.#deps.service.cardReading(press.run.runId);
    if (reading === undefined) return;
    // A run that ended meanwhile -- typed, stopped, reassigned -- has no card to press again.
    if (reading.run.endedAt !== null) {
      await this.#outOfDate(press, reading.task);
      return;
    }
    const facts: CardFacts = {
      ...reading,
      attempt: press.attempt,
      note: `**Not done.** ${note}`,
      nameOf: this.#nameOf,
    };
    const view = press.run.kind === 'review' ? renderReviewCard(facts, this.#deps.appId) : renderTaskCard(facts, this.#deps.appId);
    await this.#redraw(press.messageId, { ...view, markdown: redactKnownSecrets(view.markdown) });
  }

  /** A notice whose block is lifted, redrawn in the background: Lark waits about three seconds for the press's answer. */
  #liftedNotice(messageId: string): void {
    const lifted = this.#deps.liftedNotice;
    if (lifted === undefined) return;
    this.#track(Promise.resolve().then(() => lifted(messageId)));
  }

  /** Background work, tracked so `idle()` -- and the gateway's stop -- can wait for it. */
  #track(work: Promise<void>): void {
    const tracked = work.catch((err: unknown) => this.#note(`kanban: ${redactKnownSecrets(err instanceof Error ? err.message : String(err))}`));
    this.#pending.add(tracked);
    void tracked.finally(() => this.#pending.delete(tracked));
  }

  /**
   * The gateway is stopping: the gates of a report being made -- from a press or
   * typed -- are killed, and nothing is applied, as the worker socket's are; the
   * next report after a restart runs them again.
   */
  stop(): void {
    this.#stopping.abort();
  }

  /** Once no press is being worked on, or `boundMs` has passed: true once drained. */
  async idle(boundMs?: number): Promise<boolean> {
    const drained = (async () => {
      while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
      return true;
    })();
    if (boundMs === undefined) return drained;
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), boundMs);
    });
    try {
      return await Promise.race([drained, bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Undefined when this person may press this button of this run's card; otherwise why not. */
  #mayPress(verb: ReportCommand['verb'], run: RunRow, by: string, presser: Principal): string | undefined {
    // Only a person's run is sent a card; an agent's is decided by its agent.
    if (run.assignee.kind !== 'human') return "That button is not for a person's card.";
    const forWork = verb === 'done' || verb === 'block';
    if (forWork !== (run.kind === 'work')) return 'That button is not for this kind of card.';
    if (run.assignee.name === by) return undefined;
    if (!forWork && this.#deps.hasTier(presser, 'operate')) return undefined;
    return `This card is for ${this.#whom(run.assignee)}.`;
  }

  /**
   * Best effort: the board has the decision already, and the card is only a
   * picture of it. Bounded by `redrawTimeoutMs`: the SDK's card update has no
   * timeout of its own, and a redraw that never answered would hold the press
   * that waits for it -- and so its card, as being worked on -- until a restart.
   */
  async #redraw(messageId: string, view: CardView): Promise<void> {
    const redraw = this.#deps.redraw;
    if (redraw === undefined) return;
    const ms = this.#deps.redrawTimeoutMs ?? REDRAW_MS;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), ms);
    });
    // A redraw that throws at once is a failed redraw, not a failed press.
    const sent = Promise.resolve().then(() => redraw(messageId, view));
    try {
      if ((await Promise.race([sent.then(() => 'drawn' as const), late])) === 'late') {
        this.#note(`kanban: redrawing card ${messageId} took longer than ${ms} ms; going on without it`);
      }
    } catch (err) {
      this.#note(`kanban: redrawing card ${messageId} failed: ${redactKnownSecrets(err instanceof Error ? err.message : String(err))}`);
    } finally {
      clearTimeout(timer);
      sent.catch(() => undefined);
    }
  }

  /**
   * `/kanban task new` (spec §9.1): created from this chat, which is subscribed to it.
   * The message id is the idempotency key, so a redelivery that got past the
   * router's own dedup still makes one task. A fresh task from a group at chat
   * scope gets a thread of its own, on the command (spec §19.1): it is answered in
   * both wordings, naming it, and held until the router says where its reply went.
   */
  #create(command: NewTaskCommand, by: string, message: InboundMessage, key: BindingKey): string | KanbanAnswer {
    const named: { assignee?: string; reviewer?: string } = {};
    for (const role of ['assignee', 'reviewer'] as const) {
      const name = command[role];
      if (name === undefined) continue;
      const n = this.#named(name, message);
      if (!n.ok) return n.reply;
      named[role] = n.name;
    }
    const big = tooBig(command, forDisplay);
    if (big !== undefined) return big;
    // On the chat's board (spec §16).
    const board = this.#deps.service.chatBoard(chatAt(key));
    if (board.archivedAt !== null) {
      return `This chat is on board ${boardName(board)}, which is archived: \`/kanban board use <board>\` moves it to another first.`;
    }
    const r = this.#deps.service.create({
      board: board.name,
      title: command.title,
      ...(command.body === '' ? {} : { body: command.body }),
      contract: command.contract,
      ...named,
      ...(command.workspace === undefined ? {} : { workspace: command.workspace }),
      ...(command.parents.length === 0 ? {} : { parents: command.parents }),
      // A wake runs as the person who set it (wake spec §3.2): the sender, at no depth.
      ...(command.wake === true ? { wake: { by, depth: 0, ...(command.wakeRole === undefined ? {} : { role: command.wakeRole }) } } : {}),
      idempotencyKey: `lark:${message.messageId}`,
      createdBy: by,
      createdVia: {
        kind: 'chat',
        channel: key.channel,
        appId: key.appId,
        conversationId: key.conversationId,
        threadId: key.threadId,
        // In a group's thread, its root: where a card and a notice in it reply to (spec §19.4). A direct message has none (§19.1).
        ...(message.chatType !== 'group' || key.threadId === '' || message.rootId === undefined ? {} : { rootId: message.rootId }),
        // A direct message or a group, so a wake can tell which (wake spec §2.1).
        chatType: message.chatType,
      },
    });
    if (!r.ok) return refused(r);
    const { task } = r;
    if (r.existing) return `Already created, as ${id(task.taskId)}.`;
    // Held from here, with no await before it, so the dispatcher's pass below, and
    // the card poster, find it held (spec §19.4).
    const thread = message.chatType === 'group' && key.threadId === '';
    if (thread) this.#hold(task.taskId);
    try {
      this.#changed();
      if (thread) return { text: this.#created(task, 'thread'), quoted: this.#created(task, 'chat'), thread: task.taskId };
      // In a thread whose root is known, its card can come there too.
      return this.#created(task, message.chatType === 'group' && key.threadId !== '' && message.rootId !== undefined ? 'thread' : 'chat');
    } catch (err) {
      // The task stands, at chat scope, as one whose reply failed: no hold to wait out.
      if (thread) this.#release(task.taskId);
      throw err;
    }
  }

  /**
   * The "Created" reply (spec §19.5): in the words of a thread the task's card can
   * come to, or in words true anywhere: a direct message, a quoted reply, or a
   * thread with no root.
   */
  #created(task: TaskRow, where: 'thread' | 'chat'): string {
    const whom =
      task.assignee === null
        ? 'nobody yet (`/kanban task assign ' + task.taskId + ' <role or @person>` gives it to someone)'
        : this.#whom(task.assignee);
    const card =
      task.assignee?.kind !== 'human'
        ? ''
        : where === 'thread'
          ? ' Their card comes in this thread when it is ready, or by direct message if they are not in this group.'
          : ' They are sent it as a card, in a direct message, once it is ready.';
    return (
      `Created ${id(task.taskId)}: **${titleText(task.title, this.#nameOf)}**, for ${whom}` +
      `${task.workspace === null ? '' : `, in ${label(task.workspace)}`}` +
      `${task.board === DEFAULT_BOARD ? '' : `, on board ${boardName(task.board)}`}.${card} ` +
      `${where === 'thread' ? 'This thread' : 'This chat'} hears when it is done, needs review, has changes requested, blocks, is retried after a failure, gives up or is stranded.` +
      (task.wakeBy === null ? '' : task.wakeRole === null ? ' Its outcomes wake the agent here.' : ` Its outcomes wake role ${task.wakeRole} here.`)
    );
  }

  /**
   * `/kanban task wake <task> on|off` (wake spec §3.1, §3.4), typed in a chat
   * that follows the task: its subscription of this bot is in this chat, in any
   * thread of it or at its chat scope, as the wake runs a turn in that chat's
   * session as the person who turned it on. On runs as the sender.
   */
  #wake(taskId: string, on: boolean, by: string, key: BindingKey, role?: string): string {
    const service = this.#deps.service;
    // Every chat of this bot that follows the task must be this one: a wake set here wakes each of them, as the sender.
    if (service.followsOf(taskId, key.appId).some((f) => f.chat !== key.conversationId)) {
      return `Not done: ${id(taskId)} is followed by another chat, so its wake is set there, or from the terminal`;
    }
    const r = service.setWake(taskId, on ? { on: true, as: by, ...(role === undefined ? {} : { role }) } : { on: false }, by, key.appId);
    if (!r.ok) return refused(r);
    if (!on) return `Wake is off for ${id(taskId)}: its outcomes are notices only.`;
    // Already on past a max_depth lowered since (wake spec §5.4): it stays on, as its setter.
    if (r.kept) return `Wake stays on for ${id(taskId)}, run as ${personText(r.task.wakeBy ?? by, this.#nameOf)}: it is ${r.task.wakeDepth} tasks deep, so it cannot be set again.`;
    if (r.tooDeep) return `${tooDeepLine(taskId, r.task.wakeDepth)}.`;
    const as = personText(by, this.#nameOf);
    if (role !== undefined) {
      return r.changed
        ? `Wake is on for ${id(taskId)}: its outcomes now make a task for role ${role} where it is followed, set by ${as}.`
        : `Wake is already on for ${id(taskId)}, for role ${role}, set by ${as}.`;
    }
    return r.changed
      ? `Wake is on for ${id(taskId)}: its outcomes now start a turn of the agent where it is followed, run as ${as}.`
      : `Wake is already on for ${id(taskId)}, run as ${as}.`;
  }

  /**
   * The principal a name in chat stands for: an @-mention, found among the
   * message's mentions by the name Lark's text shows, or a principal typed out.
   * A bare word is a role, as typed. A person without talk tier is refused here,
   * by the name typed (spec §4.2); the service refuses them too, for its other
   * callers.
   */
  #named(name: string, message: InboundMessage): Named {
    if (!isPerson(name)) return { ok: true, name };
    const found = this.#mentioned(name, message);
    if (!found.ok) return found;
    if (!this.#deps.people.canTalk(found.name)) {
      return {
        ok: false,
        reply: `${label(name, 80)} cannot be given work: being assigned lets a person report on the task, which needs talk tier, and the gateway does not know them to have it.`,
      };
    }
    return found;
  }

  /** A person's principal: typed out, or the @-mention's, by the ids Lark sent with the message (`mentionedPerson`). */
  #mentioned(name: string, message: InboundMessage): Named {
    if (!name.startsWith('@')) return { ok: true, name: `lark:${name.slice('lark:'.length)}` };
    const found = mentionedPerson(name, message);
    return found.ok ? { ok: true, name: personPrincipal(found.unionId) } : { ok: false, reply: found.reply };
  }

  /** What a reply calls a person (spec §9.3): the people directory's chat name, two of one name told apart. */
  readonly #nameOf: NameOf = (principal) => (this.#names ??= this.#deps.people.chatNames())(principal);

  /**
   * The people table as read for the reply being made: read at its first name,
   * and dropped as each command, press or redraw starts, so a reply naming many
   * people reads it once and the next reply reads it afresh.
   */
  #names: NameOf | undefined;

  /** A role, as a role; a person by name, else by principal (spec §9.3), never mentioned. */
  #whom(a: Assignee): string {
    if (a.kind === 'role') return `role ${forDisplay(a.name)}`;
    return personText(a.name, this.#nameOf);
  }

  /** An agent run the change decided: its turn is cancelled, and it closes when the turn ends. */
  #decided(run: RunRow | undefined): void {
    if (run === undefined || run.endedAt !== null || run.agentConfig === null) return;
    this.#tell(() => this.#deps.cancel?.(run.runId));
  }

  #changed(): void {
    this.#tell(() => this.#deps.changed?.());
  }

  /** The dispatcher is told, never relied on: its failure is not the command's. */
  #tell(fn: () => void): void {
    try {
      fn();
    } catch {
      // The sweep finds the work within a minute.
    }
  }
}
