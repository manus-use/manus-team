import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Channel } from '../src/channel/types.js';
import { SessionRegistry } from '../src/core/registry.js';
import { NamedWorkspaces } from '../src/core/workspace.js';
import { runsOf } from '../src/db/kanban-read.js';
import { createCliDriver } from '../src/driver/cli/driver.js';
import type { Driver } from '../src/driver/types.js';
import { Dispatcher } from '../src/kanban/dispatcher.js';
import { KanbanService } from '../src/kanban/service.js';
import { writeMtShim } from '../src/kanban/shim.js';
import { KanbanSink } from '../src/kanban/sink.js';
import { listenWorker, workerSocketPath, type WorkerServer } from '../src/kanban/socket.js';
import { WorkerApi } from '../src/kanban/worker.js';
import { clearSecrets } from '../src/secrets.js';
import { testDb, type TestDb } from './helpers/db.js';
import { role } from './helpers/dispatch.js';
import { ALICE, VIA } from './helpers/kanban.js';

/**
 * Same-turn nudges end to end (hook nudges spec §5): a rendered bytesec
 * package's hooks, run by the fake CLI agent as bytesec runs them, through the
 * real `mt` relay, socket, worker API and dispatcher.
 */

const AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));

interface Stack {
  t: TestDb;
  service: KanbanService;
  dispatcher: Dispatcher;
  server: WorkerServer;
  registry: SessionRegistry;
  dir: string;
  notes: string[];
  invocations(): Array<{ prompt: string; apm: string | null }>;
  /** Each Stop the agent asked, and the message its hook gave, or null. */
  stops(): Array<{ attempt: number; inject: string | null }>;
}

let stack: Stack | undefined;

beforeEach(() => clearSecrets());
afterEach(async () => {
  clearSecrets();
  if (stack === undefined) return;
  await stack.registry.closeAll();
  await stack.dispatcher.idle(5_000);
  await stack.server.close();
  stack.t.close();
  rmSync(stack.dir, { recursive: true, force: true });
  stack = undefined;
});

function lines<T>(path: string): T[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as T);
}

