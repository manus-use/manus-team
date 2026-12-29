import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_REPLAY, UNCHECKED_RESUME, createAcpDriver, type AcpDriverConfig } from '../src/driver/acp/driver.js';
import { buildDriver } from '../src/driver/build.js';
import { midSessionRefusal } from '../src/driver/acp/posture.js';
import type { AgentRuntime, Driver, DriverEvent, StartOptions, StartResult } from '../src/driver/types.js';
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
        'give the agent its no-approval setting (one of bypass_permissions, bypassPermissions, agent-full-access), or remove agent.unsupervised',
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

describe('ACP posture: a resumed or loaded session', () => {
  const PROBE = (cwd: string) => [
    { method: 'session/new', cwd },
    { method: 'session/close', sessionId: 'sess_fake_1' },
  ];

  it('probes before a resume, a new session closed at once, and resumes when its mode passes', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default' });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', agentMode: 'default' });
    expect(a.log()).toEqual([...PROBE(a.cwd), { method: 'session/resume', sessionId: 'sess_prior' }]);
    const texts: string[] = [];
    for await (const event of s.runtime.prompt({ text: 'next', paths: [] })) if (event.kind === 'message-chunk') texts.push(event.text);
    expect(texts.join('')).toBe('hello world (next)');
  });

  it('probes before a load the same way', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'load', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', agentMode: BYPASS });
    expect(a.log()).toEqual([...PROBE(a.cwd), { method: 'session/load', sessionId: 'sess_prior' }]);
  });

  it("resumes or loads with the probe's mode when the agent answers with null", async () => {
    const resume = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_RESUME_NULL: 'yes' });
    const s = await started(resume, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', agentMode: 'default' });
    expect(resume.log()).toEqual([...PROBE(resume.cwd), { method: 'session/resume', sessionId: 'sess_prior' }]);
    const load = agent({ FAKE_AGENT_MODE: 'load', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_RESUME_NULL: 'yes' });
    expect((await started(load, { providerSessionId: 'sess_prior' })).result).toEqual({
      providerSessionId: 'sess_prior',
      mode: 'resumed',
      agentMode: 'default',
    });
  });

  it("refuses the resume when the probe's mode does not match, and sends no resume", async () => {
    const bypass = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: BYPASS });
    await expect(bypass.driver.start({ cwd: bypass.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      /approval posture mismatch: the agent runs without approvals \(mode "bypass_permissions"\)/,
    );
    expect(bypass.log()).toEqual(PROBE(bypass.cwd));
    const asks = agent({ FAKE_AGENT_MODE: 'load', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default' }, { unsupervised: true });
    await expect(asks.driver.start({ cwd: asks.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      /approval posture mismatch: agent\.unsupervised is set, but the agent asks for approvals \(mode "default"\)/,
    );
    expect(asks.log()).toEqual(PROBE(asks.cwd));
  });

  it('checks a mode the resume answers with too, and closes the resumed session it refuses', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_RESUMED_MODE: BYPASS });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      /approval posture mismatch: the agent runs without approvals \(mode "bypass_permissions"\)/,
    );
    expect(a.log()).toEqual([
      ...PROBE(a.cwd),
      { method: 'session/resume', sessionId: 'sess_prior' },
      { method: 'session/close', sessionId: 'sess_prior' },
    ]);
  });

  it('fails the start when the probe cannot be closed, and never falls through to a resume or a fresh session', async () => {
    const refused = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'refuse', FAKE_AGENT_REPORTED_MODE: 'default' });
    await expect(refused.driver.start({ cwd: refused.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      'ACP session failed to start: the posture probe could not be closed: session/close refused (-32603): cannot close',
    );
    expect(refused.log()).toEqual(PROBE(refused.cwd));
    const silent = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'silent', FAKE_AGENT_REPORTED_MODE: 'default' }, { probeCloseMs: 200 });
    await expect(silent.driver.start({ cwd: silent.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      "ACP session failed to start: the posture probe's session/close was not answered within 0.2 s",
    );
    expect(silent.log()).toEqual(PROBE(silent.cwd));
  });

  it("fails the start when the probe's process dies, and sends no resume", async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'die', FAKE_AGENT_REPORTED_MODE: 'default' });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      'ACP session failed to start: ACP connection closed',
    );
    expect(a.log()).toEqual(PROBE(a.cwd));
  });

  it("fails the start when the probe's session/new is refused, and sends no resume", async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_NEW: 'refuse' });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      /^ACP session failed to start: .*cannot make a session/,
    );
    expect(a.log()).toEqual([{ method: 'session/new', cwd: a.cwd }]);
  });

  it("fails the start when the process exits before the probe's session/new answers, and sends no resume", async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_NEW: 'die' });
    await expect(a.driver.start({ cwd: a.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      'ACP session failed to start: ACP connection closed',
    );
    expect(a.log()).toEqual([{ method: 'session/new', cwd: a.cwd }]);
  });

  it('resumes a supervised role unchecked when the agent offers no session/close, saying so, and refuses an unsupervised one', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_REPORTED_MODE: 'default' });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', detail: UNCHECKED_RESUME });
    expect(a.log()).toEqual([{ method: 'session/resume', sessionId: 'sess_prior' }]);
    const u = agent({ FAKE_AGENT_MODE: 'resume', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    await expect(u.driver.start({ cwd: u.cwd, providerSessionId: 'sess_prior' })).rejects.toThrow(
      'ACP session failed to start: approval posture mismatch: agent.unsupervised is set, but the agent cannot be checked ' +
        'before a resume (it does not offer session/close); remove agent.unsupervised',
    );
    expect(u.log()).toEqual([]);
  });
});

