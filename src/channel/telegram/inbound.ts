import { setTimeout as delay } from 'node:timers/promises';
import { getApproval } from '../../db/approvals.js';
import { resolveBinding } from '../../db/bindings.js';
import type { Db } from '../../db/open.js';
import type { Router } from '../../core/router.js';
import type { TelegramConfig } from '../../config.js';
import { Authorizer } from '../../policy/auth.js';
import type { InboundMessage, Principal } from '../../types.js';
import { forPlainText, truncate } from '../escape.js';
import { ChannelError } from '../types.js';
import { positive, record, type TelegramAdapter } from './adapter.js';

export function telegramAuthorizer(config: TelegramConfig): Authorizer {
  return new Authorizer({
    ownerOpenId: 'telegram:' + config.owner, allowTalk: config.talk.map((id) => 'telegram:' + id),
    allowOperate: config.operate.map((id) => 'telegram:' + id),
    // Private chat IDs are positive and match the user. Groups are negative.
    allowChats: [...config.talk, ...config.groups], allowDirectMessages: config.directMessages,
    allowMentionAll: false, allowBots: [],
  });
}

function sender(user: unknown): Principal | undefined {
  if (!record(user) || !positive(user.id) || user.is_bot !== false) return;
  return { openId: 'telegram:' + user.id, unionId: null, displayName: null };
}

function address(message: Record<string, unknown>) {
  const chat = message.chat;
  if (!record(chat) || typeof chat.id !== 'number' || !Number.isSafeInteger(chat.id) || !positive(message.message_id)) return;
  const dm = chat.type === 'private';
  if (dm ? chat.id <= 0 : (chat.type !== 'group' && chat.type !== 'supergroup') || chat.id >= 0) return;
  const topic = message.is_topic_message === true;
  if (topic && !positive(message.message_thread_id)) return;
  return {
    chatId: String(chat.id), chatType: dm ? 'p2p' as const : 'group' as const,
    threadId: topic ? String(message.message_thread_id) : '', number: message.message_id,
  };
}

export function telegramMessage(adapter: TelegramAdapter, username: string, msg: unknown): InboundMessage | undefined {
  if (!record(msg) || typeof msg.text !== 'string' || msg.sender_chat || msg.forward_origin ||
      msg.forward_date || msg.via_bot || msg.is_automatic_forward || msg.business_connection_id) return;
  const who = sender(msg.from);
  const at = address(msg);
  if (!at || !who || (at.chatType === 'p2p' && who.openId !== 'telegram:' + at.chatId)) return;
  let text = msg.text.trimStart();
  const reply = msg.reply_to_message;
  let addressed = record(reply) && record(reply.from) && reply.from.is_bot === true &&
    'telegram:' + reply.from.id === adapter.appId;
  const mention = /^@([a-zA-Z0-9_]+)(?:[,:]?\s+|$)/.exec(text);
  if (mention) {
    if (mention[1]?.toLowerCase() === username.toLowerCase()) {
      addressed = true;
      text = text.slice(mention[0].length);
    } else if (at.chatType === 'group') return;
  }
  const command = /^\/(\w+)@(\w+)(?=\s|$)/.exec(text);
  if (command) {
    if (command[2]?.toLowerCase() !== username.toLowerCase()) return;
    addressed = true;
    text = '/' + command[1] + text.slice(command[0].length);
  }
  if (at.chatType === 'group' && !addressed) return;
  if (/^\/start(?:\s|$)/i.test(text)) text = '/help';
  return {
    messageId: adapter.messageId(at.chatId, at.number), appId: adapter.appId, chatId: at.chatId,
    chatType: at.chatType, threadId: at.threadId, sender: who, senderIsBot: false, text,
    mentionedBot: addressed, mentionAll: false, attachments: [],
    createTime: positive(msg.date) ? msg.date * 1000 : Date.now(),
  };
}

interface InboundDeps {
  db: Db;
  adapter: TelegramAdapter;
  router: Pick<Router, 'onMessage' | 'onCardAction'>;
  auth: Authorizer;
  note: (line: string) => void;
}

/** One consumer. The next poll confirms only updates already handed to the
 * router. Telegram retains the cursor, including across gateway restarts. */
