import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexMode } from '../src/config.js';
import { createAcpDriver } from '../src/driver/acp/driver.js';
import type { AgentRuntime, DriverEvent, StartOptions } from '../src/driver/types.js';

let dir: string;
let log: string;
let command: string;
const runtimes: AgentRuntime[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'mt-test-codex-')));
  log = join(dir, 'acp.log');
  command = join(dir, 'codex-acp');
  writeFileSync(command, readFileSync(new URL('./fakes/agent.mjs', import.meta.url)), { mode: 0o700 });
});
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()?.close();
  rmSync(dir, { recursive: true, force: true });
});

function events() {
  return readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

function snapshot(key = 'a') {
  return {
    systemPrompt: 'Role instructions.',
    skills: ['parser'],
    codexSkills: {
      root: join(dir, 'rendered'), key: key.repeat(64),
      files: [{ path: '.agents/skills/parser/SKILL.md', bytes: Buffer.from('snapshot') }],
    },
  };
}

async function start(env: Record<string, string> = {}, opts: Omit<StartOptions, 'cwd'> = {}, mode: CodexMode = 'read-only') {
  const driver = createAcpDriver({
    command, args: [], codexMode: mode, unsupervised: mode === 'agent-full-access',
    env: { FAKE_CODEX: 'yes', FAKE_AGENT_LOG: log, FAKE_AGENT_REPORTED_MODE: mode, ...env },
  });
  const s = await driver.start({ cwd: dir, ...opts });
  runtimes.push(s.runtime);
  return s;
}

async function turn(runtime: AgentRuntime) {
  const seen: DriverEvent[] = [];
  for await (const event of runtime.prompt({ text: 'review', paths: [] })) {
    seen.push(event);
    if (event.kind === 'permission-request') event.resolve({ kind: 'selected', optionId: 'deny' });
  }
  return seen;
}

describe('Codex ACP transport', () => {
  it('sends the selected mode, streams progress and returns a human denial', async () => {
    const { runtime, result } = await start({ FAKE_AGENT_MODE: 'permission' }, {}, 'workspace-write');
    expect(result.agentMode).toBe('workspace-write');
    expect(events()[0]).toMatchObject({ initialMode: 'workspace-write' });
    const seen = await turn(runtime);
    expect(seen).toContainEqual(expect.objectContaining({ kind: 'permission-request' }));
    expect(seen).toContainEqual({ kind: 'message-chunk', text: 'picked:deny' });
    expect(seen.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
  });

  it.each(['none', 'agent', 'permission-profile:custom', 'agent-full-access', 'workspace-write'])(
    'refuses %s when read-only was required, before any replay or prompt', async (mode) => {
      await expect(start({ FAKE_AGENT_REPORTED_MODE: mode }, {
        session: snapshot(), replay: [{ text: 'previous', paths: [] }],
      })).rejects.toThrow(/approval posture mismatch/);
      expect(events().some((e) => e['method'] === 'session\/prompt')).toBe(false);
      expect(existsSync(join(dir, 'rendered', '.codex-sessions', 'a'.repeat(64)))).toBe(false);
    },
  );

  it('presents the requested operation for an id-only approval and excludes persistent grants', async () => {
    const { runtime } = await start({ FAKE_AGENT_MODE: 'permission', FAKE_CODEX_MCP: 'yes' }, {
      env: { MT_KANBAN_SOCKET: '/dummy', MT_KANBAN_CHAT_TOKEN: 'test-secret' },
    });
    const request = (await turn(runtime)).find((event) => event.kind === 'permission-request');
    expect(request?.action).toBe('mt kanban workflow start demo');
    expect(request?.options.map((o) => o.optionId)).toEqual(['allow', 'deny']);
    expect(JSON.stringify(events())).toContain('mt_agent');
    expect(JSON.stringify(events())).not.toContain('test-secret');
  });

  it('catches an unsafe mode update even before session/new answers', async () => {
    await expect(start({ FAKE_AGENT_MODE_UPDATE: 'start', FAKE_AGENT_UPDATE_TO: 'agent' }))
      .rejects.toThrow(/approval posture mismatch/);
  });

  it.each(['prompt', 'skills'])('fails before starting when the adapter lacks %s support', async (missing) => {
    await expect(start({ FAKE_CODEX_OMIT: missing }, { session: snapshot() })).rejects.toThrow(/adapter lacks/);
    expect(events().map((e) => e['method'])).toEqual(['initialize']);
  });

  it('refuses an unrelated executable and a non-Codex renderer', async () => {
    await expect(start({ FAKE_CODEX: 'no' })).rejects.toThrow(/Expected @agentclientprotocol/);
    await expect(start({}, { session: { skills: ['trae'] } })).rejects.toThrow(/renderer/);
  });

  it('checks full access explicitly and fails closed if the mode drifts mid-turn', async () => {
    const { runtime } = await start({ FAKE_AGENT_MODE_UPDATE: 'turn', FAKE_AGENT_UPDATE_TO: 'agent' }, {}, 'agent-full-access');
    expect((await turn(runtime)).at(-1)).toEqual({ kind: 'turn-ended', terminal: 'failed' });
    expect(runtime.closedReason).toBe('posture');
  });

  it('refuses automatic review even after starting in a supervised mode', async () => {
    const { runtime } = await start({ FAKE_AGENT_MODE_UPDATE: 'turn', FAKE_AGENT_UPDATE_TO: 'agent' });
    expect((await turn(runtime)).at(-1)).toEqual({ kind: 'turn-ended', terminal: 'failed' });
    expect(runtime.closed).toBe(true);
  });

  it.each(['none', 'agent-full-access'])('does not substitute the probe for the resumed session mode %s', async (mode) => {
    await expect(start({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_RESUMED_MODE: mode }, {
      providerSessionId: 'old',
    })).rejects.toThrow(/approval posture mismatch/);
    expect(events().some((e) => e['method'] === 'session/prompt')).toBe(false);
  });

  it.each(['resume', 'load'])('recreates the same isolated skill path on %s and sends no TRAE fields', async (mode) => {
    const session = snapshot();
    const first = await start({}, { session });
    const root = join(dir, 'rendered', '.codex-sessions', 'a'.repeat(64));
    const skill = join(root, '.agents/skills/parser/SKILL.md');
    expect(readFileSync(skill, 'utf8')).toBe('snapshot');
    writeFileSync(skill, 'changed');
    await first.runtime.close();
    expect(existsSync(root)).toBe(false);
    const resumed = await start({ FAKE_AGENT_MODE: mode, FAKE_AGENT_RESUMED_MODE: 'read-only' },
      { session: snapshot(), providerSessionId: first.result.providerSessionId });
    expect(resumed.result.mode).toBe('resumed');
    expect(readFileSync(skill, 'utf8')).toBe('snapshot');
    for (const entry of [events()[1], events().at(-1)]) {
      expect(entry).toMatchObject({
        additionalDirectories: [root],
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Role instructions.' }] },
      });
      expect(entry).not.toHaveProperty('_meta');
    }
  });

  it('separates concurrent scopes and refuses a second writer for the same scope', async () => {
    const [a, b] = await Promise.all([start({}, { session: snapshot('a') }), start({}, { session: snapshot('b') })]);
    const skill = (key: string) => join(dir, 'rendered', '.codex-sessions', key.repeat(64), '.agents/skills/parser/SKILL.md');
    writeFileSync(skill('a'), 'only A');
    await expect(start({}, { session: snapshot('a') })).rejects.toThrow(/already in use/);
    expect(readFileSync(skill('a'), 'utf8')).toBe('only A');
    expect(readFileSync(skill('b'), 'utf8')).toBe('snapshot');
    await a.runtime.close();
    expect(existsSync(skill('a'))).toBe(false);
    expect(b.runtime.closed).toBe(false);
  });

  it('starts fresh on a lost session without replaying previous instructions', async () => {
    const { result, runtime } = await start({ FAKE_AGENT_MODE: 'refuse-resume' }, {
      providerSessionId: 'lost', replay: [{ text: 'do not repeat', paths: [] }],
    });
    expect(result.mode).toBe('fresh');
    expect(result.detail).toContain('without replaying');
    const output = await turn(runtime);
    expect(output.map((e) => e.kind)).toContain('tool-call');
    expect(events().filter((e) => e['method'] === 'session/prompt').map((e) => e['text'])).toEqual(['review']);
  });

  it('cancels a turn on the same session', async () => {
    const { runtime } = await start({ FAKE_AGENT_MODE: 'hang' });
    const pending = turn(runtime);
    await vi.waitFor(() => expect(events().some((e) => e['method'] === 'session/prompt')).toBe(true));
    await runtime.cancel();
    expect((await pending).at(-1)).toEqual({ kind: 'turn-ended', terminal: 'cancelled' });
  });
});
