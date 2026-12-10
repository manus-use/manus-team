import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeGitRunner } from '../src/render/git.js';
import { PackagesInUse } from '../src/render/native.js';
import { git, gitEnv } from './helpers/git.js';

/**
 * What placing a role's skills stands on (traex renderer spec §4): the copies
 * in use, counted beside the packages, and the synchronous git runner, with
 * the worktree code's overrides, stopped past its time.
 */

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mt-place-git-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('PackagesInUse: copies', () => {
  it('counts copies in a key space of their own, and says which a release leaves held by nobody', () => {
    const inUse = new PackagesInUse();
    inUse.hold('/w/.trae/skills/mt-r-a-01234567');
    expect(inUse.holdsCopy('/w/.trae/skills/mt-r-a-01234567')).toBe(false);
    inUse.holdCopies(['/w/.trae/skills/mt-r-a-01234567', '/w/.trae/skills/mt-r-b-01234567']);
    inUse.holdCopies(['/w/.trae/skills/mt-r-a-01234567']);
    expect(inUse.releaseCopies(['/w/.trae/skills/mt-r-a-01234567', '/w/.trae/skills/mt-r-b-01234567'])).toEqual([
      '/w/.trae/skills/mt-r-b-01234567',
    ]);
    expect(inUse.holdsCopy('/w/.trae/skills/mt-r-a-01234567')).toBe(true);
    expect(inUse.holdsCopy('/w/.trae/skills/mt-r-b-01234567')).toBe(false);
    expect(inUse.releaseCopies(['/w/.trae/skills/mt-r-a-01234567'])).toEqual(['/w/.trae/skills/mt-r-a-01234567']);
    // The package held under the same path is still held: the two never mix.
    expect(inUse.keeping('/x').has('/w/.trae/skills/mt-r-a-01234567')).toBe(true);
  });
});

describe('placeGitRunner', () => {
  const home = () => join(base, 'home');
  function repo(): string {
    const dir = join(base, 'repo');
    mkdirSync(dir);
    git(dir, gitEnv(home()), 'init', '-q');
    return dir;
  }

  it("runs git in the directory it is given, with the worktree code's overrides, and gives its exit and output", () => {
    const run = placeGitRunner(gitEnv(home()));
    const dir = repo();
    expect(run(['rev-parse', '--git-path', 'info/exclude'], dir)).toEqual({ code: 0, stdout: '.git/info/exclude\n', stderr: '' });
    expect(run(['config', '--get', 'core.hooksPath'], dir)).toEqual({ code: 0, stdout: '/dev/null\n', stderr: '' });
    expect(run(['config', '--get', 'core.fsmonitor'], dir)).toMatchObject({ code: 0, stdout: 'false\n' });
    expect(run(['check-ignore', '-q', 'nothing.txt'], dir)).toEqual({ code: 1, stdout: '', stderr: '' });
  });

  it('gives a refused call its exit and its stderr, never an empty answer', () => {
    const run = placeGitRunner(gitEnv(home()));
    const r = run(['rev-parse', '--git-path', 'info/exclude'], base);
    expect(r).toMatchObject({ code: 128, stdout: '' });
    expect('stderr' in r ? r.stderr : '').toMatch(/not a git repository/);
  });

  it('fails a call git cannot be started for, and one past its time, stopped', () => {
    const dir = repo();
    const missing = placeGitRunner({ ...gitEnv(home()), PATH: join(base, 'no-bin') })(['status'], dir);
    expect(missing).toEqual({ failed: expect.stringMatching(/ENOENT/) });
    const slow = placeGitRunner(gitEnv(home()), 200)(['-c', 'alias.slow=!sleep 5', 'slow'], dir);
    expect(slow).toEqual({ failed: 'git did not answer in 200 ms, and was stopped' });
  });

  it('fails a call whose output is too large, saying so', () => {
    const dir = repo();
    const big = placeGitRunner(gitEnv(home()))(['-c', 'alias.big=!head -c 2000000 /dev/zero', 'big'], dir);
    expect(big).toEqual({ failed: "git's output was too large, and it was stopped" });
  });
});
