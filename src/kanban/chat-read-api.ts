import { parseArgs } from 'node:util';
import type { Db } from '../db/open.js';
import { nameProblem } from '../names.js';
import { redactKnownSecrets } from '../secrets.js';
import type { BindingKey, Principal } from '../types.js';
import { LIST_FILTERS } from './chat-parse.js';
import { parseStats } from './stats.js';
import { chatStats, chatTaskBody, listed, named, type NameOf } from './chat-render.js';
import { personPrincipal } from './people.js';
import type { ChatReadTokens } from './chat-read-tokens.js';
import { cutToBytes } from './limits.js';
import type { InstanceSummary, KanbanService } from './service.js';
import type { TaskRow } from './types.js';

/** The chat read protocol is deliberately smaller than talk tier. No CLI or
 * human command is dispatched here. See the chat Kanban reads design §6. */
export const CHAT_READS = ['stats', 'board list', 'task list', 'task show', 'workflow list', 'workflow instances', 'workflow show', 'workflow preview'] as const;
type Verb = typeof CHAT_READS[number];
interface Deps {
  db: Db;
  service: Pick<KanbanService, 'chatBoard' | 'boardNamed' | 'boards' | 'stats' | 'list' | 'show' | 'workflows' | 'instances' | 'instance' | 'previewWorkflow'>;
  tokens: Pick<ChatReadTokens, 'reader'>;
  canTalk(sender: Principal, key: BindingKey): boolean;
  nameOf: NameOf;
}

const BAD = { ok: false, code: 'bad_request', message: 'Invalid chat board query. Check the arguments. Use --board NAME to select a board.' };
const DENIED = { ok: false, code: 'unauthorized', message: 'This turn cannot read the board.' };
const MISSING = { ok: false, code: 'not_found', message: 'No such item is visible here.' };
const OTHER = { ok: false, code: 'other_board', message: 'This item belongs to another board. Check the board name.' };
const PAGE = 30;

function page<T>(rows: readonly T[], offset: number, select: (row: T) => unknown) {
  const end = offset + PAGE;
  return { items: rows.slice(offset, end).map(select), count: rows.length, next_offset: end < rows.length ? end : null };
}

function parseQuery(verb: Verb, args: string[]) {
  if (verb === 'stats') {
    const stats = parseStats(args, 'agent');
    if (!stats) return;
    return { word: undefined, offset: stats.offset, pairs: [], asked: stats.board, workflow: stats.workflow };
  }
  const { positionals, values } = parseArgs({
    args, strict: true, allowPositionals: true,
    options: {
      json: { type: 'boolean' }, offset: { type: 'string' },
      board: { type: 'string', multiple: true }, param: { type: 'string', multiple: true },
    },
  });
  const [word] = positionals;
  const [asked, extra] = values.board ?? [];
  if (extra !== undefined || (asked !== undefined && (verb === 'board list' || nameProblem('board', asked) !== undefined))) return;
  if (positionals.length > 1 || (word !== undefined && !word.trim())) return;
  if (verb === 'task show' && values.offset !== undefined) return;
  if (values.offset !== undefined && !/^\d+$/.test(values.offset)) return;
  const offset = Number(values.offset ?? 0);
  if (!Number.isSafeInteger(offset)) return;
  if (verb !== 'workflow preview' && values.param !== undefined) return;
  const pairs = [];
  for (const param of values.param ?? []) {
    const eq = param.indexOf('=');
    if (eq <= 0) return;
    pairs.push({ key: param.slice(0, eq), value: param.slice(eq + 1) });
  }
  return { word, offset, pairs, asked, workflow: undefined };
}

function progress({ instance, status, total, done, blocked }: InstanceSummary) {
  return { instance_id: instance.instanceId, name: instance.name, status, total, done, blocked };
}

export class ChatReadApi {
  constructor(private readonly deps: Deps) {}

