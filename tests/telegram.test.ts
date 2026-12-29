import { afterEach, describe, expect, it, vi } from 'vitest';
import { TelegramAdapter, TelegramApi } from '../src/channel/telegram/adapter.js';
import { telegramAuthorizer, telegramMessage } from '../src/channel/telegram/inbound.js';
import { loadConfig } from '../src/config.js';
import { buildEnv } from '../src/driver/env.js';
import { clearSecrets, addSecrets } from '../src/secrets.js';

const token = '123:localTokenForTestingOnly_123';
const owner = 4000000001;
const group = -1001234567890;
const user = { id: owner, is_bot: false };
const bot = { id: 123, is_bot: true };
const base = { enabled: true, owner };
function config(telegram: object, env: Record<string, string> = { MT_TELEGRAM_BOT_TOKEN: token }) {
  return loadConfig(env, () => JSON.stringify({
    workspace: '/tmp/work', agent: { command: 'test' }, lark: { enabled: false }, telegram,
  }));
}
const adapter = new TelegramAdapter(new TelegramApi(token), '123');
function parse(text: string, extra: object = {}) {
  return telegramMessage(adapter, 'TeamBot', {
    chat: { id: group, type: 'supergroup' }, message_id: 17, text, from: user, ...extra,
  });
}

afterEach(() => { vi.useRealTimers(); clearSecrets(); });

describe('Telegram setup', () => {
  it('defaults to owner-only DMs, without board access, Lark or agent credentials', () => {
    const c = config(base);
    expect(c.telegram).toMatchObject({ owner: String(owner), talk: [String(owner)], operate: [String(owner)],
      directMessages: true, groups: [], kanban: 'off', cron: 'off', botId: '123' });
    expect(c.lark.enabled).toBe(false);
    expect(buildEnv({ MT_TELEGRAM_BOT_TOKEN: token }, c.agent!.env)).not.toHaveProperty('MT_TELEGRAM_BOT_TOKEN');
    const auth = telegramAuthorizer(c.telegram!);
    expect(auth.admits(parse('@TeamBot test')!).ok).toBe(false);
    expect(auth.canOperate({ openId: String(owner), unionId: null, displayName: null })).toBe(false);
  });

  it.each([
    { owner: '@somebody' }, { owner: '9007199254740992' }, { groups: [owner] }, { talk: ['-10'] },
    { cron: 'write' }, { cron: 'owner-read' }, { cron: 'read' }, { cron: { permission: 'write' } },
    { cron: { permission: 'dispatch', access: 'group' } }, { cron: { permission: 'read' }, directMessages: false, groups: [group] },
    { operate: [12] }, { kanban: 'dispatch' }, { directMessages: false }, { token }, { enabled: false },
  ])('rejects invalid channel settings %#', (change) => {
    expect(() => config({ ...base, ...change })).toThrow();
  });

  it('does not disclose invalid tokens or accept a missing secret or identity', () => {
    expect(() => config(base, {})).toThrow(/MT_TELEGRAM_BOT_TOKEN/);
    const invalid = () => config(base, { MT_TELEGRAM_BOT_TOKEN: 'do-not-print-this' });
    expect(invalid).toThrow(/MT_TELEGRAM_BOT_TOKEN/);
    expect(invalid).not.toThrow(/do-not-print-this/);
    expect(() => config({ enabled: true })).toThrow(/owner/);
  });
});

