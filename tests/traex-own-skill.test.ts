import { afterEach, describe, expect, it } from 'vitest';
import { registerWorkspaces, registerWorktree, taskDirectories, type TaskDirectory } from '../src/db/workspaces.js';
import { isOwnSkill, type Role, type Skill } from '../src/roles.js';
import { testDb, type TestDb } from './helpers/db.js';
import { role } from './helpers/dispatch.js';

/**
 * The role side of the TRAE CLI renderer (traex renderer spec §3, §4): which
 * of a role's skills are its own, and the tasks' own directories a startup
 * sweep visits.
 */

const open: TestDb[] = [];
afterEach(() => {
  while (open.length > 0) open.pop()?.close();
});

const skill = (name: string, dir: string): Skill => ({ name, description: `the ${name} skill`, dir, path: `${dir}/SKILL.md` });

describe('isOwnSkill', () => {
  it("is a skill whose directory's parent is the role's skills/, and not one imported from the user's folders", () => {
    const r: Role = role('implementer', { dir: '/home/mt/roles/implementer' });
    expect(isOwnSkill(r, skill('tdd', '/home/mt/roles/implementer/skills/tdd'))).toBe(true);
    expect(isOwnSkill(r, skill('lark-doc', '/Users/you/.agents/skills/lark-doc'))).toBe(false);
    // Deeper inside skills/, or in another role's, is not its own.
    expect(isOwnSkill(r, skill('tdd', '/home/mt/roles/implementer/skills/x/tdd'))).toBe(false);
    expect(isOwnSkill(r, skill('tdd', '/home/mt/roles/reviewer/skills/tdd'))).toBe(false);
  });

  it('is never one for a role with no directory, as the agent: block has none', () => {
    expect(isOwnSkill(role('default'), skill('tdd', '/skills/tdd'))).toBe(false);
  });
});

describe('taskDirectories', () => {
  it('lists every task directory recorded, by id, and no configured workspace', () => {
    const t = testDb();
    open.push(t);
    expect(taskDirectories(t.db)).toEqual([]);
    const two: TaskDirectory = { id: 'wt:k_two', kind: 'plain-dir', rootPath: '/home/mt/worktrees/notes/k_two', repoRoot: '/srv/notes', branch: null };
    const one: TaskDirectory = { id: 'wt:k_one', kind: 'git-worktree', rootPath: '/home/mt/worktrees/web/k_one', repoRoot: '/srv/web', branch: 'mt/k_one' };
    registerWorkspaces(t.db, new Map([['web', '/srv/web']]), 1);
    registerWorktree(t.db, two, 1);
    registerWorktree(t.db, one, 1);
    expect(taskDirectories(t.db)).toEqual([one, two]);
  });
});
