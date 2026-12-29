import { forPlainText, truncate } from '../escape.js';
import {
  ChannelError, ONE_MESSAGE, type ApprovalCardSpec, type ApprovalOutcomeView, type CardParts, type CardButton, type SendTextOptions,
  type CardSession, type Channel, type ChatMembers, type SendResult, type SendTarget,
} from '../types.js';

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function positive(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

/** The token is in the URL. Never propagate a fetch error, response body or redirect. */
export class TelegramApi {
  constructor(private readonly token: string, private readonly request: typeof fetch = fetch) {}

  async call(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(method === 'getUpdates' ? 35_000 : 10_000);
    let status = 0;
    let body: unknown;
    try {
      const response = await this.request('https://api.telegram.org/bot' + this.token + '/' + method, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = response.status;
      body = await response.json();
    } catch {
      throw new ChannelError(status || 503, 'Telegram ' + method + ' unavailable', true);
    }
    if (record(body) && body.ok === true && status === 200) return body.result;
    const code = record(body) && positive(body.error_code) ? body.error_code : status;
    const description = record(body) && typeof body.description === 'string' ? body.description : '';
    if (method === 'editMessageText' && code === 400 && /message is not modified/i.test(description)) return true;
    if (method === 'editMessageText' && code === 400 && /message to edit not found/i.test(description)) {
      throw new ChannelError(230011, 'Telegram message was removed', false);
    }
    const retry = record(body) && record(body.parameters) ? body.parameters.retry_after : undefined;
    throw new ChannelError(code, 'Telegram ' + method + ' failed', code === 429 || code >= 500,
      positive(retry) ? Math.min(retry, 86400) * 1000 : undefined);
  }
}

function plain(text: string): string {
  const safe = forPlainText(text);
  return safe.trim() ? truncate(safe, ONE_MESSAGE) : '…';
}

/** Mask before splitting, and never split a UTF-16 pair. During a turn
 * there is only one editable message. Final answers can continue in order. */
function display(parts: CardParts, final = false): string[] {
  const body = forPlainText([parts.tools, parts.answer, parts.status].filter(Boolean).join('\n\n')).trim() || '…';
  if (!final) return [truncate(body, ONE_MESSAGE, '\n… (continues when finished)')];
  const pages: string[] = [];
  let rest = body;
  while (rest.length > ONE_MESSAGE) {
    const page = truncate(rest, ONE_MESSAGE, '');
    pages.push(page);
    rest = rest.slice(page.length);
  }
  pages.push(rest);
  return pages;
}

export class TelegramAdapter implements Channel {
  readonly id = 'telegram';
  readonly appId: string;
  constructor(readonly api: TelegramApi, botId: string) {
    this.appId = 'telegram:' + botId;
  }

  messageId(chat: string, message: number): string {
    return this.appId + ':' + chat + ':' + message;
  }

  #address(id: string) {
    const parts = id.split(':');
    if (parts.length !== 4 || parts.slice(0, 2).join(':') !== this.appId ||
      !/^-?[1-9]\d*$/.test(parts[2] ?? '') || !positive(Number(parts[3]))) {
      throw new ChannelError(400, 'Invalid Telegram message address', false);
    }
    return { chat_id: parts[2]!, message_id: Number(parts[3]) };
  }

  async #send(target: SendTarget, text: string, keyboard?: object, preformatted = false): Promise<SendResult> {
    if (target.receiveIdType || !/^-?[1-9]\d*$/.test(target.chatId) ||
        (target.threadId && !positive(Number(target.threadId)))) {
      throw new ChannelError(400, 'Invalid Telegram destination', false);
    }
    const reply = target.replyTo ? this.#address(target.replyTo) : undefined;
    if (reply && reply.chat_id !== target.chatId) throw new ChannelError(400, 'Telegram reply crosses chats', false);
    // Entity offsets are UTF-16 units in the final masked and bounded text.
    const body = plain(text);
    const send = () => this.api.call('sendMessage', {
      chat_id: target.chatId, text: body, link_preview_options: { is_disabled: true },
      ...(preformatted && { entities: [{ type: 'pre', offset: 0, length: body.length }] }),
      ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
      ...(reply ? { reply_parameters: { message_id: reply.message_id, allow_sending_without_reply: false } } : {}),
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
    // Only a short, explicit flood-control rejection is safe to repeat here.
    // A network failure can mean the message was already delivered.
    const result = await send().catch(async (err: unknown) => {
      if (!(err instanceof ChannelError) || err.code !== 429 || !err.retryAfterMs || err.retryAfterMs > 3000) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, err.retryAfterMs));
      return send();
    });
    if (!record(result) || !positive(result.message_id)) throw new ChannelError(502, 'Invalid Telegram message receipt', false);
    return { messageId: this.messageId(target.chatId, result.message_id), deduped: false,
      ...(target.threadId ? { threadId: target.threadId } : {}) };
  }

  async #edit(id: string, text: string): Promise<void> {
    await this.api.call('editMessageText', {
      ...this.#address(id), text: plain(text), link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [] },
    });
  }

  async sendText(target: SendTarget, text: string, _uuid: string, _buttons?: readonly CardButton[], opts?: SendTextOptions): Promise<SendResult> {
    return { ...await this.#send(target, text, undefined, opts?.preformatted), card: false };
  }

  async openCard(target: SendTarget, parts: CardParts, _uuid: string): Promise<CardSession> {
    let last = display(parts)[0]!;
    const { messageId } = await this.#send(target, last);
    const createdAt = Date.now();
    let lastWrite = createdAt;
    let closed = false;
    let delivered = 1;
    const pace = async () => {
      const wait = lastWrite + (target.chatId.startsWith('-') ? 3100 : 1050) - Date.now();
      if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
    };
    const write = async (next: CardParts, final: boolean) => {
      if (closed) return;
      const pages = display(next, final);
      const text = pages[0]!;
      if (text !== last) {
        await pace();
        await this.#edit(messageId, text);
        lastWrite = Date.now();
        last = text;
      }
      while (delivered < pages.length) {
        await pace();
        await this.#send(target, pages[delivered]!);
        lastWrite = Date.now();
        delivered++;
      }
      if (final) closed = true;
    };
    return { messageId, createdAt, set: (p) => write(p, false), finish: (p) => write(p, true) };
  }

  async sendApprovalCard(target: SendTarget, spec: ApprovalCardSpec, _uuid: string): Promise<SendResult> {
    const text = 'Approval requested\n' + forPlainText(spec.action);
    if (text.length > ONE_MESSAGE || !spec.options.length || spec.options.length > 100) {
      throw new ChannelError(400, 'Approval cannot be shown in full on Telegram', false);
    }
    const inline_keyboard = spec.options.map((o, index) => [{
      text: forPlainText(o.name), callback_data: [spec.approvalId, index, spec.nonce].join('.'),
    }]);
    if (inline_keyboard.some(([button]) => !button?.text || Buffer.byteLength(button.callback_data) > 64)) {
      throw new ChannelError(400, 'Invalid Telegram approval option', false);
    }
    return this.#send(target, text, { inline_keyboard });
  }

  async updateApprovalCard(messageId: string, view: ApprovalOutcomeView): Promise<void> {
    await this.#edit(messageId, view.choice + ' by ' + view.answeredBy + '\n' + view.action);
  }

  // Telegram has no Lark people cards or union IDs. Chat progress uses edits.
  async sendCard(): Promise<SendResult> { throw new ChannelError(400, 'Unsupported Telegram board card', false); }
  async updateCard(): Promise<void> { throw new ChannelError(400, 'Unsupported Telegram board card', false); }
  async chatMembers(): Promise<ChatMembers> { return { unionIds: new Set(), complete: false }; }
  async react(): Promise<void> {}
  async unreact(): Promise<void> {}
}
