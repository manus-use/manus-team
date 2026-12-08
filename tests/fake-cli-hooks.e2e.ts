import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * The fake CLI agent's `hooked` mode, on its own, with a Stop hook that blocks
 * every time: it models bytesec 0.7.4's Stop (hook nudges spec §2), so the end
 * to end tests that use it see what bytesec would do.
 */

const AGENT = fileURLToPath(new URL('./fakes/cli-agent.mjs', import.meta.url));

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'mt-fake-hooks-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function agent(hooks: unknown[]): { status: number | null; stdout: string; stderr: string; stops: Array<{ attempt: number; inject: string | null }> } {
  const pkg = join(dir, 'pkg');
  const bin = join(dir, 'bin');
  mkdirSync(pkg);
  mkdirSync(bin);
  writeFileSync(join(pkg, 'hooks.json'), JSON.stringify({ hooks }));
  // An mt that takes every report.
  writeFileSync(join(bin, 'mt'), `#!/bin/sh\ncat >/dev/null\necho '{"ok":true}'\n`);
  chmodSync(join(bin, 'mt'), 0o755);
  const r = spawnSync(process.execPath, [AGENT, 'run', '--', 'Write the parser'], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env['PATH'] ?? '/usr/bin:/bin'}`,
      FAKE_CLI_MODE: 'hooked',
      FAKE_CLI_LOG: join(dir, 'agent.log'),
      BYTESEC_LOCAL_APM_PATH: pkg,
    },
    timeout: 30_000,
  });
  const stops = readFileSync(join(dir, 'stops.log'), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as { attempt: number; inject: string | null });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, stops };
}

const BLOCK = { event: 'Stop', command: `cat >/dev/null; echo '{"continue": false, "inject_message": "Keep going."}'` };

describe("the fake CLI agent's hooked mode", () => {
  it('counts the blocks in a row, back to 1 after a tool call, and ends the turn in error at the third', () => {
    const r = agent([BLOCK]);
    // Blocked at 1, it reports, a tool call; then it stops with nothing to do, blocked at 1, 2 and 3.
    expect(r.stops).toEqual([
      { attempt: 1, inject: 'Keep going.' },
      { attempt: 1, inject: 'Keep going.' },
      { attempt: 2, inject: 'Keep going.' },
      { attempt: 3, inject: 'Keep going.' },
    ]);
    expect(r.stderr).toContain('headless run terminated in error state: stop hook blocked completion 3 consecutive times: Keep going.\n');
    const last = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}') as { finish?: string };
    expect(last.finish).toBe('error');
    expect(r.status).toBe(1);
  });

  it('skips an entry whose matcher is not a valid regex, with a warning, and runs the rest', () => {
    const r = agent([{ event: 'Stop', matcher: '(', command: 'echo never' }, { ...BLOCK, matcher: '.*' }]);
    // Not a crash: the run goes on with the other hook, which blocks until the turn ends in error, exit 1.
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('warning: skipping a Stop hook: its matcher "(" is not a valid regex\n');
    expect(r.stops[0]).toEqual({ attempt: 1, inject: 'Keep going.' });
  });
});
