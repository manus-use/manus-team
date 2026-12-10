import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createAcpDriver } from '../src/driver/acp/driver.js';
import { createCliDriver } from '../src/driver/cli/driver.js';
import type { StartOptions } from '../src/driver/types.js';

/**
 * The session fields a rendered TRAE CLI run starts with (traex renderer spec
 * §5), against the fake agent, which logs each method's params: the skill
 * selection on every way a session is established, since it does not survive
 * a resume or load, and the system prompt on a new session only.
 */

const AGENT = fileURLToPath(new URL('./fakes/agent.mjs', import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const SESSION = { systemPrompt: 'You review code.\n', skills: ['mt-reviewer-tdd-0123abcd', 'lark-doc'] };
const META = { trae: { options: { skills: SESSION.skills } } };
const PROMPT = { mode: 'append', content: [{ type: 'text', text: SESSION.systemPrompt }] };

/** Start a session on the fake agent in `mode`, and give the methods it was asked for, each with what it logged. */
async function started(mode: string, opts: Omit<StartOptions, 'cwd'>): Promise<Array<Record<string, unknown>>> {
  const dir = mkdtempSync(join(tmpdir(), 'mt-acp-fields-'));
  const logPath = join(dir, 'agent.log');
  const driver = createAcpDriver({ command: process.execPath, args: [AGENT], env: { FAKE_AGENT_MODE: mode, FAKE_AGENT_LOG: logPath } });
  const s = await driver.start({ cwd: dir, ...opts });
  cleanups.push(async () => {
    await s.runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((e) => e['method'] !== 'initialize');
}

describe('ACP driver: the session fields', () => {
  it('sends the skills and the system prompt on session/new', async () => {
    expect(await started('basic', { session: SESSION })).toEqual([
      { method: 'session/new', cwd: expect.any(String), _meta: META, systemPrompt: PROMPT },
    ]);
  });

  it('sends the skills, and no system prompt, on session/resume and on session/load', async () => {
    expect(await started('resume', { providerSessionId: 'sess_prior', session: SESSION })).toEqual([
      { method: 'session/resume', sessionId: 'sess_prior', _meta: META },
    ]);
    expect(await started('load', { providerSessionId: 'sess_prior', session: SESSION })).toEqual([
      { method: 'session/load', sessionId: 'sess_prior', _meta: META },
    ]);
  });

  it('sends both on the fresh session a refused resume falls back to, which is a new one', async () => {
    expect(await started('refuse-resume', { providerSessionId: 'ses_gone', session: SESSION })).toEqual([
      { method: 'session/resume', sessionId: 'ses_gone', _meta: META },
      { method: 'session/load', sessionId: 'ses_gone', _meta: META },
      { method: 'session/new', cwd: expect.any(String), _meta: META, systemPrompt: PROMPT },
    ]);
  });

  it('sends an empty list for a session with no skills, and no system prompt when none is given', async () => {
    expect(await started('basic', { session: { skills: [] } })).toEqual([
      { method: 'session/new', cwd: expect.any(String), _meta: { trae: { options: { skills: [] } } } },
    ]);
  });

  it('sends neither when no session fields are given', async () => {
    expect(await started('resume', { providerSessionId: 'sess_prior' })).toEqual([{ method: 'session/resume', sessionId: 'sess_prior' }]);
    expect(await started('basic', {})).toEqual([{ method: 'session/new', cwd: expect.any(String) }]);
  });
});

describe('the structured-cli driver', () => {
  it('refuses session fields it could not apply, as the acp driver refuses arguments', async () => {
    const driver = createCliDriver({ command: 'bytesec', args: ['run'] });
    await expect(driver.start({ cwd: tmpdir(), session: SESSION })).rejects.toThrow(
      'the structured-cli driver takes no session fields; only an acp agent is given them',
    );
  });
});