/** `hooksUnreachable`: the agent's hooks are given a socket nobody listens on, in the test's own directory, in place of the run's. */
async function build(opts: { hooksUnreachable?: boolean } = {}): Promise<Stack> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mt-hook-e2e-')));
  // Nothing left behind when setting up throws: the directory removed, the database closed.
  let t: TestDb | undefined;
  try {
    const home = join(dir, 'home');
    const workspace = join(dir, 'repo');
    const roleDir = join(dir, 'roles', 'implementer');
    mkdirSync(home);
    mkdirSync(workspace);
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, 'role.md'), 'You change code in this repository.\n');
    const log = join(dir, 'invocations.log');
    t = testDb();
    // A bytesec role with a role.md: rendered as its own package, hooks and all.
    const roles = new Map([['implementer', role('implementer', { dir: roleDir, roleMdPath: join(roleDir, 'role.md') })]]);
    const service = new KanbanService({ db: t.db, roles, workspaces: new Set(['default']) });
    const drivers = new Map<string, Driver>([
      [
        'implementer',
        createCliDriver({
          command: process.execPath,
          args: [AGENT],
          env: { FAKE_CLI_MODE: 'hooked', FAKE_CLI_LOG: log, ...(opts.hooksUnreachable === true ? { FAKE_CLI_HOOK_SOCKET: join(dir, 'nowhere.sock') } : {}) },
        }),
      ],
    ]);
    let dispatcher: Dispatcher | undefined;
    const registry = new SessionRegistry({
      db: t.db,
      drivers,
      channels: new Map<string, Channel>([['kanban', new KanbanSink()]]),
      envFor: (sessionId) => dispatcher?.envFor(sessionId),
      argsFor: (sessionId) => dispatcher?.argsFor(sessionId),
      pinned: (sessionId) => dispatcher?.pinned(sessionId) ?? false,
      workspaces: new NamedWorkspaces(new Map([['default', workspace]])),
      appId: 'cli_app',
      maxLive: 4,
    });
    const socket = workerSocketPath(home);
    const notes: string[] = [];
    dispatcher = new Dispatcher({
      db: t.db,
      service,
      sessions: registry,
      roles,
      appId: 'cli_app',
      settings: { maxRunning: 2, defaultMaxRuntimeS: 600, strandedAfterS: 1800, sweepIntervalS: 60, nudgeLimit: 2 },
      note: (line) => notes.push(line),
      renderRoot: join(home, 'rendered'),
      worker: { socket, mtDir: writeMtShim(home), path: process.env['PATH'] },
    });
    const d = dispatcher;
    const api = new WorkerApi({ db: t.db, service, changed: () => d.pass(), stopHook: (r, a) => d.hookStop(r, a) });
    const server = await listenWorker(socket, (request, signal) => api.handle(request, { signal }));
    stack = {
      t,
      service,
      dispatcher,
      server,
      registry,
      dir,
      notes,
      invocations: () => lines(log),
      stops: () => lines(join(dir, 'stops.log')),
    };
    return stack;
  } catch (err) {
    t?.close();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function create(s: Stack): string {
  const r = s.service.create({ title: 'Write the parser', assignee: 'implementer', createdBy: ALICE, createdVia: VIA });
  if (!r.ok) throw new Error(r.message);
  return r.task.taskId;
}

describe('same-turn nudges, end to end', () => {
  it('reminds a run that ends without reporting in its turn: it reports, and completes in one turn, one reminder counted', async () => {
    const s = await build();
    const taskId = create(s);
    s.dispatcher.pass();
    await s.dispatcher.idle();

    const [run] = runsOf(s.t.db, taskId);
    expect(run).toMatchObject({ outcome: 'completed', summary: 'reported when reminded', submissions: 1 });
    const invocations = s.invocations();
    expect(invocations).toHaveLength(1);
    // The run's own package, with its hooks.
    const apm = invocations[0]?.apm ?? '';
    expect(JSON.parse(readFileSync(join(apm, 'hooks.json'), 'utf8'))).toMatchObject({
      hooks: [{ event: 'Stop', matcher: '^implementer$' }, { event: 'PreToolUse', matcher: '^TodoWrite$' }],
    });
    const [first, second] = s.stops();
    expect(first?.attempt).toBe(1);
    expect(first?.inject).toContain('You are about to end your turn without reporting, so your run is not over (reminder 1 of 2).');
    expect(second).toEqual({ attempt: 1, inject: null });
    expect(s.notes).toContain(`kanban: run ${run?.runId} was about to end its turn without reporting; reminder 1 of 2 in the turn`);
    expect(s.notes.filter((n) => n.includes('nudge'))).toEqual([]);
    // Its todo list, as the second TodoWrite left it.
    expect(run?.todos).toEqual([
      { content: 'Read the task', status: 'completed' },
      { content: 'Report on it', status: 'in_progress' },
    ]);
  });

  it('with the hooks unable to reach the gateway, fails open, and the nudge turn comes as before', async () => {
    const s = await build({ hooksUnreachable: true });
    const taskId = create(s);
    s.dispatcher.pass();
    await s.dispatcher.idle();

    const [run] = runsOf(s.t.db, taskId);
    expect(run).toMatchObject({ outcome: 'completed', summary: 'reported when nudged', submissions: 2 });
    const invocations = s.invocations();
    expect(invocations).toHaveLength(2);
    expect(invocations[1]?.prompt).toContain('You ended your turn without reporting, so your run is not over (reminder 1 of 2).');
    expect(s.stops().map((x) => x.inject)).toEqual([null, null]);
    expect(s.notes).toContain(`kanban: run ${run?.runId} ended its turn without reporting; nudge 1 of 2`);
    expect(s.notes.some((n) => n.includes('in the turn'))).toBe(false);
    expect(run?.todos).toBeNull();
  });
});
