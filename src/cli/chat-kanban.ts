import { CHAT_DISPATCH } from '../kanban/chat-dispatch.js';
import { CHAT_READS } from '../kanban/chat-read-api.js';
import { DEFAULT_MAX_REQUEST_BYTES } from '../kanban/socket.js';
import { ask } from './kanban.js';
import type { MtIo } from './mt.js';
import { jsonLine } from './operator.js';

/** Chat results are JSON. Writes require an explicit turn reference and a
 * distinct envelope. Neither route opens the operator's database. */
export async function chatKanban(group: string, rest: readonly string[], io: MtIo): Promise<number | undefined> {
  const token = io.env['MT_KANBAN_CHAT_TOKEN'];
  const verb = group === 'stats' ? group : `${group} ${rest[0]}`;
  const args = group === 'stats' ? rest : rest.slice(1);
  const read = CHAT_READS.some((v) => v === verb);
  const dispatch = CHAT_DISPATCH.some((v) => v === verb) && args.some((s) => s === '--turn' || s.startsWith('--turn='));
  if (token === undefined || (!read && !dispatch)) return undefined;
  const fail = (code: string, message: string) => {
    io.out(jsonLine({ ok: false, code, message }));
    return 1;
  };
  const socket = io.env['MT_KANBAN_SOCKET'];
  const line = JSON.stringify({ [dispatch ? 'chat_dispatch' : 'chat_read']: verb, token, args });
  if (Buffer.byteLength(line) > DEFAULT_MAX_REQUEST_BYTES) return fail('too_large', 'The chat request is too large.');
  if (socket && token) {
    try {
      const answer: unknown = JSON.parse(await ask(socket, line + '\n', 30_000));
      if (answer && typeof answer === 'object' && 'ok' in answer && typeof answer.ok === 'boolean') {
        io.out(jsonLine(answer));
        return answer.ok ? 0 : 1;
      }
    } catch {
      // A failed request never falls back to opening a database as the operator.
    }
  }
  return fail('unreachable', dispatch ? 'No dispatch receipt. Check the board before retrying with the same key.' :
    'The gateway could not answer the chat board query.');
}