  handle(request: Record<string, unknown>): Record<string, unknown> {
    const { chat_read: verb, token, args } = request;
    if (Object.keys(request).length !== 3 || typeof verb !== 'string' || !CHAT_READS.includes(verb as Verb) ||
        typeof token !== 'string' || !Array.isArray(args) || !args.every((a) => typeof a === 'string')) return BAD;
    let query;
    try {
      query = parseQuery(verb as Verb, args);
    } catch {
      return BAD;
    }
    if (query === undefined) return BAD;
    const { db, tokens, canTalk } = this.deps;
    try {
      // Keep the binding, grant, board selection and item reads on one snapshot.
      return db.transaction(() => {
        const reader = tokens.reader(token);
        if (reader === undefined || !canTalk(reader.sender, reader.key)) return DENIED;
        return this.#read(reader.key, reader.sender, verb as Verb, query, 'agent');
      }).deferred();
    } catch {
      return { ok: false, code: 'unavailable', message: 'The board could not answer the query.' };
    }
  }

  /** Direct chat commands use the same access check as agent reads. Only
   * direct reports get a requester table. No operator or write path. */
  command(key: BindingKey, sender: Principal, verb: string, args: string[]): Record<string, unknown> {
    if (!CHAT_READS.includes(verb as Verb)) return BAD;
    try {
      const query = parseQuery(verb as Verb, args);
      if (!query) return BAD;
      return this.deps.db.transaction(() => this.deps.canTalk(sender, key)
        ? this.#read(key, sender, verb as Verb, query, 'command') : DENIED).deferred();
    } catch {
      return BAD;
    }
  }

  #read(
    key: BindingKey, sender: Principal, verb: Verb,
    query: NonNullable<ReturnType<typeof parseQuery>>, source: 'agent' | 'command',
  ): Record<string, unknown> {
    const { service } = this.deps;
    const { word, offset, pairs, asked } = query;
    const current = service.chatBoard(key).name;
    // A board selects a queue for this read only. A global ID already identifies
    // its board, so an explicit selector on show is an assertion.
    if (asked !== undefined && service.boardNamed(asked) === undefined) {
      return { ok: false, code: 'unknown_board', message: 'No board has that name.' };
    }
    const board = asked ?? current;
    const result = { ok: true, current_board: current, board };
    const person = (id: string) => this.deps.nameOf(id)?.trim() || 'person';
    // Free text and preview parameters must never become directory lookups.
    // Mask before clipping so a cut cannot expose part of a known secret.
    const text = (raw: string, max = 512) => {
      const safe = redactKnownSecrets(named(redactKnownSecrets(raw), () => 'person'));
      const clipped = cutToBytes(safe, max);
      return safe === clipped ? safe : clipped + ' [truncated]';
    };
    const who = (a: TaskRow['assignee']) => a === null ? null : { kind: a.kind, name: a.kind === 'role' ? a.name : text(person(a.name), 120) };
    const summary = (task: TaskRow, status: string) => ({
      task_id: task.taskId, title: text(task.title), status, assignee: who(task.assignee), reviewer: who(task.reviewer),
      created_at: task.createdAt, closed_at: task.closedAt,
    });
    switch (verb) {
      case 'stats': {
        const stats = service.stats(board, query.workflow, { requesters: source === 'command' });
        return { ...result, ...chatStats(stats, offset, this.deps.nameOf) };
      }
      case 'board list': {
        if (word !== undefined && word !== 'all') return BAD;
        const boards = service.boards({ archived: word === 'all', including: current });
        return { ...result, ...page(boards, offset, ({ board: b, counts }) => ({
          name: b.name, current: b.name === current, archived: b.archivedAt !== null, counts,
        })) };
      }
      case 'task list': {
        const filter = LIST_FILTERS.find((f) => f === word);
        if (word !== undefined && filter === undefined) return BAD;
        return { ...result, ...page(listed(service.list(board), filter), offset, (e) => summary(e.task, e.status)) };
      }
      case 'task show': {
        if (word === undefined) return BAD;
        const shown = service.show(word);
        if (!shown.ok) return MISSING;
        const v = shown.view;
        const task = v.task;
        if (asked !== undefined && task.board !== asked) return OTHER;
        const links = (tasks: TaskRow[]) => tasks.slice(0, PAGE).map((t) => ({ task_id: t.taskId, status: v.statuses.get(t.taskId) }));
        const report = v.runs.findLast((run) => run.summary !== null);
        return {
          ...result, board: task.board,
          task: {
            ...summary(task, v.status), body: text(chatTaskBody(task), 2048),
            contract: Object.fromEntries(Object.entries(task.contract).map(([k, value]) => [k, text(value, 1024)])),
            block_kind: task.blockKind, block_reason: task.blockReason === null ? null : text(task.blockReason, 1024),
            cooldown_until: task.cooldownUntil,
            waiting: v.waiting?.map((w) => w.kind === 'workspace' ? { kind: w.kind } : w) ?? [],
            latest_report: report === undefined ? null : { kind: report.kind, outcome: report.outcome, summary: text(report.summary ?? '', 2048) },
            parents: links(v.parents), children: links(v.children), links_truncated: v.parents.length > PAGE || v.children.length > PAGE,
            workflow: v.member && { instance_id: v.member.instanceId, step: v.member.step },
          },
        };
      }
      case 'workflow instances': {
        if (word !== undefined && word !== 'all') return BAD;
        const r = service.instances(board, word === 'all');
        return { ...result, scanned: r.read, total_instances: r.total, ...page(r.instances, offset, progress) };
      }
      case 'workflow show': {
        if (word === undefined) return BAD;
        const r = service.instance(word);
        if (!r.ok) return MISSING;
        if (asked !== undefined && r.view.instance.board !== asked) return OTHER;
        return {
          ...result, board: r.view.instance.board, ...progress(r.view), routing_failed: r.view.routingFailed !== undefined,
          steps: r.view.steps?.map(({ step, state, done, items }) => ({ step, state, done, items })),
          ...page(r.view.members, offset, (m) => ({ step: m.step, ...summary(m.task, m.status) })),
        };
      }
      case 'workflow list':
      case 'workflow preview': {
        const catalog = service.workflows().usable;
        if (verb === 'workflow list') {
          if (word !== undefined) return BAD;
          const available = catalog.filter((w) => w.board === undefined || w.board === board);
          return { ...result, ...page(available, offset, (w) => ({
            name: w.name, pinned_board: w.board ?? null, description: text(w.description ?? ''),
            params: w.params.map(({ name, list, required, source }) => ({
              name, list, required: source ? false : required, ...(source ? { source } : {}),
            })),
          })) };
        }
        if (word === undefined) return BAD;
        const definition = catalog.find((w) => w.name === word);
        if (definition === undefined) return MISSING;
        if (definition.board !== undefined && definition.board !== board) {
          return { ...OTHER, board: definition.board, message: 'This workflow is pinned to another board. Preview with --board and its name.' };
        }
        const r = service.previewWorkflow({
          workflow: word, board, params: { from: 'terminal', pairs },
          createdBy: sender.unionId ? personPrincipal(sender.unionId) : 'chat-read', createdVia: { kind: 'chat', ...key },
        });
        if (!r.ok && (r.code === 'sender_required' || r.code === 'sender_managed')) return { ok: false, code: r.code, message: r.message };
        if (!r.ok) return { ok: false, code: 'invalid', message: 'Cannot preview here. Check workflow parameters or use /kanban workflow preview in chat.' };
        if (r.dag.board !== board) return OTHER;
        return {
          ...result, workflow: word, preview: true,
          steps: r.plan?.steps.map(({ step, made }) => ({ step, made })),
          ...page(r.dag.tasks, offset, (t) => ({
            ref: t.ref, title: text(t.title), step: t.step, parents: t.parents.slice(0, PAGE), links_truncated: t.parents.length > PAGE,
            assignee: t.assignee?.startsWith('lark:') ? 'person' : t.assignee,
          })),
        };
      }
    }
  }
}
