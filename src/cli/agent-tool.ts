import { createInterface } from 'node:readline';
import { inAgentRun, inKanbanAgent } from './gate.js';
import { CHAT_CHANNEL } from '../kanban/gates.js';
import { runMt } from './mt.js';
import { DEFAULT_MAX_REQUEST_BYTES } from '../kanban/socket.js';

// Local stdio MCP only. No shell, arbitrary CLI groups, hooks or operator
// fallback. The exact same agent routing and gateway checks apply as for mt.
const tool = {
  name: 'mt_agent',
  description: 'Run an authorized mt kanban or mt cron command. Supply words after mt and optionally the JSON object for stdin.' +
    (process.env[CHAT_CHANNEL] !== 'telegram' ? '' : process.env.MT_CRON_TOKEN
      ? ' Use ["cron","list"], ["cron","status"] or ["cron","show","c_ID"] for gateway jobs. Only with a current gateway dispatch hint, use cron add, run, pause or resume with --turn.'
      : ' Cron is unavailable in this chat, including lookups by ID.'),
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['argv'],
    properties: {
      argv: { type: 'array', items: { type: 'string' }, minItems: 2 },
      input: { type: 'object', additionalProperties: true },
    },
  },
};

function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function answer(text: string, isError = false) {
  return { content: [{ type: 'text', text }], isError };
}

async function call(args: unknown) {
  const env = process.env;
  const argv = object(args) ? args['argv'] : undefined;
  const input = object(args) ? args['input'] : undefined;
  if (env[CHAT_CHANNEL] === 'telegram' && Array.isArray(argv) && argv[0] === 'cron' && !env.MT_CRON_TOKEN) {
    return answer('Cron access is disabled in this chat, including lookups by ID.', true);
  }
  if (!Array.isArray(argv) || argv.length < 2 || !argv.every((word) => typeof word === 'string') ||
      (input !== undefined && !object(input)) || !env['MT_KANBAN_SOCKET'] ||
      !((argv[0] === 'kanban' && argv[1] !== 'hook' && inKanbanAgent(env)) ||
        (argv[0] === 'cron' && inAgentRun(env)))) {
    return answer('Only scoped mt kanban and mt cron agent commands are available.', true);
  }
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const bytes = Buffer.from(JSON.stringify(input ?? {}));
  const status = await runMt(argv, {
    env, out: write, err: write, stdin: async (limit) => bytes.length <= limit ? bytes : undefined,
  });
  return answer(lines.join('\n'), status !== 0);
}

async function request(line: string) {
  const msg: unknown = JSON.parse(line);
  if (!object(msg) || msg['jsonrpc'] !== '2.0' || !('id' in msg)) return;
  const id = msg['id'];
  if (typeof id !== 'string' && typeof id !== 'number') return;
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const params = msg['params'];
  switch (msg['method']) {
    case 'initialize':
      return reply({
        protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'manus_team', version: '1.0.0' },
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: [tool] });
    case 'tools/call':
      if (object(params) && params['name'] === tool.name && Buffer.byteLength(line) <= DEFAULT_MAX_REQUEST_BYTES + 4096) {
        return reply(await call(params['arguments']));
      }
      return reply(answer('Unknown tool or request too large.', true));
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  try {
    const response = await request(line);
    if (response) console.log(JSON.stringify(response));
  } catch {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Invalid request' } }));
  }
}