describe('Telegram message scope', () => {
  it('keeps real topic IDs, strips only the bot address and namespaces message and sender IDs', () => {
    const msg = parse('/status@TEAMBOT', { is_topic_message: true, message_thread_id: 30 })!;
    expect(msg).toMatchObject({
      appId: 'telegram:123', messageId: 'telegram:123:-1001234567890:17', threadId: '30', text: '/status',
      sender: { openId: 'telegram:' + owner, unionId: null },
    });
    expect(parse('@TeamBot, /roles')?.text).toBe('/roles');
    expect(parse('follow up', { reply_to_message: { from: bot }, message_thread_id: 19 })?.threadId).toBe('');
    expect(telegramAuthorizer(config({ ...base, groups: [group] }).telegram!).admits(msg).ok).toBe(true);
  });

  it.each([
    { text: 'hello' }, { text: '/stop@OtherBot' }, { text: 'hello @TeamBot' }, { text: '@TeamBotFake hello' },
    { from: bot }, { from: null }, { from: { id: 1.5, is_bot: false } }, { sender_chat: {} },
    { forward_origin: {} }, { is_topic_message: true }, { chat: { type: 'channel', id: -77 } },
    { chat: { type: 'private', id: 101 } }, { business_connection_id: 'b' }, { via_bot: bot },
  ])('ignores unaddressed or unsupported updates %#', (extra) => {
    expect(parse('@TeamBot run', extra)).toBeUndefined();
  });
});

describe('Telegram Bot API', () => {
  it('keeps bot credentials out of transport errors and disallows redirects', async () => {
    const request = vi.fn(async (url: string) => { throw new Error('network failure at ' + url); });
    const api = new TelegramApi(token, request as unknown as typeof fetch);
    await expect(api.call('getMe', {})).rejects.toThrow(/^Telegram getMe unavailable \(code 503\)$/);
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/getMe$/), expect.objectContaining({ redirect: 'error' }));
  });

  it('maps throttling and deleted cards and treats identical edits as success', async () => {
    const reply = (code: number, description: string) => new TelegramApi(token, async () => Response.json({
      ok: false, description, error_code: code, parameters: { retry_after: 3 },
    }, { status: code }));
    await expect(reply(429, token).call('getUpdates', {})).rejects.toMatchObject({ retryAfterMs: 3000, retryable: true });
    await expect(reply(400, 'Bad Request: message is not modified').call('editMessageText', {})).resolves.toBe(true);
    await expect(reply(400, 'message to edit not found').call('editMessageText', {})).rejects.toMatchObject({ code: 230011 });
  });

  it('retries one explicit short throttle and never repeats an ambiguous command send', async () => {
    vi.useFakeTimers();
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 3 } }))
      .mockRejectedValueOnce(new Error('timed out'));
    const out = new TelegramAdapter(new TelegramApi(token, request), '123');
    const target = { chatId: '7', threadId: '' };
    const result = out.sendText(target, 'hello', 'one');
    await vi.advanceTimersByTimeAsync(999);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ messageId: 'telegram:123:7:3' });
    await expect(out.sendText(target, 'next', 'two')).rejects.toThrow(/unavailable/);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('masks before splitting a long final answer and preserves its topic on all sends', async () => {
    vi.useFakeTimers();
    addSecrets([token]);
    const calls: Array<{ text: string; chat_id: string; message_thread_id: number }> = [];
    const api = new TelegramApi(token, async (_url, opts) => {
      calls.push(JSON.parse(String(opts?.body)));
      return Response.json({ ok: true, result: { message_id: calls.length } });
    });
    const out = new TelegramAdapter(api, '123');
    const part = (answer: string) => ({ tools: '', status: '', answer });
    const card = await out.openCard({ chatId: String(group), threadId: '17' }, part('starting'), 'one');
    const body = part('x'.repeat(3999) + '😊' + token + ' after');
    const done = card.finish(body);
    await vi.runAllTimersAsync();
    await done;
    await card.finish(body);
    await card.set(part('late'));
    expect(calls).toHaveLength(3);
    expect(calls[1]?.text).toHaveLength(3999);
    expect(calls[2]?.text).toContain('😊');
    expect(calls[2]?.message_thread_id).toBe(17);
    expect(JSON.stringify(calls)).not.toContain(token);
    expect(JSON.stringify(calls)).not.toContain('parse_mode');
  });

  it('refuses a reply outside its original chat without posting elsewhere', async () => {
    const send = vi.fn();
    const out = new TelegramAdapter(new TelegramApi(token, send), '123');
    await expect(out.sendText({ chatId: '7', threadId: '', replyTo: 'telegram:123:88:1' }, 'message', 'id'))
      .rejects.toThrow(/crosses chats/);
    expect(send).not.toHaveBeenCalled();
  });
});