export class TelegramInbound {
  readonly #abort = new AbortController();
  #running?: Promise<void>;
  constructor(private readonly deps: InboundDeps) {}

  start(): void {
    this.#running ??= this.#poll();
  }

  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#running;
  }

  async #poll(): Promise<void> {
    const signal = this.#abort.signal;
    const { adapter, note } = this.deps;
    let offset: number | undefined;
    let username: string | undefined;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        if (!username) {
          const me = await adapter.api.call('getMe', {}, signal);
          if (!record(me) || !positive(me.id) || me.is_bot !== true || 'telegram:' + me.id !== adapter.appId ||
              typeof me.username !== 'string' || !/^\w+$/.test(me.username)) {
            throw new ChannelError(401, 'Unexpected Telegram bot identity', false);
          }
          username = me.username;
          note('Telegram connected as @' + username);
        }
        const updates = await adapter.api.call('getUpdates', {
          ...(offset === undefined ? {} : { offset }), timeout: 25, limit: 25,
          allowed_updates: ['message', 'callback_query'],
        }, signal);
        if (!Array.isArray(updates)) throw new Error('Invalid Telegram poll');
        for (const update of updates) {
          if (signal.aborted) return;
          if (!record(update) || !Number.isSafeInteger(update.update_id) || typeof update.update_id !== 'number') continue;
          await this.receive(username, update);
          offset = update.update_id + 1;
        }
        backoff = 1000;
      } catch (err) {
        if (signal.aborted) return;
        const code = err instanceof ChannelError ? err.code : 0;
        const wait = Math.max(backoff, err instanceof ChannelError ? err.retryAfterMs ?? 0 : 0);
        const reason = code === 409 ? 'check for an existing webhook or poller' :
          code === 401 || code === 404 ? 'check the bot token and identity' : 'delivery unavailable';
        note(`Telegram polling error ${code} (${reason}). Retrying in ${wait} ms.`);
        await delay(wait, undefined, { signal }).catch(() => undefined);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  async receive(username: string, update: Record<string, unknown>): Promise<void> {
    const { adapter, router, auth } = this.deps;
    const callback = update.callback_query;
    if (record(callback) && typeof callback.id === 'string') {
      const text = await this.#button(callback).catch(() => 'Could not confirm this decision. Check /status.');
      await adapter.api.call('answerCallbackQuery', {
        callback_query_id: callback.id, text: truncate(forPlainText(text), 195),
      }, this.#abort.signal).catch(() => this.deps.note('Telegram callback acknowledgement unavailable'));
      return;
    }
    const msg = telegramMessage(adapter, username, update.message);
    if (msg && auth.admits(msg).ok) await router.onMessage(msg);
  }

  async #button(callback: Record<string, unknown>): Promise<string> {
    const refused = 'This button is unavailable.';
    const { adapter, router, db, auth } = this.deps;
    const operator = sender(callback.from);
    const message = callback.message;
    if (!operator || !auth.canOperate(operator) || !record(message) || !record(message.from) ||
        message.from.is_bot !== true || 'telegram:' + message.from.id !== adapter.appId) return refused;
    const at = address(message);
    if (!at || auth.admitsConversation(at.chatId, at.chatType) ||
        (at.chatType === 'p2p' && operator.openId !== 'telegram:' + at.chatId)) return refused;
    const parsed = typeof callback.data === 'string' && /^(a_[a-z0-9]{12})\.(\d{1,2})\.([0-9a-f]{32})$/.exec(callback.data);
    if (!parsed) return refused;
    const [, id, choice, nonce] = parsed;
    const approval = getApproval(db, id!);
    const option = approval?.options[Number(choice)];
    const messageId = adapter.messageId(at.chatId, at.number);
    if (!approval || !option || approval.cardMessageId !== messageId) return refused;
    const bound = resolveBinding(db, {
      channel: adapter.id, appId: adapter.appId, conversationId: at.chatId, threadId: at.threadId,
    });
    if (bound?.sessionId !== approval.sessionId) return refused;
    return await router.onCardAction({
      chatId: at.chatId, messageId, operator,
      value: { kind: 'approval', approvalId: id, optionId: option.optionId, nonce },
    }) ?? refused;
  }
}
