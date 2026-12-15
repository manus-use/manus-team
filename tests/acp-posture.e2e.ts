import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpDriver, type AcpDriverConfig } from '../src/driver/acp/driver.js';
import { buildDriver } from '../src/driver/build.js';
import type { AgentRuntime, Driver, StartOptions, StartResult } from '../src/driver/types.js';
import { MASK, addSecrets, clearSecrets } from '../src/secrets.js';

/**
 * An ACP agent's approval posture, against the fake agent (the ACP supervision
 * spec §3, §7): the mode each session's agent reports checked against the
 * role's declaration at every start, before any prompt.
 */

const AGENT = fileURLToPath(new URL('./fakes/agent.mjs', import.meta.url));
const BYPASS = 'bypass_permissions';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  clearSecrets();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Agent {
  driver: Driver;
  cwd: string;
  /** What the fake agent logged, in order, `initialize` left out. */
  log(): Array<Record<string, unknown>>;
  /** The methods it logged, in order, `initialize` left out. */
  methods(): unknown[];
}

/** A driver on the fake agent, with its own directory and log. */
function agent(env: Record<string, string>, config: Partial<AcpDriverConfig> = {}): Agent {
  const cwd = mkdtempSync(join(tmpdir(), 'mt-acp-posture-'));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  const logPath = join(cwd, 'agent.log');
  const driver = createAcpDriver({ command: process.execPath, args: [AGENT], env: { FAKE_AGENT_LOG: logPath, ...env }, ...config });
  const log = (): Array<Record<string, unknown>> => {
    let raw = '';
    try {
      raw = readFileSync(logPath, 'utf8');
    } catch {
      return [];
    }
    return raw
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((e) => e['method'] !== 'initialize');
  };
  return { driver, cwd, log, methods: () => log().map((e) => e['method']) };
}

/** Start a session, closed when the test ends. */
async function started(a: Agent, opts: Omit<StartOptions, 'cwd'> = {}): Promise<{ runtime: AgentRuntime; result: StartResult }> {
  const s = await a.driver.start({ cwd: a.cwd, ...opts });
  cleanups.push(() => s.runtime.close());
  return s;
}

const REPLAY = [{ text: 'old work', paths: [] }];

describe('ACP posture: a new session', () => {
  it('starts a supervised role whose agent reports no mode, or one that asks, and gives the mode', async () => {
    expect((await started(agent({ FAKE_AGENT_MODE: 'basic' }))).result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'fresh' });
    expect((await started(agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' }))).result).toEqual({
      providerSessionId: 'sess_fake_1',
      mode: 'fresh',
      agentMode: 'default',
    });
  });

  it('refuses a supervised role whose agent runs without approvals, closing the session and sending no prompt, replay given', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior', replay: REPLAY })).rejects.toThrow(
      'ACP session failed to start: approval posture mismatch: the agent runs without approvals (mode "bypass_permissions"); ' +
        "set agent.unsupervised: true to accept that, or turn its approvals on in the agent's own configuration",
    );
    expect(a.log()).toEqual([
      { method: 'session/new', cwd: a.cwd },
      { method: 'session/close', sessionId: 'sess_fake_1' },
    ]);
  });

  it('starts an unsupervised role whose agent runs without approvals', async () => {
    const s = await started(agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true }));
    expect(s.result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'fresh', agentMode: BYPASS });
  });

  it('refuses an unsupervised role whose agent asks, or reports no mode', async () => {
    const asks = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' }, { unsupervised: true });
    await expect(asks.driver.start({ cwd: asks.cwd })).rejects.toThrow(
      'approval posture mismatch: agent.unsupervised is set, but the agent asks for approvals (mode "default"); ' +
        'give the agent its no-approval setting (one of bypass_permissions, bypassPermissions), or remove agent.unsupervised',
    );
    expect(asks.methods()).toEqual(['session/new', 'session/close']);
    const silent = agent({ FAKE_AGENT_MODE: 'basic' }, { unsupervised: true });
    await expect(silent.driver.start({ cwd: silent.cwd })).rejects.toThrow(
      'approval posture mismatch: agent.unsupervised is set, but the agent reports no mode, so the gateway cannot confirm ' +
        'it runs without approvals; remove agent.unsupervised',
    );
  });

  it('checks the fresh session a refused resume falls back to', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'refuse-resume', FAKE_AGENT_REPORTED_MODE: BYPASS });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'ses_gone', replay: REPLAY })).rejects.toThrow(
      /approval posture mismatch: the agent runs without approvals/,
    );
    expect(a.methods()).toEqual(['session/resume', 'session/load', 'session/new', 'session/close']);
  });

  it("masks the agent's stderr on a failed start", async () => {
    addSecrets(['sk-live-1234567890']);
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS, FAKE_AGENT_STDERR: 'key sk-live-1234567890 loaded' });
    const err = await a.driver.start({ cwd: a.cwd }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain(`agent stderr:\nkey ${MASK} loaded`);
    expect(err?.message).not.toContain('sk-live');
    // An agent that dies during replay: the slice of its stderr in the inner message is masked too.
    const died = agent({ FAKE_AGENT_MODE: 'crash', FAKE_AGENT_STDERR: 'key sk-live-1234567890 loaded' });
    const crash = await died.driver.start({ cwd: died.cwd, replay: REPLAY }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(crash?.message).toContain(`agent process exited (code 7) mid-turn: key ${MASK} loaded`);
    expect(crash?.message).not.toContain('sk-live');
  });

  it("is given the role's declaration by buildDriver", async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mt-acp-posture-'));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    const driver = buildDriver({
      driver: 'acp',
      command: process.execPath,
      args: [AGENT],
      env: { FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' },
      unsupervised: true,
      passEnv: [],
      readOnlyTools: [],
      maskExempt: [],
    });
    await expect(driver.start({ cwd })).rejects.toThrow(/agent\.unsupervised is set, but the agent asks for approvals/);
  });
});
