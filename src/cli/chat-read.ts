import { CHAT_READS } from '../kanban/chat-read-api.js';
import { DEFAULT_MAX_REQUEST_BYTES } from '../kanban/socket.js';
import { ask } from './kanban.js';
import type { MtIo } from './mt.js';
import { jsonLine } from './operator.js';

/** Only recognized chat queries are sent. The gateway parses the arguments
 * and defaults to the turn's current board. Chat results are always JSON. */
export async function chatRead(group: string, rest: readonly string[], io: MtIo): Promise<number | undefined> {
  const token = io.env['MT_KANBAN_CHAT_TOKEN'];
  const [sub, ...args] = rest;
  const verb = CHAT_READS.find((v) => v === `${group} ${sub}`);
  if (token === undefined || verb === undefined) return undefined;
  const fail = (code: string, message: string) => {
    io.out(jsonLine({ ok: false, code, message }));
    return 1;
  };
  const socket = io.env['MT_KANBAN_SOCKET'];
  const line = JSON.stringify({ chat_read: verb, token, args });
  if (Buffer.byteLength(line) > DEFAULT_MAX_REQUEST_BYTES) return fail('too_large', 'The chat query is too large.');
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
  return fail('unreachable', 'The gateway could not answer the chat board query.');
}