describe('ACP posture: no replay without approvals', () => {
  it('starts an unsupervised role fresh, with no replay and the reason, when it has no stored session', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { replay: REPLAY });
    expect(s.result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'fresh', detail: NO_REPLAY, agentMode: BYPASS });
    expect(a.methods()).toEqual(['session/new']);
  });

  it('does not replay when the agent can neither resume nor load', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { providerSessionId: 'sess_prior', replay: REPLAY });
    expect(s.result).toEqual({
      providerSessionId: 'sess_fake_1',
      mode: 'fresh',
      detail: `the agent offers neither session/resume nor session/load; ${NO_REPLAY}`,
      agentMode: BYPASS,
    });
    expect(a.methods()).toEqual(['session/new']);
  });

  it('does not replay into the fresh session a refused resume falls back to', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'refuse-resume', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: BYPASS }, { unsupervised: true });
    const s = await started(a, { providerSessionId: 'ses_gone', replay: REPLAY });
    expect(s.result).toMatchObject({ providerSessionId: 'sess_fake_1_2', mode: 'fresh', agentMode: BYPASS });
    expect(s.result.detail).toMatch(new RegExp(`^session/resume refused .*; session/load refused .*; ${NO_REPLAY}$`));
    expect(a.methods()).toEqual(['session/new', 'session/close', 'session/resume', 'session/load', 'session/new']);
  });

  it('still replays for a supervised role', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default' });
    const s = await started(a, { replay: REPLAY });
    expect(s.result).toEqual({ providerSessionId: 'sess_fake_1', mode: 'replayed', agentMode: 'default' });
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });
});

describe('ACP runtime: closed', () => {
  it('is open once started, closed once its process has exited, and closed once close() has begun', async () => {
    const crash = await started(agent({ FAKE_AGENT_MODE: 'crash' }));
    expect(crash.runtime.closed).toBe(false);
    for await (const event of crash.runtime.prompt({ text: 'x', paths: [] })) void event;
    expect(crash.runtime.closed).toBe(true);
    const basic = await started(agent({ FAKE_AGENT_MODE: 'basic' }));
    const closing = basic.runtime.close();
    expect(basic.runtime.closed).toBe(true);
    await closing;
  });
});

describe('ACP posture: while the session lives', () => {
  /** Wait for `done`, up to 3 s. */
  async function until(done: () => boolean): Promise<void> {
    for (let waited = 0; !done(); waited += 20) {
      if (waited > 3000) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const MID = midSessionRefusal(BYPASS);

  it('ends a turn whose supervised session switches to bypass with the mid-session message, closed and killed at once', async () => {
    const reasons: string[] = [];
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'turn' });
    const s = await started(a, { onClosed: (reason) => reasons.push(reason) });
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) events.push(event);
    expect(events).toEqual([
      { kind: 'thought-chunk', text: 'thinking' },
      { kind: 'error', message: MID, retryable: false },
      { kind: 'turn-ended', terminal: 'failed' },
    ]);
    expect(s.runtime.closed).toBe(true);
    expect(s.runtime.closedReason).toBe('posture');
    expect(reasons).toEqual(['posture']);
    await s.runtime.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Killed with SIGKILL before it went on, and sent no session/close, then or at close().
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });

  it('closes a supervised session that switches between turns at once, and a later prompt sends nothing and fails with why', async () => {
    const reasons: string[] = [];
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'between' });
    const s = await started(a, { onClosed: (reason) => reasons.push(reason) });
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) void event;
    await until(() => s.runtime.closed);
    expect(s.runtime.closedReason).toBe('posture');
    expect(reasons).toEqual(['posture']);
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'again', paths: [] })) events.push(event);
    expect(events).toEqual([
      { kind: 'error', message: MID, retryable: false },
      { kind: 'turn-ended', terminal: 'failed' },
    ]);
    await s.runtime.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });

  it('fails the start with the mid-session message when the switch comes during replay', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'turn' });
    await expect(a.driver.start({ cwd: a.cwd, replay: REPLAY })).rejects.toThrow(`ACP session failed to start: ${MID}`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(a.methods()).toEqual(['session/new', 'session/prompt']);
  });

  it('leaves the tracked mode as it was for updates during a probe or a load', async () => {
    const a = agent({ FAKE_AGENT_MODE: 'load', FAKE_AGENT_CLOSE: 'yes', FAKE_AGENT_REPORTED_MODE: 'default', FAKE_AGENT_MODE_UPDATE: 'start' });
    const s = await started(a, { providerSessionId: 'sess_prior' });
    expect(s.result).toEqual({ providerSessionId: 'sess_prior', mode: 'resumed', agentMode: 'default' });
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) events.push(event);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    expect(s.runtime.closed).toBe(false);
  });

  it('leaves an unsupervised session that leaves bypass running: its agent will ask', async () => {
    const a = agent(
      { FAKE_AGENT_MODE: 'basic', FAKE_AGENT_REPORTED_MODE: BYPASS, FAKE_AGENT_MODE_UPDATE: 'turn', FAKE_AGENT_UPDATE_TO: 'default' },
      { unsupervised: true },
    );
    const s = await started(a);
    const events: DriverEvent[] = [];
    for await (const event of s.runtime.prompt({ text: 'go', paths: [] })) events.push(event);
    expect(events.at(-1)).toEqual({ kind: 'turn-ended', terminal: 'completed' });
    expect(s.runtime.closed).toBe(false);
  });
});
