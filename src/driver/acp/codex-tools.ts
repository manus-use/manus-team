import { CHAT_CHANNEL } from '../../kanban/gates.js';
import { redactKnownSecrets } from '../../secrets.js';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KEYS = [
  'MT_KANBAN_SOCKET', 'MT_KANBAN_RUN', 'MT_KANBAN_TOKEN',
  'MT_KANBAN_CHAT_TOKEN', 'MT_WAKE_TOKEN', 'MT_CRON_TOKEN', 'MT_CRON_FIRE', CHAT_CHANNEL,
];

/** A sandboxed shell may not connect to the local gateway socket. Give a
 * fixed stdio tool the same grants by name, never values in argv or config. */
export function codexTools(env: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!env?.['MT_KANBAN_SOCKET'] || !KEYS.some((k) => k.endsWith('_TOKEN') && env[k])) return undefined;
  const dev = import.meta.url.endsWith('.ts');
  const script = new URL(dev ? '../../cli/agent-tool.ts' : '../../cli/agent-tool.js', import.meta.url);
  return JSON.stringify({
    mcp_servers: {
      manus_team: {
        command: process.execPath,
        args: [...(dev ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : []), fileURLToPath(script)],
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        env_vars: KEYS.filter((key) => env[key]),
        tool_timeout_sec: 930, // A worker report can wait 15 minutes for gates.
      },
    },
  });
}

export const TOOL_INSTRUCTIONS = 'For mt kanban and mt cron commands use the manus_team MCP tool mt_agent. ' +
  'Pass argv as separate words after mt, e.g. ["kanban","show"], and any stdin JSON as the input object. ' +
  'The same permissions apply. Never ask for sandbox exceptions to access the gateway socket.';

/** The adapter's MCP permission request contains only a call id. Keep the
 * matching operation and target for the approval card, excluding free text,
 * turn references, inputs and credentials. */
export function codexAction(title: string, raw: unknown): string {
  if (raw && typeof raw === 'object' && 'server' in raw && raw.server === 'manus_team' &&
      'tool' in raw && raw.tool === 'mt_agent' && 'arguments' in raw) {
    const args = raw.arguments;
    if (args && typeof args === 'object' && 'argv' in args && Array.isArray(args.argv)) {
      const argv: unknown[] = args.argv;
      const words = argv.slice(0, argv[1] === 'workflow' || argv[1] === 'task' || argv[1] === 'board' ? 3 : 2);
      const target = argv[3];
      if ((argv[1] === 'workflow' || argv[1] === 'task') && argv[2] !== 'new' &&
          typeof target === 'string' && !target.startsWith('-')) words.push(target);
      const flag = argv.findIndex((word) => typeof word === 'string' && (word === '--board' || word.startsWith('--board=')));
      const board = argv[flag];
      if (typeof board === 'string') words.push('--board', board === '--board' ? argv[flag + 1] : board.slice(8));
      if (words.every((s) => typeof s === 'string' && /^[a-zA-Z0-9_.-]+$/.test(s))) {
        return redactKnownSecrets('mt ' + words.join(' ')).slice(0, 200);
      }
    }
  }
  return redactKnownSecrets(title).slice(0, 500);
}
